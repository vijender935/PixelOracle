import { EMBED_DIMENSIONS, METADATA_EMBED_MODEL, VISUAL_EMBED_MODEL } from './constants.js';

export function extractEmbedding(result) {
  if (!result) return null;
  const first = result.data?.[0];
  if (Array.isArray(first) && typeof first[0] === 'number') return first;
  if (Array.isArray(first?.embedding)) return first.embedding;
  if (Array.isArray(result.data) && typeof result.data[0] === 'number') return result.data;
  if (Array.isArray(result.embedding)) return result.embedding;
  return null;
}

export async function embedMetadataText(env, text) {
  const embedRes = await env.AI.run(METADATA_EMBED_MODEL, { text: [text] });
  const vector = extractEmbedding(embedRes);
  if (!vector?.length) throw new Error('Metadata embedding failed');
  return vector;
}

export async function embedVisualImage(env, imageDataUrl) {
  const embedRes = await env.AI.run(VISUAL_EMBED_MODEL, {
    messages: [
      [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: imageDataUrl } }],
        },
      ],
    ],
    dimensions: EMBED_DIMENSIONS,
  });
  const vector = extractEmbedding(embedRes);
  if (!vector?.length) throw new Error('Visual image embedding failed');
  return vector;
}

export async function embedVisualText(env, query) {
  const embedRes = await env.AI.run(VISUAL_EMBED_MODEL, {
    input: [`task: search result | query: ${query}`],
    dimensions: EMBED_DIMENSIONS,
  });
  const vector = extractEmbedding(embedRes);
  if (!vector?.length) throw new Error('Visual text embedding failed');
  return vector;
}
