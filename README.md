# SnapNotes — YouTube Video to Image PDF

Extract real video frames and screenshots on screen changes using FFmpeg or cropped live YouTube player capture, extract visible text and formulas locally with Tesseract OCR + Sharp (**0% external AI API usage, zero API keys required**), and export a formatted A4 visual PDF.

## Features

- **Zero AI API & Zero API Keys**: Runs 100% locally without Gemini, OpenAI, or YouTube API keys.
- **1-Click Automated YouTube Capture**: Paste a YouTube URL and click **Analyze & Extract Video** — the backend opens the YouTube player in local Chrome/Edge (`puppeteer-core`), hides player overlays, captures strictly the `<video>` frame whenever the screen changes, and filters blurry/duplicate frames with `sharp`.
- **Fallback Video Sources**: Also supports **Live Browser Tab Capture** (cropped strictly to the video player) and **Upload Video File (FFmpeg)** for local MP4/WebM/MOV/MKV files.
- **Pure Images-Only PDF (Default)**: Exports clean A4 pages containing only your selected screenshots (preserving original aspect ratio, with Auto Landscape/Portrait orientation and 1/2/4/Custom images per page), plus an optional study-notes mode with Cover Page, Table of Contents, and local Tesseract OCR text.

---

## Local Setup & Run

```bash
npm install
npm start
```

Open `http://localhost:3000`.

---

## Deployment

### Backend (`server.js`)
Deploy to a Node.js host (Render, Railway, Fly.io, or a VPS):
- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check**: `/api/health`
- **Optional Environment Variables**: `NODE_ENV=production`, `CORS_ORIGIN=https://your-site.pages.dev`, `MAX_UPLOAD_MB=500`.

### Frontend (Cloudflare Pages)
1. Set `<meta name="api-base-url" content="https://your-backend-url.com">` in `index.html`.
2. Build Command: `npm run build:pages`
3. Build Output Directory: `dist`
