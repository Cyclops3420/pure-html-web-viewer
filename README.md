# Pure HTML Web Viewer (Zero JS)

A dependency-free Node.js server that renders public web pages as **100% pure HTML & CSS** with zero client-side JavaScript (`Content-Security-Policy: script-src 'none'`).

## Run locally
```bash
node server.js
```
Open `http://localhost:3000`.

## Deploy on Render
1. Push this folder to a GitHub repository.
2. In Render, click **New → Web Service** (or **Blueprint**) and select the repo.
3. Render detects `render.yaml` automatically (`node server.js`, health check `/health`).
