# PixelOracle (`pixeloracle`)

Cloudflare Worker for an AI image catalog: R2 storage, structured vision metadata, dual-vector search, D1, Queues, and Vectorize. Search quality follows the OmniRecall design (structured fields, visual + metadata vectors, hybrid RRF, image-to-image search, MCP tools) while staying fully on Cloudflare.

## Bindings

- **AI** – Workers AI
  - Vision: `@cf/meta/llama-3.2-11b-vision-instruct` (structured JSON)
  - Metadata vectors: `@cf/baai/bge-base-en-v1.5` (768-d, existing `ai-images-index`)
  - Visual vectors: `@cf/google/embeddinggemma-2` (768-d multimodal space, new `ai-images-visual`)
- **DB** – D1 database `ai-images-catalog` (`database_id` unchanged: `2caa9097-c3b2-43f0-90b4-2db424b90fd6`)
- **IMAGES** – R2 bucket (`ai-images`)
- **VECTORIZE** – metadata index (`ai-images-index`, 768, cosine)
- **VECTORIZE_VISUAL** – visual index (`ai-images-visual`, 768, cosine)
- **PROCESS_QUEUE** – Queue (`ai-images-process`, DLQ: `ai-images-process-dlq`)

Visual and metadata vectors live in separate indexes so the two embedding spaces never mix. Both models happen to emit 768 dimensions; they are still different spaces.

## Search

`GET /search?q=` defaults to **hybrid** mode:

- `mode=metadata` – BGE embedding of caption/tags/attributes
- `mode=visual` – EmbeddingGemma 2 text query against image vectors
- `mode=hybrid` – weighted reciprocal rank fusion, visual `0.7`, metadata `0.3`, `k=60`

Optional query params: `topK` (1-30), `min_score`, `tags` (comma-separated, all must match), `nsfw_level`, `include_explicit=true`. Explicit images are excluded unless opted in. Legacy rows with no `nsfw_level` still appear.

Image-to-image:

- `GET /search/image?id=` or `?key=`
- `POST /search/image` with multipart `image` or a raw image body

## MCP

Streamable HTTP endpoint: `POST /mcp`

Tools:

- `search_images`
- `search_by_image`
- `get_image_link`

MCP requests are rate limited to 30 calls per minute per client IP (best-effort, per isolate).

## Auth

`API_SECRET` is **required** for write/admin endpoints. If it is unset, those endpoints fail closed with HTTP 503.

```bash
npx wrangler secret put API_SECRET
```

Send `Authorization: Bearer <API_SECRET>` on `/enqueue`, `/drain`, `/process`, `/r2`, and `/backfill`.

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` or `/health` | Public | Health, bindings, schema version |
| GET | `/progress` | Public | Status counts and backfill remainder |
| GET | `/images` | Public | List D1 rows, including structured fields |
| GET | `/search?q=&mode=&topK=&min_score=&tags=&nsfw_level=&include_explicit=` | Public | Hybrid/metadata/visual search |
| GET | `/search/image?id=` or `?key=` | Public | Image-to-image search from a catalog image |
| POST | `/search/image` | Public | Image-to-image search from an upload |
| GET | `/image?key=` | Public | Stream a private R2 image |
| GET | `/image-link?id=` or `?key=` | Public | JSON link for a catalog image |
| POST | `/mcp` | Public + rate limit | MCP tools |
| POST | `/enqueue` | Bearer | Scan R2 and queue new/changed images |
| POST | `/drain?limit=40` | Bearer | Re-queue pending/error rows |
| POST | `/process` | Bearer | Process one image |
| POST | `/backfill?limit=25` | Bearer | Reprocess existing rows into schema v2 |
| GET | `/r2` | Bearer | List raw R2 objects |

`/search` still accepts the original `q` and `topK` parameters and still returns `matches` and `images`.

## Required setup before merge/deploy

Workers Builds deploys `main` automatically. Create the new Vectorize index **before** merging, or the deploy will fail because `VECTORIZE_VISUAL` is missing.

```bash
# 1. Visual index (768-d cosine, same width as EmbeddingGemma 2 default output)
npx wrangler vectorize create ai-images-visual --dimensions=768 --metric=cosine

# 2. Metadata indexes for filtering. Create these before backfill upserts.
#    Existing ai-images-index vectors only become filterable after they are re-upserted.
npx wrangler vectorize create-metadata-index ai-images-index --property-name=nsfw_level --type=string
npx wrangler vectorize create-metadata-index ai-images-index --property-name=r2_key --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=nsfw_level --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=r2_key --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=pose --type=string
npx wrangler vectorize create-metadata-index ai-images-visual --property-name=setting --type=string

# 3. D1 structured columns. The Worker also adds missing columns at runtime.
npx wrangler d1 migrations apply ai-images-catalog --remote
# If the name lookup fails, apply by id:
# npx wrangler d1 migrations apply 2caa9097-c3b2-43f0-90b4-2db424b90fd6 --remote

# 4. Required admin secret
npx wrangler secret put API_SECRET
```

Equivalent Cloudflare CLI (`cf`) commands:

```bash
cf vectorize create ai-images-visual --dimensions 768 --metric cosine
cf vectorize metadata-indexes create ai-images-index --property-name nsfw_level --index-type string
cf vectorize metadata-indexes create ai-images-visual --property-name nsfw_level --index-type string
cf d1 migrations apply 2caa9097-c3b2-43f0-90b4-2db424b90fd6
```

If the D1 migration reports a duplicate column, the Worker already added that column at runtime. That is safe; the catalog stays intact.

## Backfill (manual, after deploy)

Do **not** run this until the visual index exists and the new Worker is live. The daily cron and `/drain` do **not** rewrite the ~3,938 already-ready images.

```bash
# Queue the next batch of legacy rows. Repeat until remaining is 0.
curl -X POST "https://<worker-host>/backfill?limit=25" \
  -H "Authorization: Bearer $API_SECRET"

curl "https://<worker-host>/progress"
```

Backfill is idempotent (`schema_version = 2` rows are skipped) and resumable (each call takes the next unfinished batch). Failed rows move to `error` and can be retried with `/drain` or another `/backfill`.

## Cost estimate per 1,000 images

Workers AI prices from the Cloudflare pricing page:

| Step | Model | Assumption | Cost / 1,000 images |
|------|--------|------------|---------------------|
| Vision JSON | Llama 3.2 11B Vision | ~1,200 input tokens/image (image + prompt), ~350 output tokens | ~$0.30 |
| Metadata embed | BGE base | ~250 tokens of caption+tags+attributes | ~$0.02 |
| Visual embed | EmbeddingGemma 2 | ~260 tokens/image | ~$0.0004 |

**About $0.32 per 1,000 images**, or roughly **$1.25** to backfill 3,938 images. Image token counts vary with resolution; treat this as an estimate, not a quote. The free 10,000 Neurons/day allocation is not subtracted.

## Local development

```bash
npm install
npm test
npm run typecheck
npx wrangler dev
```

## Deploy

1. Complete the setup commands above.
2. Merge the PR (Workers Builds deploys `main`) or run `npx wrangler deploy`.
3. Confirm `/health` shows `VECTORIZE_VISUAL: true`.
4. Run `/backfill` yourself when you are ready. This repository change does not start a backfill.
