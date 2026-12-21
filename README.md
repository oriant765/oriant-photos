# Oriant Photos

Private personal archive for photos and videos, organized by capture date.

## Stack
- Vite + React frontend
- Neon Postgres for metadata and upload jobs
- Private Hugging Face storage buckets for original media
- Supabase project `oriant` is reserved for authentication integration; existing Edge Functions are not modified
- Vercel for the web application and Railway for background processing

## Local development
```bash
npm install
npm run dev
```

Copy `.env.example` to `.env.local` and fill values locally. Never commit credentials.

## Current status
The initial UI scaffold and database metadata schema are in place. Upload transport, authenticated access, thumbnail processing, and production deployment are the next implementation steps.
