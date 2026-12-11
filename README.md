# PixelOracle (`ai-images-pilot`)

Cloudflare Worker for AI image processing, description, embedding, and semantic search using Workers AI, D1, R2, Queues, and Vectorize.

## Bindings

- **AI** – Workers AI (`@cf/meta/llama-3.2-11b-vision-instruct` + `@cf/baai/bge-base-en-v1.5`)
- **DB** – D1 database (`ai-images-db`)
- **IMAGES** – R2 bucket (`ai-images`)
- **VECTORIZE** – Vectorize index (`ai-images-index`)
- **PROCESS_QUEUE** – Cloudflare Queue (`ai-images-process`, DLQ: `ai-images-process-dlq`)

## Optional Secret

Set `API_SECRET` in Cloudflare Worker secrets (`npx wrangler secret put API_SECRET`) to require `Authorization: Bearer <API_SECRET>` on admin/write endpoints (`/enqueue`, `/drain`, `/process`, `/r2`).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` or `/health` | Public | Health check, auth status, and binding status |
| GET | `/progress` | Public | Image processing status counts from D1 |
| GET | `/images` | Public | List images from D1 (`?limit=&offset=&status=`) |
| GET | `/search?q=&topK=` | Public | Semantic search via Vectorize + D1 metadata |
| GET | `/image?key=` | Public | Stream single image from private R2 bucket |
| POST | `/enqueue` | Bearer | Paginate R2 bucket and queue unprocessed images |
| POST | `/drain?limit=40` | Bearer | Reset stale jobs and re-queue pending/error rows |
| POST | `/process` | Bearer | Manually process a single image (`{"r2_key": "..."}`) |
| GET | `/r2` | Bearer | List raw R2 objects (up to 1000) |

## Deploy

1. Create the dead-letter queue once if not already present:
   ```bash
   npx wrangler queues create ai-images-process-dlq
   ```
2. Set optional bearer secret:
   ```bash
   npx wrangler secret put API_SECRET
   ```
3. Deploy the Worker:
   ```bash
   npm install
   npx wrangler deploy
   ```
