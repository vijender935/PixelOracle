import { NSFW_LEVELS, VISION_MODEL } from './constants.js';

export const VISION_SYSTEM_PROMPT =
  'You are an image catalog assistant. Reply with one JSON object only. Do not wrap it in markdown.';

export const VISION_USER_PROMPT = `Analyze this fashion/lifestyle photo and return JSON with exactly these keys:
{
  "description": "80-120 word specific search-oriented description of clothing, colors, style, mood, setting, and notable objects",
  "short_caption": "one sentence summary",
  "tags": ["lowercase", "search", "tags"],
  "outfit": {"primary": "", "style": "", "color": [], "details": []},
  "pose": "",
  "expression": "",
  "setting": "",
  "lighting": "",
  "mood": ["", ""],
  "nsfw_level": "safe"
}
nsfw_level must be one of: safe, suggestive, explicit.
Use safe for ordinary fashion/lifestyle photos, suggestive for revealing or sexualized posing without explicit content, and explicit for nudity or sexual content.`;

function asString(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(asString).filter(Boolean).join(', ');
  if (typeof value === 'object') return '';
  return String(value).trim();
}

function asStringArray(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(asString).filter(Boolean))];
  }
  if (typeof value === 'string' && value.trim()) {
    return [...new Set(value.split(/[,|]/).map((part) => part.trim()).filter(Boolean))];
  }
  return [];
}

function normalizeOutfit(value) {
  if (!value) return { primary: '', style: '', color: [], details: [] };
  if (typeof value === 'string') {
    return { primary: value.trim(), style: '', color: [], details: [] };
  }
  if (typeof value !== 'object') {
    return { primary: '', style: '', color: [], details: [] };
  }
  return {
    primary: asString(value.primary),
    style: asString(value.style),
    color: asStringArray(value.color),
    details: asStringArray(value.details),
  };
}

export function normalizeNsfwLevel(value) {
  const raw = asString(value).toLowerCase();
  if (!raw) return 'safe';
  if (NSFW_LEVELS.includes(raw)) return raw;
  if (['sfw', 'none', 'clean', 'pg'].includes(raw)) return 'safe';
  if (['nsfw', 'adult', 'nude', 'nudity', 'porn', 'sexual'].includes(raw)) return 'explicit';
  if (['suggestive', 'revealing', 'sexy', 'racy'].includes(raw)) return 'suggestive';
  if (raw === '0') return 'safe';
  if (raw === '1') return 'suggestive';
  if (raw === '2' || raw === '3') return 'explicit';
  return 'safe';
}

export function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();

  const attempts = [candidate];
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) attempts.push(candidate.slice(start, end + 1));

  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      const repaired = attempt
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2018\u2019]/g, "'");
      try {
        const parsed = JSON.parse(repaired);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        // Keep trying looser candidates.
      }
    }
  }
  return null;
}

export function visionResponseText(vision) {
  if (!vision) return '';
  if (typeof vision === 'string') return vision;
  return (
    vision.response ||
    vision.result ||
    vision.description ||
    vision.choices?.[0]?.message?.content ||
    ''
  );
}

export function fallbackMetadata(text) {
  const description = String(text || '').trim();
  return {
    description,
    short_caption: description.slice(0, 140),
    tags: [],
    outfit: { primary: '', style: '', color: [], details: [] },
    pose: '',
    expression: '',
    setting: '',
    lighting: '',
    mood: [],
    nsfw_level: 'safe',
    description_source: 'vision-fallback',
  };
}

export function normalizeVisionMetadata(parsed, rawText) {
  if (!parsed) return fallbackMetadata(rawText);
  const description = asString(parsed.description || parsed.caption || rawText);
  if (!description) return fallbackMetadata(rawText);
  return {
    description,
    short_caption: asString(parsed.short_caption || parsed.caption).slice(0, 240) || description.slice(0, 140),
    tags: asStringArray(parsed.tags).map((tag) => tag.toLowerCase()).slice(0, 24),
    outfit: normalizeOutfit(parsed.outfit),
    pose: asString(parsed.pose),
    expression: asString(parsed.expression),
    setting: asString(parsed.setting),
    lighting: asString(parsed.lighting),
    mood: asStringArray(parsed.mood).slice(0, 8),
    nsfw_level: normalizeNsfwLevel(parsed.nsfw_level),
    description_source: 'vision-json',
  };
}

export function parseVisionOutput(vision) {
  const text = visionResponseText(vision);
  if (!text) throw new Error('Vision model returned no usable description');
  const parsed = extractJsonObject(text);
  const metadata = normalizeVisionMetadata(parsed, text);
  if (!metadata.description || metadata.description.startsWith('{') && metadata.description_source !== 'vision-json') {
    throw new Error('Vision model returned no usable description');
  }
  return metadata;
}

export function buildMetadataEmbeddingText(meta) {
  const outfit = meta.outfit || {};
  const parts = [
    meta.description,
    meta.short_caption,
    (meta.tags || []).join(' '),
    outfit.primary,
    outfit.style,
    (outfit.color || []).join(' '),
    (outfit.details || []).join(' '),
    meta.pose,
    meta.expression,
    meta.setting,
    meta.lighting,
    (meta.mood || []).join(' '),
    meta.nsfw_level,
  ];
  return parts.map((part) => String(part || '').trim()).filter(Boolean).join(' | ');
}

export async function describeImage(env, imageDataUrl) {
  const vision = await env.AI.run(VISION_MODEL, {
    messages: [
      { role: 'system', content: VISION_SYSTEM_PROMPT },
      { role: 'user', content: VISION_USER_PROMPT },
    ],
    image: imageDataUrl,
    max_tokens: 700,
    temperature: 0.2,
  });
  return parseVisionOutput(vision);
}
