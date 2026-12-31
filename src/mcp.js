import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import { clientKey, fromBase64, json } from './http.js';
import { checkRateLimit } from './rate-limit.js';
import { imageLink, parseSearchFilters, searchByExistingImage, searchByUploadedImage, searchImages } from './search.js';
import { ensureSchema, hydrateImageRow } from './schema.js';

function toolResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function toolError(message) {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

export function createPixelOracleMcpServer(env, request) {
  const origin = new URL(request.url).origin;
  const server = new McpServer({
    name: 'pixeloracle',
    version: '2.0.0',
  });

  server.registerTool(
    'search_images',
    {
      description: 'Search the PixelOracle catalog with metadata, visual, or hybrid retrieval.',
      inputSchema: z.object({
        query: z.string().min(1),
        top_k: z.number().int().min(1).max(30).optional(),
        mode: z.enum(['metadata', 'visual', 'hybrid']).optional(),
        min_score: z.number().optional(),
        tags: z.array(z.string()).optional(),
        nsfw_level: z.enum(['safe', 'suggestive', 'explicit']).optional(),
        include_explicit: z.boolean().optional(),
      }),
    },
    async ({ query, top_k, mode, min_score, tags, nsfw_level, include_explicit }) => {
      try {
        await ensureSchema(env);
        const result = await searchImages(env, {
          query,
          topK: top_k || 5,
          mode: mode || 'hybrid',
          minScore: min_score ?? null,
          filters: parseSearchFilters({
            tags: (tags || []).join(','),
            nsfw_level,
            includeExplicit: Boolean(include_explicit),
          }),
        });
        return toolResult(result);
      } catch (err) {
        return toolError(err.message || String(err));
      }
    },
  );

  server.registerTool(
    'search_by_image',
    {
      description: 'Find visually similar catalog images from an existing id/r2_key or a base64 image.',
      inputSchema: z.object({
        id: z.string().optional(),
        r2_key: z.string().optional(),
        image_base64: z.string().optional(),
        top_k: z.number().int().min(1).max(30).optional(),
        include_explicit: z.boolean().optional(),
      }),
    },
    async ({ id, r2_key, image_base64, top_k, include_explicit }) => {
      try {
        await ensureSchema(env);
        const options = {
          topK: top_k || 5,
          filters: parseSearchFilters({ includeExplicit: Boolean(include_explicit) }),
        };
        if (image_base64) {
          const bytes = fromBase64(image_base64);
          return toolResult(await searchByUploadedImage(env, bytes, 'image/jpeg', options));
        }
        if (id || r2_key) {
          return toolResult(await searchByExistingImage(env, { id, key: r2_key }, options));
        }
        return toolError('Provide id, r2_key, or image_base64');
      } catch (err) {
        return toolError(err.message || String(err));
      }
    },
  );

  server.registerTool(
    'get_image_link',
    {
      description: 'Return a Worker URL that streams a private R2 image.',
      inputSchema: z.object({
        id: z.string().optional(),
        r2_key: z.string().optional(),
      }),
    },
    async ({ id, r2_key }) => {
      try {
        await ensureSchema(env);
        let row = null;
        if (id) {
          row = await env.DB.prepare('SELECT * FROM images WHERE id = ? LIMIT 1').bind(id).first();
        } else if (r2_key) {
          row = await env.DB.prepare('SELECT * FROM images WHERE r2_key = ? LIMIT 1').bind(r2_key).first();
        }
        if (!row) return toolError('Image not found');
        return toolResult(imageLink(origin, hydrateImageRow(row)));
      } catch (err) {
        return toolError(err.message || String(err));
      }
    },
  );

  return server;
}

export async function handleMcp(request, env, ctx) {
  const limit = checkRateLimit(`mcp:${clientKey(request)}`);
  if (!limit.allowed) {
    return json(
      { error: 'Rate limit exceeded', retry_after_ms: limit.retryAfterMs },
      429,
      { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000) || 1) },
    );
  }

  const handler = createMcpHandler(
    () => createPixelOracleMcpServer(env, request),
    { route: '/mcp', responseMode: 'json' },
  );

  try {
    return await handler(request, env, ctx);
  } catch (err) {
    console.error('MCP handler failed', err);
    return json({ error: err.message || String(err) }, 500);
  }
}
