import { describe, expect, it } from 'vitest';
import { applyScoreCutoff, imagePassesFilters, parseSearchFilters, rrfFuse } from '../../src/search.js';
import { extractEmbedding } from '../../src/embed.js';
import { isAuthorized, requireAdmin } from '../../src/auth.js';
import { checkRateLimit, resetRateLimitBuckets } from '../../src/rate-limit.js';

describe('hybrid retrieval helpers', () => {
  it('fuses visual and metadata rankings with OmniRecall weights', () => {
    const fused = rrfFuse(
      [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.8 }],
      [{ id: 'b', score: 0.7 }, { id: 'c', score: 0.6 }],
      { limit: 3 },
    );
    expect(fused.map((hit) => hit.id)).toEqual(['b', 'a', 'c']);
    expect(fused[0].score).toBeGreaterThan(fused[1].score);
  });

  it('applies score cutoffs and catalog filters', () => {
    expect(applyScoreCutoff([{ score: 0.4 }, { score: 0.2 }], 0.3)).toEqual([{ score: 0.4 }]);
    const filters = parseSearchFilters({ tags: 'red,dress', includeExplicit: false });
    expect(imagePassesFilters({ tags: ['red', 'dress', 'silk'], nsfw_level: 'safe' }, filters)).toBe(true);
    expect(imagePassesFilters({ tags: ['red'], nsfw_level: 'safe' }, filters)).toBe(false);
    expect(imagePassesFilters({ tags: ['red', 'dress'], nsfw_level: 'explicit' }, filters)).toBe(false);
    expect(imagePassesFilters({ tags: ['red', 'dress'], nsfw_level: null }, filters)).toBe(true);
  });

  it('reads both BGE and EmbeddingGemma vector payloads', () => {
    expect(extractEmbedding({ data: [[0.1, 0.2]] })).toEqual([0.1, 0.2]);
    expect(extractEmbedding({ data: [{ embedding: [0.3, 0.4] }] })).toEqual([0.3, 0.4]);
  });
});

describe('admin auth and rate limiting', () => {
  it('fails closed when API_SECRET is unset', () => {
    const request = new Request('https://example.com/enqueue', { headers: { Authorization: 'Bearer secret' } });
    expect(requireAdmin(request, {})).toEqual({ ok: false, status: 503, error: 'API_SECRET is not configured' });
    expect(isAuthorized(request, { API_SECRET: 'secret' })).toBe(true);
    expect(isAuthorized(request, { API_SECRET: 'other' })).toBe(false);
  });

  it('limits repeated MCP callers', () => {
    resetRateLimitBuckets();
    expect(checkRateLimit('ip-1', 2, 1000, 0).allowed).toBe(true);
    expect(checkRateLimit('ip-1', 2, 1000, 10).allowed).toBe(true);
    expect(checkRateLimit('ip-1', 2, 1000, 20).allowed).toBe(false);
  });
});
