# Oriant Photos

Private personal archive for photos and videos, organized by capture date.

## Stack
- Vite + React frontend with Oriant Panel-inspired light teal and dark themes
- Supabase Auth (email magic links)
- Neon Postgres for private media metadata and upload jobs
- Two private Hugging Face Storage Buckets for original media and thumbnails
- Railway streaming worker for authenticated large-file uploads
- Vercel serverless API for authenticated metadata, signed previews and downloads
- Railway project reserved for background processing; no production worker is connected yet

## Local development
```bash
npm install
cp .env.example .env.local
npm run dev
```

Set the variables in `.env.local`, Vercel Project Settings, and Railway service variables. Never commit secrets.

## Required Hugging Face S3 credentials
For each account, create a Hugging Face write token scoped to its `oriant-photos` bucket, then open the token menu and choose **Generate S3 credentials**. Add the access key ID and secret to Vercel as:
- `HF_S3_ACCESS_KEY_001` / `HF_S3_SECRET_KEY_001` for Photos001
- `HF_S3_ACCESS_KEY_002` / `HF_S3_SECRET_KEY_002` for photos002

The secret access key is shown only once by Hugging Face. Keep these values server-side; never add them to VITE_ variables or commit them.

## Supabase Auth setup
In Supabase project `oriant`, open Authentication → URL Configuration and add the Vercel production URL to the Redirect URLs allow list. Email magic-link sign-in is used; no existing Edge Functions are changed by this app.

## Current implementation
- Email magic-link authentication
- Theme switcher (light teal / dark) with persisted preference
- Photo and video uploads streamed through Railway directly to private Hugging Face buckets
- EXIF capture-date extraction for photos; QuickTime/MP4 creation-date extraction with file-date fallback for videos
- Browser-generated JPEG thumbnails
- Metadata stored in Neon; originals and thumbnails stored in private HF buckets
- Storage selection balances current stored bytes across Photos001 and photos002
- Search, calendar/date navigation, favorites, trash/restore/permanent delete, signed previews and original downloads

## API
- `GET /api/health` — service readiness flags
- `GET /api/media` — authenticated media listing
- `POST /api/media` — authenticated actions: upload-url, upload-complete, preview, download, favorite, trash, restore, delete-permanently, stats
