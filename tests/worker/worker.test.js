import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../../src/index.js';

async function fetchWorker(path, init) {
  const request = new Request(`https://pixeloracle.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('pixeloracle worker', () => {
  it('reports health, schema version, and visual index binding', async () => {
    const response = await fetchWorker('/health');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.worker).toBe('pixeloracle');
    expect(body.schema_version).toBe(2);
    expect(body.search_modes).toEqual(['metadata', 'visual', 'hybrid']);
    expect(body.bindings.VECTORIZE_VISUAL).toBe(true);
  });

  it('keeps /search backwards compatible on missing q', async () => {
    const response = await fetchWorker('/search');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Missing query parameter q' });
  });

  it('fails closed on admin endpoints when API_SECRET is unset', async () => {
    const response = await fetchWorker('/enqueue', { method: 'POST' });
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/API_SECRET/);
  });

  it('rejects unauthorized backfill without queueing work', async () => {
    const unauth = await fetchWorker('/backfill', { method: 'POST' });
    expect([401, 503]).toContain(unauth.status);
  });

  it('lists images after ensuring the structured schema', async () => {
    const response = await fetchWorker('/images?limit=5');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Array.isArray(body.images)).toBe(true);
  });

  it('rejects an unknown search mode', async () => {
    const response = await fetchWorker('/search?q=red+dress&mode=lexical');
    expect(response.status).toBe(400);
  });

  it('exposes MCP tools over streamable HTTP', async () => {
    const response = await fetchWorker('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'pixeloracle-test', version: '1.0.0' },
        },
      }),
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    const payload = raw.trim().startsWith('{')
      ? JSON.parse(raw)
      : JSON.parse(raw.split('data:').pop().trim());
    expect(payload.result?.serverInfo?.name || payload.serverInfo?.name).toBe('pixeloracle');
  });
});
