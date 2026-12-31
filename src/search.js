import {
  HYBRID_METADATA_WEIGHT,
  HYBRID_RRF_K,
  HYBRID_VISUAL_WEIGHT,
  SEARCH_MODES,
} from './constants.js';
import { embedMetadataText, embedVisualImage, embedVisualText } from './embed.js';
import { hydrateImageRow } from './schema.js';

export function rrfFuse(visualHits, metadataHits, {
  visualWeight = HYBRID_VISUAL_WEIGHT,
  metadataWeight = HYBRID_METADATA_WEIGHT,
  rrfK = HYBRID_RRF_K,
  limit = 5,
} = {}) {
  const byId = new Map();
  const scores = new Map();

  const addHits = (hits, weight) => {
    hits.forEach((hit, index) => {
      const id = String(hit.id);
      if (!byId.has(id)) byId.set(id, hit);
      scores.set(id, (scores.get(id) || 0) + weight / (rrfK + index + 1));
    });
  };

  addHits(visualHits || [], visualWeight);
  addHits(metadataHits || [], metadataWeight);

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, score]) => ({
      ...byId.get(id),
      id,
      score,
      visual_score: (visualHits || []).find((hit) => String(hit.id) === id)?.score ?? null,
      metadata_score: (metadataHits || []).find((hit) => String(hit.id) === id)?.score ?? null,
    }));
}

export function applyScoreCutoff(matches, minScore) {
  if (minScore == null) return matches;
  return matches.filter((match) => Number(match.score) >= minScore);
}

export function imagePassesFilters(image, filters = {}) {
  if (!image) return false;
  const includeExplicit = Boolean(filters.includeExplicit);
  const nsfw = String(image.nsfw_level || '').toLowerCase();
  if (!includeExplicit && nsfw === 'explicit') return false;
  if (filters.nsfwLevel && nsfw && nsfw !== filters.nsfwLevel) return false;
  if (filters.nsfwLevel && !nsfw && filters.nsfwLevel !== 'safe') return false;

  const wantedTags = (filters.tags || []).map((tag) => String(tag).toLowerCase()).filter(Boolean);
  if (wantedTags.length) {
    const have = new Set((image.tags || []).map((tag) => String(tag).toLowerCase()));
    if (!wantedTags.every((tag) => have.has(tag))) return false;
  }
  return true;
}

export function parseSearchFilters(params) {
  const tagsRaw = params.tags || params.tag || '';
  const tags = String(tagsRaw)
    .split(',')
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
  const nsfwLevel = params.nsfw_level ? String(params.nsfw_level).toLowerCase() : '';
  return {
    tags,
    nsfwLevel: nsfwLevel || null,
    includeExplicit: Boolean(params.includeExplicit),
  };
}

async function loadImagesByIds(env, ids) {
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT * FROM images WHERE id IN (${placeholders}) OR embedding_id IN (${placeholders})`
  ).bind(...ids, ...ids).all();
  const byId = new Map();
  for (const row of results || []) {
    const hydrated = hydrateImageRow(row);
    byId.set(row.id, hydrated);
    if (row.embedding_id) byId.set(row.embedding_id, hydrated);
  }
  return byId;
}

async function queryIndex(index, vector, topK) {
  if (!index) return [];
  const result = await index.query(vector, {
    topK,
    returnMetadata: 'indexed',
  });
  return result?.matches || [];
}

function candidateLimit(topK, hasFilters) {
  const multiplier = hasFilters ? 4 : 2;
  return Math.min(50, Math.max(topK * multiplier, topK));
}

function decorateResults(matches, imagesById, filters, minScore) {
  const results = [];
  for (const match of matches) {
    const image = imagesById.get(match.id) || null;
    if (!imagePassesFilters(image || { nsfw_level: match.metadata?.nsfw_level, tags: [] }, filters)) {
      continue;
    }
    results.push({
      id: match.id,
      score: match.score,
      visual_score: match.visual_score ?? null,
      metadata_score: match.metadata_score ?? null,
      r2_key: image?.r2_key || match.metadata?.r2_key || null,
      image,
      metadata: match.metadata || null,
    });
  }
  return applyScoreCutoff(results, minScore);
}

export async function searchImages(env, {
  query,
  topK = 5,
  mode = 'hybrid',
  minScore = null,
  filters = {},
} = {}) {
  if (!query || !String(query).trim()) throw new Error('Missing query');
  if (!SEARCH_MODES.has(mode)) throw new Error('mode must be metadata, visual or hybrid');

  const clean = String(query).trim();
  const hasFilters = Boolean(filters.tags?.length || filters.nsfwLevel || !filters.includeExplicit);
  const pool = candidateLimit(topK, hasFilters);

  let visualHits = [];
  let metadataHits = [];

  if (mode === 'visual' || mode === 'hybrid') {
    try {
      const visualVector = await embedVisualText(env, clean);
      visualHits = await queryIndex(env.VECTORIZE_VISUAL, visualVector, pool);
    } catch (err) {
      if (mode === 'visual') throw err;
      console.error('Visual search unavailable, continuing with metadata', err);
    }
  }

  if (mode === 'metadata' || mode === 'hybrid') {
    const metadataVector = await embedMetadataText(env, clean);
    metadataHits = await queryIndex(env.VECTORIZE, metadataVector, pool);
  }

  let fused;
  if (mode === 'hybrid') {
    fused = rrfFuse(visualHits, metadataHits, { limit: pool });
  } else if (mode === 'visual') {
    fused = visualHits.map((hit) => ({ ...hit, visual_score: hit.score, metadata_score: null }));
  } else {
    fused = metadataHits.map((hit) => ({ ...hit, visual_score: null, metadata_score: hit.score }));
  }

  const ids = fused.map((match) => match.id).filter(Boolean);
  const imagesById = await loadImagesByIds(env, ids);
  const results = decorateResults(fused, imagesById, filters, minScore).slice(0, topK);
  const images = results.map((result) => result.image).filter(Boolean);

  return {
    query: clean,
    mode,
    topK,
    min_score: minScore,
    filters: {
      tags: filters.tags || [],
      nsfw_level: filters.nsfwLevel || null,
      include_explicit: Boolean(filters.includeExplicit),
    },
    count: results.length,
    results,
    matches: results.map((result) => ({
      id: result.id,
      score: result.score,
      metadata: result.metadata,
    })),
    images,
  };
}

export async function searchByImageVector(env, visualVector, {
  topK = 5,
  minScore = null,
  filters = {},
  excludeId = null,
} = {}) {
  const pool = candidateLimit(topK + (excludeId ? 1 : 0), true);
  const hits = await queryIndex(env.VECTORIZE_VISUAL, visualVector, pool);
  const filteredHits = excludeId ? hits.filter((hit) => hit.id !== excludeId) : hits;
  const ids = filteredHits.map((hit) => hit.id).filter(Boolean);
  const imagesById = await loadImagesByIds(env, ids);
  const results = decorateResults(
    filteredHits.map((hit) => ({ ...hit, visual_score: hit.score, metadata_score: null })),
    imagesById,
    filters,
    minScore,
  ).slice(0, topK);

  return {
    query: '<image>',
    mode: 'visual',
    topK,
    min_score: minScore,
    count: results.length,
    results,
    matches: results.map((result) => ({
      id: result.id,
      score: result.score,
      metadata: result.metadata,
    })),
    images: results.map((result) => result.image).filter(Boolean),
  };
}

export async function searchByUploadedImage(env, bytes, contentType, options) {
  const { toBase64 } = await import('./http.js');
  const dataUrl = `data:${contentType || 'image/jpeg'};base64,${toBase64(bytes)}`;
  const vector = await embedVisualImage(env, dataUrl);
  return searchByImageVector(env, vector, options);
}

export async function searchByExistingImage(env, { id, key }, options) {
  let row = null;
  if (id) {
    row = await env.DB.prepare('SELECT * FROM images WHERE id = ? OR embedding_id = ? LIMIT 1').bind(id, id).first();
  } else if (key) {
    row = await env.DB.prepare('SELECT * FROM images WHERE r2_key = ? LIMIT 1').bind(key).first();
  }
  if (!row?.r2_key) throw new Error('Image not found');

  if (row.visual_embedding_id && env.VECTORIZE_VISUAL?.getByIds) {
    try {
      const stored = await env.VECTORIZE_VISUAL.getByIds([row.visual_embedding_id]);
      const values = stored?.[0]?.values;
      if (Array.isArray(values) && values.length) {
        return searchByImageVector(env, values, { ...options, excludeId: row.id });
      }
    } catch (err) {
      console.error('Stored visual vector lookup failed, embedding image instead', err);
    }
  }

  const object = await env.IMAGES.get(row.r2_key);
  if (!object) throw new Error('Image not found in R2');
  const bytes = new Uint8Array(await object.arrayBuffer());
  const contentType = object.httpMetadata?.contentType || row.content_type || 'image/jpeg';
  const result = await searchByUploadedImage(env, bytes, contentType, { ...options, excludeId: row.id });
  return { ...result, source_id: row.id, source_r2_key: row.r2_key };
}

export function imageLink(origin, image) {
  if (!image?.r2_key) return null;
  const url = new URL('/image', origin);
  url.searchParams.set('key', image.r2_key);
  return {
    id: image.id,
    r2_key: image.r2_key,
    image_url: url.toString(),
    content_type: image.content_type || null,
  };
}
