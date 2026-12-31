const IMAGE_COLUMNS = [
  ['short_caption', 'TEXT'],
  ['outfit', 'TEXT'],
  ['pose', 'TEXT'],
  ['expression', 'TEXT'],
  ['setting', 'TEXT'],
  ['lighting', 'TEXT'],
  ['mood', 'TEXT'],
  ['nsfw_level', 'TEXT'],
  ['schema_version', 'INTEGER DEFAULT 1'],
  ['visual_embedding_id', 'TEXT'],
  ['metadata_text', 'TEXT'],
];

let schemaReady = false;

export function resetSchemaCache() {
  schemaReady = false;
}

async function existingColumns(env) {
  const { results } = await env.DB.prepare('PRAGMA table_info(images)').all();
  return new Set((results || []).map((row) => row.name));
}

export async function ensureSchema(env) {
  if (schemaReady || !env?.DB) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS images (
      id TEXT PRIMARY KEY,
      r2_key TEXT NOT NULL UNIQUE,
      etag TEXT,
      content_type TEXT,
      size_bytes INTEGER,
      description TEXT,
      tags TEXT,
      status TEXT,
      embedding_id TEXT,
      error TEXT,
      created_at TEXT,
      updated_at TEXT,
      processed_at TEXT
    )
  `).run();

  const columns = await existingColumns(env);
  for (const [name, type] of IMAGE_COLUMNS) {
    if (columns.has(name)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE images ADD COLUMN ${name} ${type}`).run();
    } catch (err) {
      const message = String(err?.message || err);
      if (!/duplicate column/i.test(message)) throw err;
    }
  }

  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_images_status ON images(status)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_images_nsfw ON images(nsfw_level)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_images_schema ON images(schema_version)').run();
  schemaReady = true;
}

export function serializeJson(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function parseJsonField(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function hydrateImageRow(row) {
  if (!row) return row;
  return {
    ...row,
    tags: parseJsonField(row.tags, row.tags ? String(row.tags).split(',').map((t) => t.trim()).filter(Boolean) : []),
    outfit: parseJsonField(row.outfit, row.outfit || null),
    mood: parseJsonField(row.mood, row.mood ? String(row.mood).split(',').map((t) => t.trim()).filter(Boolean) : []),
  };
}
