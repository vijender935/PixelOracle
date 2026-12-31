export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id',
};

export const QUEUE_NAME = 'ai-images-process';
export const STALE_AFTER_MINUTES = 30;
export const DRAIN_CRON = '*/10 * * * *';
export const DEFAULT_DRAIN_LIMIT = 40;
export const DEFAULT_BACKFILL_LIMIT = 25;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const SCHEMA_VERSION = 2;

export const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
export const METADATA_EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
export const VISUAL_EMBED_MODEL = '@cf/google/embeddinggemma-2';
export const EMBED_DIMENSIONS = 768;

export const HYBRID_VISUAL_WEIGHT = 0.7;
export const HYBRID_METADATA_WEIGHT = 0.3;
export const HYBRID_RRF_K = 60;

export const SEARCH_MODES = new Set(['metadata', 'visual', 'hybrid']);
export const NSFW_LEVELS = ['safe', 'suggestive', 'explicit'];

export const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|gif)$/i;

export const MCP_RATE_LIMIT = 30;
export const MCP_RATE_WINDOW_MS = 60_000;
