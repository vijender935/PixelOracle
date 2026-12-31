import { SCHEMA_VERSION } from './constants.js';
import { embedMetadataText, embedVisualImage } from './embed.js';
import { toBase64 } from './http.js';
import { assertImagePayload, isSupportedImage } from './images.js';
import { ensureSchema, serializeJson } from './schema.js';
import { buildMetadataEmbeddingText, describeImage } from './vision.js';

export async function ensureImageRow(env, r2Key, imageId, object) {
  if (imageId) return imageId;

  const existing = await env.DB.prepare(
    'SELECT id FROM images WHERE r2_key = ? LIMIT 1'
  ).bind(r2Key).first();
  if (existing?.id) return existing.id;

  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO images (id, r2_key, etag, content_type, size_bytes, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'))`
  ).bind(
    id,
    r2Key,
    object?.etag || null,
    object?.httpMetadata?.contentType || 'image/jpeg',
    object?.size || null,
  ).run();

  const row = await env.DB.prepare(
    'SELECT id FROM images WHERE r2_key = ? LIMIT 1'
  ).bind(r2Key).first();
  return row?.id || id;
}

function vectorMetadata(r2Key, meta) {
  return {
    r2_key: r2Key,
    description: meta.description,
    description_source: meta.description_source,
    short_caption: meta.short_caption,
    nsfw_level: meta.nsfw_level,
    pose: meta.pose || '',
    setting: meta.setting || '',
    lighting: meta.lighting || '',
    expression: meta.expression || '',
    mood: (meta.mood || []).join(','),
    tags: (meta.tags || []).join(','),
    schema_version: SCHEMA_VERSION,
  };
}

export async function processImage(env, r2Key, imageId) {
  await ensureSchema(env);
  if (!r2Key) throw new Error('Missing R2 key');
  const object = await env.IMAGES.get(r2Key);
  if (!object) throw new Error('Object not found in R2');
  imageId = await ensureImageRow(env, r2Key, imageId, object);

  await env.DB.prepare(
    "UPDATE images SET status = 'processing', updated_at = datetime('now'), error = NULL WHERE id = ?"
  ).bind(imageId).run();

  try {
    if (!isSupportedImage(object)) {
      throw new Error(`Unsupported file type for vision processing: ${object.httpMetadata?.contentType || r2Key}`);
    }

    if (typeof object.size === 'number' && object.size > 4 * 1024 * 1024) {
      throw new Error(`Image size (${object.size} bytes) exceeds 4194304 byte limit`);
    }

    const arrayBuffer = await object.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const contentType = object.httpMetadata?.contentType || 'image/jpeg';
    assertImagePayload(bytes, contentType, r2Key);

    const imageDataUrl = `data:${contentType};base64,${toBase64(bytes)}`;
    const meta = await describeImage(env, imageDataUrl);
    const metadataText = buildMetadataEmbeddingText(meta);
    const metadataVector = await embedMetadataText(env, metadataText);
    const visualVector = await embedVisualImage(env, imageDataUrl);
    const metadata = vectorMetadata(r2Key, meta);

    await env.VECTORIZE.upsert([{
      id: imageId,
      values: metadataVector,
      metadata,
    }]);

    if (!env.VECTORIZE_VISUAL) {
      throw new Error('Missing VECTORIZE_VISUAL binding');
    }
    await env.VECTORIZE_VISUAL.upsert([{
      id: imageId,
      values: visualVector,
      metadata,
    }]);

    await env.DB.prepare(
      `UPDATE images
       SET description = ?, short_caption = ?, tags = ?, outfit = ?, pose = ?, expression = ?,
           setting = ?, lighting = ?, mood = ?, nsfw_level = ?, metadata_text = ?,
           status = 'ready', embedding_id = ?, visual_embedding_id = ?, schema_version = ?,
           processed_at = datetime('now'), updated_at = datetime('now'), error = NULL,
           etag = ?, content_type = ?, size_bytes = ?
       WHERE id = ?`
    ).bind(
      meta.description,
      meta.short_caption,
      serializeJson(meta.tags),
      serializeJson(meta.outfit),
      meta.pose,
      meta.expression,
      meta.setting,
      meta.lighting,
      serializeJson(meta.mood),
      meta.nsfw_level,
      metadataText,
      imageId,
      imageId,
      SCHEMA_VERSION,
      object.etag || null,
      contentType,
      object.size || null,
      imageId,
    ).run();

    return {
      success: true,
      id: imageId,
      r2_key: r2Key,
      description: meta.description,
      tags: meta.tags,
      nsfw_level: meta.nsfw_level,
      embedding_id: imageId,
      schema_version: SCHEMA_VERSION,
    };
  } catch (err) {
    await env.DB.prepare(
      "UPDATE images SET status = 'error', error = ?, updated_at = datetime('now') WHERE id = ?"
    ).bind(String(err.message || err), imageId).run();
    throw err;
  }
}
