/**
 * Tests for the AlbumCoherence service.
 *
 * Verifies that:
 *   - Tracks sharing artist+album reuse the same in-flight art promise.
 *   - The cache evicts oldest entries beyond its bound.
 *   - Art-cascade rejections never poison the cached value.
 */

import { describe, it, expect, vi } from 'vitest';
import { AlbumCoherence, albumGroupKey } from '../../../src/main/services/albumCoherence';

describe('albumGroupKey', () => {
  it('returns null when artist or album missing', () => {
    expect(albumGroupKey(null, 'X')).toBeNull();
    expect(albumGroupKey('Y', null)).toBeNull();
    expect(albumGroupKey('', '')).toBeNull();
  });

  it('normalises casing + diacritics so "Beatles" and "BEATLES" share a group', () => {
    const k1 = albumGroupKey('The Beatles', 'Abbey Road');
    const k2 = albumGroupKey('the beatles', 'abbey road');
    expect(k1).toBe(k2);
  });
});

describe('AlbumCoherence', () => {
  it('runs the art cascade exactly once for the same album group', async () => {
    const coherence = new AlbumCoherence();
    const cascade = vi.fn().mockResolvedValue({ data: Buffer.from('x'), mimeType: 'image/jpeg' });

    const key = albumGroupKey('Foo', 'Bar')!;
    const g1 = coherence.register(
      key,
      { canonicalArtist: 'Foo', canonicalAlbum: 'Bar' },
      cascade,
    );
    const g2 = coherence.lookup(key)!;
    // Second concurrent worker awaits the SAME promise
    await g1.artPromise;
    await g2.artPromise;
    expect(cascade).toHaveBeenCalledTimes(1);
  });

  it('survives a rejecting art cascade — caller gets null, no unhandled rejection', async () => {
    const coherence = new AlbumCoherence();
    const cascade = vi.fn().mockRejectedValue(new Error('network blew up'));

    const key = albumGroupKey('Foo', 'Bar')!;
    const group = coherence.register(
      key,
      { canonicalArtist: 'Foo', canonicalAlbum: 'Bar' },
      cascade,
    );
    const result = await group.artPromise;
    expect(result).toBeNull();
  });

  it('evicts the oldest entries past the cache bound', () => {
    const coherence = new AlbumCoherence();
    // Register enough groups to exceed the bound (1000 internally)
    const noopCascade = (): Promise<null> => Promise.resolve(null);
    for (let i = 0; i < 1050; i++) {
      coherence.register(
        `artist-${i}::album-${i}`,
        { canonicalArtist: `a${i}`, canonicalAlbum: `b${i}` },
        noopCascade,
      );
    }
    expect(coherence.size).toBeLessThanOrEqual(1000);
    // Newest entries should still be present
    expect(coherence.lookup('artist-1049::album-1049')).toBeDefined();
    // Oldest entries should have been evicted
    expect(coherence.lookup('artist-0::album-0')).toBeUndefined();
  });

  it('lookup() touches LRU order so frequently-used groups stay resident', () => {
    const coherence = new AlbumCoherence();
    const noopCascade = (): Promise<null> => Promise.resolve(null);
    coherence.register('a::1', { canonicalArtist: 'a', canonicalAlbum: '1' }, noopCascade);
    coherence.register('a::2', { canonicalArtist: 'a', canonicalAlbum: '2' }, noopCascade);
    // Touch a::1 — moves it to the end of the LRU order.
    coherence.lookup('a::1');
    // Register exactly enough additional entries to push out a::2 (the oldest
    // after the touch) but keep a::1. Cache bound is 1000; we have 2 already,
    // so 999 more entries → 1001 total → 1 eviction → a::2 (oldest) gone.
    for (let i = 0; i < 999; i++) {
      coherence.register(
        `b::${i}`,
        { canonicalArtist: 'b', canonicalAlbum: String(i) },
        noopCascade,
      );
    }
    // a::1 should outlive a::2 because it was touched.
    expect(coherence.lookup('a::1')).toBeDefined();
    expect(coherence.lookup('a::2')).toBeUndefined();
  });

  it('setArtSource records the provider label for reporting', () => {
    const coherence = new AlbumCoherence();
    const key = albumGroupKey('Foo', 'Bar')!;
    coherence.register(
      key,
      { canonicalArtist: 'Foo', canonicalAlbum: 'Bar' },
      () => Promise.resolve(null),
    );
    coherence.setArtSource(key, 'deezer');
    const group = coherence.lookup(key);
    expect(group?.artSource).toBe('deezer');
  });
});
