import { describe, expect, it } from 'vitest';
import {
  buildMetadataEmbeddingText,
  extractJsonObject,
  normalizeNsfwLevel,
  parseVisionOutput,
} from '../../src/vision.js';

describe('vision JSON parsing', () => {
  it('parses fenced JSON and normalizes fields', () => {
    const raw = '```json\n{"description":"A red dress outdoors.","short_caption":"Red dress","tags":["Red Dress","Outdoor"],"outfit":{"primary":"dress","style":"evening","color":["red"],"details":["silk"]},"pose":"standing","expression":"smile","setting":"garden","lighting":"golden hour","mood":["warm"],"nsfw_level":"safe"}\n```';
    const meta = parseVisionOutput({ response: raw });
    expect(meta.description_source).toBe('vision-json');
    expect(meta.tags).toEqual(['red dress', 'outdoor']);
    expect(meta.outfit.primary).toBe('dress');
    expect(meta.nsfw_level).toBe('safe');
  });

  it('repairs trailing commas and falls back from prose', () => {
    expect(extractJsonObject('{"description":"Coat",}')).toEqual({ description: 'Coat' });
    const fallback = parseVisionOutput({ response: 'A woman wearing a navy coat on a city street.' });
    expect(fallback.description_source).toBe('vision-fallback');
    expect(fallback.description).toContain('navy coat');
    expect(fallback.nsfw_level).toBe('safe');
  });

  it('normalizes NSFW labels and builds embedding text', () => {
    expect(normalizeNsfwLevel('NSFW')).toBe('explicit');
    expect(normalizeNsfwLevel('1')).toBe('suggestive');
    const text = buildMetadataEmbeddingText({
      description: 'Black boots',
      short_caption: 'Boots',
      tags: ['boots'],
      outfit: { primary: 'boots', style: 'street', color: ['black'], details: ['leather'] },
      pose: 'walking',
      expression: '',
      setting: 'street',
      lighting: 'overcast',
      mood: ['cool'],
      nsfw_level: 'safe',
    });
    expect(text).toContain('Black boots');
    expect(text).toContain('leather');
  });
});
