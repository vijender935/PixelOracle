import {
  CORS,
  DEFAULT_BACKFILL_LIMIT,
  DEFAULT_DRAIN_LIMIT,
  DRAIN_CRON,
  QUEUE_NAME,
  SCHEMA_VERSION,
  STALE_AFTER_MINUTES,
} from './constants.js';
import { requireAdmin } from './auth.js';
import { json, parseBoolean, parseBoundedInt, parseOptionalFloat } from './http.js';
import { isSupportedImage } from './images.js';
import { handleMcp } from './mcp.js';
import { processImage } from './process.js';
import { ensureSchema, hydrateImageRow } from './schema.js';
import {
  imageLink,
  parseSearchFilters,
  searchByExistingImage,
  searchByUploadedImage,
  searchImages,
} from './search.js';

function isStaleInFlight(row) {
  if (!row || (row.status !== 'processing' && row.status !== 'queued') || !row.updated_at) {
    return false;
  }
  const ts = Date.parse(String(row.updated_at).replace(' ', 'T') + 'Z');
  return Number.isFinite(ts) && ts < Date.now() - STALE_AFTER_MINUTES * 60 * 1000;
}

async function loadExistingByKey(env) {
  const byKey = new Map();
  let offset = 0;
  const pageSize = 500;
  while (true) {
    const { results } = await env.DB.prepare(
      'SELECT id, r2_key, status, etag, updated_at, schema_version FROM images LIMIT ? OFFSET ?'
    ).bind(pageSize, offset).all();
    const rows = results || [];
    for (const row of rows) byKey.set(row.r2_key, row);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return byKey;
}

async function markRowsQueued(env, ids) {
  const chunkSize = 50;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => '?').join(',');
    await env.DB.prepare(
      `UPDATE images
       SET status = 'queued', error = NULL, updated_at = datetime('now')
       WHERE id IN (${placeholders}) AND status IN ('pending', 'error', 'ready')`
    ).bind(...chunk).run();
  }
}

async function sendQueueBatches(env, messages) {
  let queued = 0;
  const queuedIds = [];
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100);
    if (!batch.length) continue;
    await env.PROCESS_QUEUE.sendBatch(batch);
    queued += batch.length;
    for (const msg of batch) {
      if (msg?.body?.id) queuedIds.push(msg.body.id);
    }
  }
  if (queuedIds.length) {
    await markRowsQueued(env, queuedIds);
  }
  return queued;
}

async function drainPending(env, limit = DEFAULT_DRAIN_LIMIT) {
  if (!env.PROCESS_QUEUE) throw new Error(`Missing queue binding PROCESS_QUEUE (${QUEUE_NAME})`);
  const cap = parseBoundedInt(limit, DEFAULT_DRAIN_LIMIT, 1, 100);

  await env.DB.prepare(
    `UPDATE images
     SET status = 'pending', error = NULL, updated_at = datetime('now')
     WHERE status IN ('processing', 'queued')
       AND updated_at < datetime('now', ?)`
  ).bind(`-${STALE_AFTER_MINUTES} minutes`).run();

  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM images
     WHERE status IN ('pending', 'error')
     ORDER BY updated_at ASC
     LIMIT ?`
  ).bind(cap).all();

  const rows = results || [];
  const messages = rows
    .filter((row) => row.r2_key)
    .map((row) => ({ body: { type: 'process-image', r2_key: row.r2_key, id: row.id } }));

  const queued = await sendQueueBatches(env, messages);
  return { queue: QUEUE_NAME, selected: rows.length, queued, limit: cap };
}

async function enqueueAllImages(env) {
  if (!env.PROCESS_QUEUE) throw new Error(`Missing queue binding PROCESS_QUEUE (${QUEUE_NAME})`);
  const existingByKey = await loadExistingByKey(env);

  let cursor;
  let scanned = 0;
  let queued = 0;
  let skipped = 0;
  let pageCount = 0;

  do {
    const page = await env.IMAGES.list({ limit: 1000, cursor });
    pageCount++;
    const messages = [];

    for (const object of page.objects || []) {
      if (!object.key) continue;
      scanned++;

      if (!isSupportedImage(object)) {
        skipped++;
        continue;
      }

      const existing = existingByKey.get(object.key);
      const stale = isStaleInFlight(existing);
      const unchangedReady = existing?.status === 'ready' && existing.etag === object.etag;
      const inFlight = (existing?.status === 'processing' || existing?.status === 'queued') && !stale;

      if (unchangedReady || inFlight) {
        skipped++;
        continue;
      }

      const id = existing?.id || crypto.randomUUID();
      if (!existing) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO images (id, r2_key, etag, content_type, size_bytes, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'))`
        ).bind(
          id,
          object.key,
          object.etag || null,
          object.httpMetadata?.contentType || 'image/jpeg',
          object.size || null
        ).run();
        existingByKey.set(object.key, { id, r2_key: object.key, status: 'pending', etag: object.etag });
      } else {
        await env.DB.prepare(
          "UPDATE images SET status = 'pending', error = NULL, updated_at = datetime('now') WHERE id = ?"
        ).bind(id).run();
        existing.status = 'pending';
      }
      messages.push({ body: { type: 'process-image', r2_key: object.key, id } });
    }

    queued += await sendQueueBatches(env, messages);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return { queue: QUEUE_NAME, scanned, queued, skipped, pages: pageCount, stale_after_minutes: STALE_AFTER_MINUTES };
}

async function backfillStructured(env, limit = DEFAULT_BACKFILL_LIMIT) {
  if (!env.PROCESS_QUEUE) throw new Error(`Missing queue binding PROCESS_QUEUE (${QUEUE_NAME})`);
  const cap = parseBoundedInt(limit, DEFAULT_BACKFILL_LIMIT, 1, 100);

  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM images
     WHERE r2_key IS NOT NULL
       AND status IN ('ready', 'error')
       AND (schema_version IS NULL OR schema_version < ?)
     ORDER BY updated_at ASC
     LIMIT ?`
  ).bind(SCHEMA_VERSION, cap).all();

  const rows = results || [];
  const messages = rows
    .filter((row) => row.r2_key)
    .map((row) => ({ body: { type: 'backfill-image', r2_key: row.r2_key, id: row.id } }));
  const queued = await sendQueueBatches(env, messages);
  const remainingRow = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM images
     WHERE r2_key IS NOT NULL
       AND (schema_version IS NULL OR schema_version < ?)`
  ).bind(SCHEMA_VERSION).first();

  return {
    queue: QUEUE_NAME,
    selected: rows.length,
    queued,
    limit: cap,
    remaining: Number(remainingRow?.count || 0),
    schema_version: SCHEMA_VERSION,
    note: 'Idempotent and resumable. Call again until remaining is 0. This endpoint does not run automatically.',
  };
}

async function progress(env) {
  const { results } = await env.DB.prepare(
    `SELECT status, COUNT(*) AS count FROM images GROUP BY status ORDER BY status`
  ).all();
  const totals = Object.fromEntries((results || []).map((r) => [r.status, Number(r.count)]));
  const total = Object.values(totals).reduce((a, b) => a + b, 0);
  const schemaRow = await env.DB.prepare(
    `SELECT
        SUM(CASE WHEN schema_version >= ? THEN 1 ELSE 0 END) AS upgraded,
        SUM(CASE WHEN schema_version IS NULL OR schema_version < ? THEN 1 ELSE 0 END) AS pending_backfill
     FROM images`
  ).bind(SCHEMA_VERSION, SCHEMA_VERSION).first();
  return {
    total,
    counts: totals,
    complete: total > 0 && (totals.ready || 0) === total,
    schema_version: SCHEMA_VERSION,
    upgraded: Number(schemaRow?.upgraded || 0),
    pending_backfill: Number(schemaRow?.pending_backfill || 0),
  };
}

function searchParamsFromUrl(url) {
  return {
    query: url.searchParams.get('q'),
    topK: parseBoundedInt(url.searchParams.get('topK') || url.searchParams.get('top_k'), 5, 1, 30),
    mode: url.searchParams.get('mode') || 'hybrid',
    minScore: parseOptionalFloat(url.searchParams.get('min_score') || url.searchParams.get('minScore')),
    filters: parseSearchFilters({
      tags: url.searchParams.get('tags') || url.searchParams.get('tag'),
      nsfw_level: url.searchParams.get('nsfw_level'),
      includeExplicit: parseBoolean(url.searchParams.get('include_explicit'), false),
    }),
  };
}

async function readUploadedImage(request) {
  const contentType = request.headers.get('Content-Type') || '';
  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('image') || form.get('file');
    if (!file || typeof file.arrayBuffer !== 'function') {
      throw new Error('Missing image file field');
    }
    return {
      bytes: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type || 'image/jpeg',
    };
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.byteLength) throw new Error('Missing image payload');
  return { bytes, contentType: contentType.split(';')[0] || 'application/octet-stream' };
}

export default {
  async scheduled(event, env, ctx) {
    const job = (async () => {
      await ensureSchema(env);
      return event.cron === DRAIN_CRON
        ? drainPending(env, DEFAULT_DRAIN_LIMIT)
        : enqueueAllImages(env);
    })();
    ctx.waitUntil(job.then((r) => console.log('scheduled job complete', event.cron, r)).catch((e) => console.error('scheduled job failed', event.cron, e)));
  },

  async queue(batch, env) {
    await ensureSchema(env);
    for (const message of batch.messages) {
      const job = message.body;
      if (!job?.r2_key) {
        message.ack();
        continue;
      }
      try {
        await processImage(env, job.r2_key, job.id);
        message.ack();
      } catch (err) {
        console.error('Queue image processing failed', job.r2_key, err);
        message.retry({ delaySeconds: 10 });
      }
    }
  },

  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';

    if (path === '/mcp') {
      return handleMcp(request, env, ctx);
    }

    try {
      await ensureSchema(env);

      if (path === '/' || path === '/health') {
        return json({
          status: 'ok',
          worker: 'pixeloracle',
          queue: QUEUE_NAME,
          auth_enabled: Boolean(env.API_SECRET),
          schema_version: SCHEMA_VERSION,
          search_modes: ['metadata', 'visual', 'hybrid'],
          mcp: '/mcp',
          bindings: {
            AI: !!env.AI,
            DB: !!env.DB,
            IMAGES: !!env.IMAGES,
            VECTORIZE: !!env.VECTORIZE,
            VECTORIZE_VISUAL: !!env.VECTORIZE_VISUAL,
            PROCESS_QUEUE: !!env.PROCESS_QUEUE,
          },
        });
      }

      if (path === '/progress' && request.method === 'GET') return json(await progress(env));

      if (path === '/images' && request.method === 'GET') {
        const limit = parseBoundedInt(url.searchParams.get('limit'), 20, 1, 100);
        const offset = parseBoundedInt(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
        const status = url.searchParams.get('status');
        let query = `SELECT id, r2_key, content_type, size_bytes, description, short_caption, tags, outfit, pose,
                            expression, setting, lighting, mood, nsfw_level, status, embedding_id,
                            visual_embedding_id, schema_version, created_at, updated_at, error
                     FROM images`;
        const params = [];
        if (status) { query += ' WHERE status = ?'; params.push(status); }
        query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        const { results } = await env.DB.prepare(query).bind(...params).all();
        return json({ images: (results || []).map(hydrateImageRow), count: results.length, limit, offset });
      }

      if (path === '/search' && request.method === 'GET') {
        const params = searchParamsFromUrl(url);
        if (!params.query) return json({ error: 'Missing query parameter q' }, 400);
        if (!['metadata', 'visual', 'hybrid'].includes(params.mode)) {
          return json({ error: 'mode must be metadata, visual or hybrid' }, 400);
        }
        return json(await searchImages(env, params));
      }

      if (path === '/search/image' && (request.method === 'GET' || request.method === 'POST')) {
        const topK = parseBoundedInt(url.searchParams.get('topK') || url.searchParams.get('top_k'), 5, 1, 30);
        const minScore = parseOptionalFloat(url.searchParams.get('min_score'));
        const filters = parseSearchFilters({
          tags: url.searchParams.get('tags'),
          nsfw_level: url.searchParams.get('nsfw_level'),
          includeExplicit: parseBoolean(url.searchParams.get('include_explicit'), false),
        });
        if (request.method === 'GET') {
          const id = url.searchParams.get('id');
          const key = url.searchParams.get('key') || url.searchParams.get('r2_key');
          if (!id && !key) return json({ error: 'Missing id or key' }, 400);
          return json(await searchByExistingImage(env, { id, key }, { topK, minScore, filters }));
        }
        const uploaded = await readUploadedImage(request);
        return json(await searchByUploadedImage(env, uploaded.bytes, uploaded.contentType, { topK, minScore, filters }));
      }

      if (path === '/image' && request.method === 'GET') {
        const key = url.searchParams.get('key');
        if (!key) return json({ error: 'Missing query parameter key' }, 400);
        const object = await env.IMAGES.get(key);
        if (!object) return json({ error: 'Image not found', key }, 404);
        const headers = new Headers(CORS);
        headers.set('Content-Type', object.httpMetadata?.contentType || 'application/octet-stream');
        headers.set('Cache-Control', 'private, max-age=300');
        return new Response(object.body, { headers });
      }

      if (path === '/image-link' && request.method === 'GET') {
        const id = url.searchParams.get('id');
        const key = url.searchParams.get('key') || url.searchParams.get('r2_key');
        let row = null;
        if (id) row = await env.DB.prepare('SELECT * FROM images WHERE id = ? LIMIT 1').bind(id).first();
        else if (key) row = await env.DB.prepare('SELECT * FROM images WHERE r2_key = ? LIMIT 1').bind(key).first();
        if (!row) return json({ error: 'Image not found' }, 404);
        return json(imageLink(url.origin, hydrateImageRow(row)));
      }

      if (path === '/enqueue' && request.method === 'POST') {
        const auth = requireAdmin(request, env);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        return json(await enqueueAllImages(env));
      }

      if (path === '/drain' && request.method === 'POST') {
        const auth = requireAdmin(request, env);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const limit = url.searchParams.get('limit') || DEFAULT_DRAIN_LIMIT;
        return json(await drainPending(env, limit));
      }

      if (path === '/backfill' && request.method === 'POST') {
        const auth = requireAdmin(request, env);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const limit = url.searchParams.get('limit') || DEFAULT_BACKFILL_LIMIT;
        return json(await backfillStructured(env, limit));
      }

      if (path === '/process' && request.method === 'POST') {
        const auth = requireAdmin(request, env);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const body = await request.json().catch(() => ({}));
        let r2Key = body.r2_key;
        let imageId = body.id;
        if (!r2Key) {
          const pending = await env.DB.prepare("SELECT id, r2_key FROM images WHERE status IN ('pending','error') ORDER BY updated_at ASC LIMIT 1").first();
          if (pending) { imageId = pending.id; r2Key = pending.r2_key; }
        }
        if (!r2Key) return json({ error: 'No image to process' }, 404);
        return json(await processImage(env, r2Key, imageId));
      }

      if (path === '/r2' && request.method === 'GET') {
        const auth = requireAdmin(request, env);
        if (!auth.ok) return json({ error: auth.error }, auth.status);
        const listed = await env.IMAGES.list({ limit: 1000 });
        return json({ objects: listed.objects || [], truncated: listed.truncated, cursor: listed.cursor });
      }

      return json({ error: 'Not found', path }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: err.message || String(err) }, 500);
    }
  },
};

export { backfillStructured, drainPending, enqueueAllImages };
