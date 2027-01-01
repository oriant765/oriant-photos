# Oriant Photos for Windows

The Windows desktop app packages the existing React interface in Electron. It uses the same account, database, and storage as the website.

## Network routing

- Metadata, library, folders, trash, sharing, previews, and downloads use the Railway API endpoint.
- Uploads and archive transfers use the Railway media worker directly.
- The desktop build does not call the Vercel API or serve its UI from Vercel.

The API and upload base URL is currently the Photos 003 media worker:
`https://media-worker-production-a57d6c87.up.railway.app`.

## Build

```bash
npm install
$env:VITE_API_BASE_URL="https://media-worker-production-a57d6c87.up.railway.app"
$env:VITE_WORKER_URL="https://media-worker-production-a57d6c87.up.railway.app"
npm run desktop:build
```

The Windows NSIS installer is written to `release/`.
