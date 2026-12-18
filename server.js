"use strict";

const http = require("node:http");
const dns = require("node:dns").promises;
const net = require("node:net");

const PORT = Number(process.env.PORT || 3000);
const MAX_BYTES = 3 * 1024 * 1024; // 3 MB response cap
const FETCH_TIMEOUT_MS = 10000;
const USER_AGENT = "PureHTMLViewer/1.0 (+server-side-no-js)";

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("fe80")) return true;
    if (lower.startsWith("::ffff:")) return isPrivateIp(lower.slice(7));
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Please enter a valid URL (for example, https://example.com).");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  const host = parsed.hostname;
  if (!host || host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("Private or local network URLs are blocked.");
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Private or local IP addresses are blocked.");
  } else {
    const results = await dns.lookup(host, { all: true });
    if (!results.length) throw new Error("Could not resolve host.");
    for (const entry of results) {
      if (isPrivateIp(entry.address)) {
        throw new Error("Private or local network URLs are blocked.");
      }
    }
  }

  return parsed;
}

async function fetchWithLimit(startUrl, maxRedirects = 5) {
  let current = startUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    const safeUrl = await assertSafePublicUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(safeUrl.href, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,text/css,image/*;q=0.9,*/*;q=0.5",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error("Redirect missing Location header.");
      current = new URL(location, safeUrl).href;
      continue;
    }

    const chunks = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > MAX_BYTES) {
          throw new Error("Response exceeded the 3 MB size limit.");
        }
        chunks.push(chunk);
      }
    }

    return {
      finalUrl: safeUrl.href,
      status: res.status,
      contentType: res.headers.get("content-type") || "application/octet-stream",
      buffer: Buffer.concat(chunks),
    };
  }
  throw new Error("Too many redirects.");
}

function resolveUrl(raw, base) {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.toLowerCase().startsWith("javascript:")
  ) {
    return null;
  }
  try {
    const u = new URL(trimmed, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

function rewriteCssUrls(css, baseUrl) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, raw) => {
    const abs = resolveUrl(raw, baseUrl);
    if (!abs) return match;
    return `url("/asset?url=${encodeURIComponent(abs)}")`;
  });
}

function stripAndRewriteHtml(html, baseUrl) {
  // 1. Remove scripts, noscript wrappers, and inline event handlers
  let out = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/<base\b[^>]*>/gi, "");

  // 2. Rewrite inline <style> url(...) references
  out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (match, attrs, css) => {
    return `<style${attrs}>${rewriteCssUrls(css, baseUrl)}</style>`;
  });

  // 3. Rewrite anchor links -> /browse?url=...
  out = out.replace(
    /(<a\b[^>]*?\bhref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix, dq, sq, bare) => {
      const raw = dq ?? sq ?? bare ?? "";
      if (raw.trim().startsWith("#")) return match;
      const abs = resolveUrl(raw, baseUrl);
      if (!abs) return `${prefix}"#"`;
      return `${prefix}"/browse?url=${encodeURIComponent(abs)}"`;
    }
  );

  // 4. Rewrite <img src>, <source src>, <link href> -> /asset?url=...
  out = out.replace(
    /(<(?:img|source|video|audio|link)\b[^>]*?\b(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix, dq, sq, bare) => {
      const raw = dq ?? sq ?? bare ?? "";
      const abs = resolveUrl(raw, baseUrl);
      if (!abs) return match;
      return `${prefix}"/asset?url=${encodeURIComponent(abs)}"`;
    }
  );

  // 5. Rewrite <form action> -> /browse?url=... (GET only for safety)
  out = out.replace(
    /(<form\b[^>]*?\baction\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix, dq, sq, bare) => {
      const raw = dq ?? sq ?? bare ?? "";
      const abs = resolveUrl(raw, baseUrl) || baseUrl;
      return `${prefix}"/browse?url=${encodeURIComponent(abs)}"`;
    }
  );

  return out;
}

function sendSecurityHeaders(res, extra = {}) {
  res.writeHead(extra.status || 200, {
    "Content-Type": extra.contentType || "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'self' data:; script-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra.headers,
  });
}

function renderHomePage(currentUrl = "") {
  const safeVal = escapeHtml(currentUrl);
  const iframeSrc = currentUrl
    ? `/browse?url=${encodeURIComponent(currentUrl)}`
    : "/welcome";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pure HTML Web Viewer (Zero JS)</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; }
    body { display: grid; grid-template-rows: auto 1fr; }
    .bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.6rem;
      padding: 0.75rem 1rem;
      background: #1e293b;
      border-bottom: 1px solid #334155;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-weight: 800;
      font-size: 0.95rem;
      letter-spacing: -0.01em;
      color: #f8fafc;
      text-decoration: none;
      margin-right: 0.25rem;
    }
    .pill {
      font-size: 0.68rem;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      padding: 0.18rem 0.5rem;
      border-radius: 999px;
      background: #064e3b;
      color: #6ee7b7;
      border: 1px solid #10b981;
    }
    form.url-form {
      flex: 1;
      min-width: 240px;
      display: flex;
      gap: 0.45rem;
    }
    input[type="url"], input[type="text"] {
      flex: 1;
      min-width: 0;
      padding: 0.52rem 0.85rem;
      border-radius: 10px;
      border: 1px solid #475569;
      background: #0f172a;
      color: #f8fafc;
      font: inherit;
      font-size: 0.92rem;
    }
    input[type="url"]:focus, input[type="text"]:focus {
      outline: 2px solid #38bdf8;
      border-color: #38bdf8;
    }
    button {
      padding: 0.52rem 1.05rem;
      border: 0;
      border-radius: 10px;
      background: #38bdf8;
      color: #082f49;
      font: inherit;
      font-size: 0.9rem;
      font-weight: 800;
      cursor: pointer;
    }
    button:hover { background: #7dd3fc; }
    .quick {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      font-size: 0.78rem;
    }
    .quick a {
      color: #bae6fd;
      text-decoration: none;
      padding: 0.25rem 0.55rem;
      border-radius: 8px;
      background: #0f172a;
      border: 1px solid #334155;
    }
    .quick a:hover { border-color: #38bdf8; color: #ffffff; }
    iframe {
      width: 100%;
      height: 100%;
      border: 0;
      background: #ffffff;
    }
  </style>
</head>
<body>
  <header class="bar">
    <a class="brand" href="/">
      <span>Pure HTML Viewer</span>
      <span class="pill">Zero JS</span>
    </a>
    <form class="url-form" action="/browse" method="GET" target="viewer">
      <input type="text" name="url" value="${safeVal}" placeholder="https://example.com" aria-label="Website URL" required>
      <button type="submit">Go</button>
    </form>
    <nav class="quick" aria-label="Quick links">
      <a href="/browse?url=https%3A%2F%2Fexample.com" target="viewer">Example</a>
      <a href="/browse?url=https%3A%2F%2Finfo.cern.ch" target="viewer">First Website</a>
      <a href="/browse?url=https%3A%2F%2Fnews.ycombinator.com" target="viewer">HN</a>
    </nav>
  </header>
  <iframe name="viewer" src="${escapeHtml(iframeSrc)}" title="Rendered pure HTML page"></iframe>
</body>
</html>`;
}

function renderWelcomePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Welcome — Pure HTML Viewer</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: system-ui, -apple-system, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      padding: 2rem;
    }
    main {
      max-width: 540px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      padding: 2rem;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
    }
    h1 { font-size: 1.5rem; margin-bottom: 0.6rem; }
    p { line-height: 1.55; color: #475569; margin-bottom: 0.9rem; }
    ul { padding-left: 1.2rem; color: #334155; line-height: 1.7; }
    code { background: #f1f5f9; padding: 0.1rem 0.35rem; border-radius: 6px; font-size: 0.88em; }
  </style>
</head>
<body>
  <main>
    <h1>Ready to browse in pure HTML</h1>
    <p>Enter any public <code>http://</code> or <code>https://</code> URL above or click one of the quick links.</p>
    <ul>
      <li>The server fetches the page and strips all JavaScript.</li>
      <li>Links, stylesheets, and images are rewritten to stay inside this viewer.</li>
      <li>Enforced with <code>Content-Security-Policy: script-src 'none'</code>.</li>
    </ul>
  </main>
</body>
</html>`;
}

function renderErrorPage(message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Error — Pure HTML Viewer</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; background: #fef2f2; color: #7f1d1d; padding: 2rem; }
    main { max-width: 520px; background: #fff; border: 1px solid #fecaca; border-radius: 14px; padding: 1.75rem; }
    h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
    p { margin: 0; line-height: 1.5; color: #991b1b; }
  </style>
</head>
<body>
  <main>
    <h1>Could not load page</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (reqUrl.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("ok");
  }

  if (reqUrl.pathname === "/") {
    const initial = reqUrl.searchParams.get("url") || "";
    sendSecurityHeaders(res);
    return res.end(renderHomePage(initial));
  }

  if (reqUrl.pathname === "/welcome") {
    sendSecurityHeaders(res);
    return res.end(renderWelcomePage());
  }

  if (reqUrl.pathname === "/browse") {
    let target = (reqUrl.searchParams.get("url") || "").trim();
    if (!target) {
      sendSecurityHeaders(res, { status: 400 });
      return res.end(renderErrorPage("Please enter a URL to load."));
    }
    if (!/^https?:\/\//i.test(target)) {
      target = "https://" + target;
    }

    try {
      const result = await fetchWithLimit(target);
      if (result.contentType.includes("text/html") || result.contentType.includes("application/xhtml+xml")) {
        const rewritten = stripAndRewriteHtml(result.buffer.toString("utf8"), result.finalUrl);
        sendSecurityHeaders(res, { status: result.status < 500 ? result.status : 502 });
        return res.end(rewritten);
      }

      if (result.contentType.includes("text/css")) {
        const rewrittenCss = rewriteCssUrls(result.buffer.toString("utf8"), result.finalUrl);
        sendSecurityHeaders(res, { contentType: "text/css; charset=utf-8" });
        return res.end(rewrittenCss);
      }

      sendSecurityHeaders(res, { contentType: "text/plain; charset=utf-8" });
      return res.end(result.buffer);
    } catch (err) {
      sendSecurityHeaders(res, { status: 502 });
      return res.end(renderErrorPage(err.message || "Upstream request failed."));
    }
  }

  if (reqUrl.pathname === "/asset") {
    const target = (reqUrl.searchParams.get("url") || "").trim();
    if (!target) {
      res.writeHead(400);
      return res.end("Missing url");
    }
    try {
      const result = await fetchWithLimit(target);
      if (result.contentType.includes("text/css")) {
        const rewrittenCss = rewriteCssUrls(result.buffer.toString("utf8"), result.finalUrl);
        sendSecurityHeaders(res, { contentType: "text/css; charset=utf-8" });
        return res.end(rewrittenCss);
      }
      sendSecurityHeaders(res, { contentType: result.contentType });
      return res.end(result.buffer);
    } catch {
      res.writeHead(502);
      return res.end("Asset unavailable");
    }
  }

  sendSecurityHeaders(res, { status: 404 });
  res.end(renderErrorPage("Not found."));
});

server.listen(PORT, () => {
  console.log(`Pure HTML Web Viewer listening on http://localhost:${PORT}`);
});
