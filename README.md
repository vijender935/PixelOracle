# PixelOracle

Cloudflare Worker `pixeloracle` catalogs images from R2, writes structured vision metadata to D1, stores metadata and visual vectors in Vectorize, and serves HTTP plus MCP search.

## Features

- Queue-based image processing for JPEG, PNG, WebP, and GIF files up to 4 MB.
- Vision model `@cf/meta/llama-3.2-11b-vision-instruct` returns `description`, `short_caption`, `tags`, `outfit`, `pose`, `expression`, `setting`, `lighting`, `mood`, and `nsfw_level` (`safe`, `suggestive`, `explicit`). JSON is parsed from raw or fenced output; prose falls back to a description with `nsfw_level` `safe`.
- Metadata embeddings use `@cf/baai/bge-base-en-v1.5` (768 dimensions) over caption, tags, and attributes.
- Visual embeddings use `@cf/google/embeddinggemma-2` (768 dimensions) for images and text queries.
- Search modes: `metadata`, `visual`, and `hybrid`. Default mode is `hybrid`. Hybrid fusion uses weighted reciprocal rank fusion with visual weight `0.7`, metadata weight `0.3`, and `k=60`.
- Optional `min_score`, `tags` (all listed tags must match), and `nsfw_level` filters. Results with `nsfw_level` `explicit` are excluded unless `include_explicit=true`.
- Image-to-image search by catalog `id`/`r2_key` or by uploaded image bytes.
- MCP Streamable HTTP tools at `/mcp`, rate limited to 30 requests per client IP per 60 seconds.
- Admin endpoints require `Authorization: Bearer <API_SECRET>`. If `API_SECRET` is unset, those endpoints return HTTP 503.
- The Worker adds missing D1 columns at runtime. Schema version written by processing is `2`.

## Bindings

| Binding | Resource |
|---------|----------|
| `AI` | Workers AI |
| `DB` | D1 database `ai-images-catalog` (`database_id` `2caa9097-c3b2-43f0-90b4-2db424b90fd6`) |
| `IMAGES` | R2 bucket `ai-images` |
| `VECTORIZE` | Vectorize index `ai-images-index` |
| `VECTORIZE_VISUAL` | Vectorize index `ai-images-visual` |
| `PROCESS_QUEUE` | Queue `ai-images-process` (dead letter queue `ai-images-process-dlq`) |

## Secrets and environment

| Name | Required | Use |
|------|----------|-----|
| `API_SECRET` | Yes, for admin/write endpoints | Bearer token for `/enqueue`, `/drain`, `/process`, `/r2`, and `/backfill` |

## Crons

| Schedule | Job |
|----------|-----|
| `*/10 * * * *` | Reset stale `queued`/`processing` rows older than 30 minutes, then queue up to 40 `pending`/`error` rows |
| `0 0 * * *` | Scan R2 and queue new or changed supported images |

Ready rows whose R2 etag is unchanged are skipped by the daily scan. Backfill is not started by either cron.

## HTTP endpoints

| Method | Path | Auth | Behavior |
|--------|------|------|----------|
| GET | `/` or `/health` | Public | Status, schema version, search modes, MCP path, binding presence |
| GET | `/progress` | Public | Status counts, `upgraded`, `pending_backfill` |
| GET | `/images` | Public | List D1 rows. Query: `limit` (1-100, default 20), `offset`, `status` |
| GET | `/search` | Public | Query: `q` (required), `mode` (`metadata`/`visual`/`hybrid`, default `hybrid`), `topK` or `top_k` (1-30, default 5), `min_score`, `tags` or `tag`, `nsfw_level`, `include_explicit` |
| GET | `/search/image` | Public | Image-to-image search. Query: `id` or `key`/`r2_key`, plus `topK`, `min_score`, `tags`, `nsfw_level`, `include_explicit` |
| POST | `/search/image` | Public | Image-to-image search from multipart field `image` or `file`, or a raw image body |
| GET | `/image` | Public | Stream an R2 object. Query: `key` |
| GET | `/image-link` | Public | JSON link for a catalog image. Query: `id` or `key`/`r2_key` |
| POST | `/mcp` | Public, rate limited | MCP Streamable HTTP |
| POST | `/enqueue` | Bearer | Scan R2 and queue unprocessed or changed images |
| POST | `/drain` | Bearer | Queue `pending`/`error` rows. Query: `limit` (1-100, default 40) |
| POST | `/process` | Bearer | Process one image. Body: `{"r2_key":"..."}` or omit to take the next pending/error row |
| POST | `/backfill` | Bearer | Queue ready/error rows with `schema_version` below 2. Query: `limit` (1-100, default 25) |
| GET | `/r2` | Bearer | List up to 1000 R2 objects |

`/search` returns `query`, `mode`, `topK`, `results`, `matches`, and `images`.

## MCP tools

Endpoint: `/mcp`

| Tool | Inputs | Behavior |
|------|--------|----------|
| `search_images` | `query`, optional `top_k`, `mode`, `min_score`, `tags`, `nsfw_level`, `include_explicit` | Same retrieval as `GET /search` |
| `search_by_image` | `id` or `r2_key` or `image_base64`, optional `top_k`, `include_explicit` | Visual similarity search |
| `get_image_link` | `id` or `r2_key` | Returns `id`, `r2_key`, `image_url`, `content_type` |

## Pre-merge setup

Create the visual index before merging. Deploy binds `VECTORIZE_VISUAL` to `ai-images-visual`.

```bash
npx wrangler vectorize create ai-images-visual --dimensions=768 --metric=cosine

npx wrangler vectorize create-metadata-index ai-images-index --property-name=nsfw_level --type=string
npx wrangler vectorize create-metadata-index ai-images-index --property-name=r2_key --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=nsfw_level --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=r2_key --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=pose --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=setting --type=string

npx wrangler d1 migrations apply ai-images-catalog --remote

npx wrangler secret put API_SECRET
```

If the D1 name lookup fails:

```bash
npx wrangler d1 migrations apply 2caa9097-c3b2-43f0-90b4-2db424b90fd6 --remote
```

The migration file is `migrations/0001_structured_metadata.sql`. It adds `short_caption`, `outfit`, `pose`, `expression`, `setting`, `lighting`, `mood`, `nsfw_level`, `schema_version`, `visual_embedding_id`, and `metadata_text`.

## Post-merge setup

1. Confirm `GET /health` reports `VECTORIZE_VISUAL: true` and `schema_version: 2`.
2. Reprocess existing rows with backfill. Repeat until `remaining` is `0`.

```bash
curl -X POST "https://<worker-host>/backfill?limit=25" \
  -H "Authorization: Bearer $API_SECRET"

curl "https://<worker-host>/progress"
```

## Local commands

```bash
npm install
npm test
npm run typecheck
npx wrangler dev
npx wrangler deploy
```
