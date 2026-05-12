/**
 * Album Coherence Service
 *
 * Groups verified tracks by album (artist + album-name fuzzy key) and shares
 * a single high-quality album-art fetch + a canonical album-name spelling
 * across every track in the group.
 *
 * Why it exists:
 *   - Files from the same album should end up with identical cover art and
 *     identical "Album" / "Album Artist" / "Year" tags so a library scanner
 *     classifies them as one album.
 *   - When two tracks from the same album get artwork from different sources
 *     (one from CAA, one from Deezer) the file manager may render them as two
 *     separate albums even though the songs ARE the same album.
 *   - We can't know the entire album cohort upfront because tracks stream in
 *     concurrently — but we can de-duplicate art fetches via an in-flight
 *     promise map keyed by `${artist}::${album}`, and also overwrite per-track
 *     album metadata fields after the fact when a canonical entry appears.
 *
 * The class is intentionally process-local (no persistence) — for cross-session
 * art reuse we rely on the existing PersistentLyricsCache-style approach in
 * persistentCache.ts (extended in a follow-up).
 */

import type { AlbumArtResult } from './albumArtFetcher';
import { normalizeText } from './trackVerifier';

/** Canonical info shared across all tracks in an album. */
export interface AlbumGroupRecord {
  /** Group key: normalised "artist::album" used as map key */
  key: string;
  /** Pretty artist + album as they will be written to tags */
  canonicalArtist: string;
  canonicalAlbum: string;
  /** Optional release year, set by the first contributor that has one */
  year: number | null;
  /** Optional release genre tags shared across the album */
  genres: string[];
  /**
   * Promise that resolves to the album art (or null) once the first concurrent
   * worker that requests this album finishes the fetch cascade.
   */
  artPromise: Promise<AlbumArtResult | null>;
  /** Label of the source that ultimately supplied the art (for reporting). */
  artSource: string | null;
}

/**
 * Maximum number of distinct albums we keep in the cache before evicting the
 * oldest entries. 1000 covers a typical re-tagging session of ~10k songs
 * (~10 tracks/album) without unbounded memory growth.
 */
const MAX_ALBUM_CACHE_ENTRIES = 1000;

/**
 * Compute the normalised group key from an artist + album pair.
 * Tracks with no album fall back to using their title — the caller should
 * decide whether such tracks really belong in album-coherence at all (we use
 * `null` as a signal to skip).
 */
export function albumGroupKey(
  artist: string | null | undefined,
  album: string | null | undefined,
): string | null {
  const a = normalizeText(artist);
  const b = normalizeText(album);
  if (!a || !b) return null;
  return `${a}::${b}`;
}

/**
 * Coordinates album-level state across concurrent track processors.
 *
 * Workflow per-track:
 *   const key = AlbumCoherence.key(artist, album);
 *   if (key) {
 *     const group = coherence.lookup(key);
 *     if (group) {
 *       // re-use group.canonicalAlbum, group.year, group.artPromise
 *     } else {
 *       const fresh = coherence.register(key, {...}, () => runArtCascade());
 *       await fresh.artPromise;
 *     }
 *   }
 */
export class AlbumCoherence {
  /** Ordered map for FIFO LRU eviction. */
  private groups: Map<string, AlbumGroupRecord> = new Map();

  /**
   * Looks up an existing album group; returns undefined if not yet registered.
   * Touches LRU ordering on hit so frequently-used albums stay resident.
   */
  lookup(key: string): AlbumGroupRecord | undefined {
    const record = this.groups.get(key);
    if (!record) return undefined;
    // Move-to-end for LRU semantics
    this.groups.delete(key);
    this.groups.set(key, record);
    return record;
  }

  /**
   * Registers a new album group and kicks off the art fetch.
   * If `key` is already registered, returns the existing record — caller
   * should always pass `lookup()` first when it cares about identity.
   */
  register(
    key: string,
    info: {
      canonicalArtist: string;
      canonicalAlbum: string;
      year?: number | null;
      genres?: string[];
    },
    runArtCascade: () => Promise<AlbumArtResult | null>,
  ): AlbumGroupRecord {
    const existing = this.groups.get(key);
    if (existing) return existing;

    const record: AlbumGroupRecord = {
      key,
      canonicalArtist: info.canonicalArtist,
      canonicalAlbum: info.canonicalAlbum,
      year: info.year ?? null,
      genres: info.genres ? [...info.genres] : [],
      artSource: null,
      artPromise: Promise.resolve(null),
    };
    // Wrap art cascade with a .catch so a rejected promise never leaves the
    // shared state in a bad slot (audit issue #9).
    record.artPromise = (async (): Promise<AlbumArtResult | null> => {
      try {
        return await runArtCascade();
      } catch {
        return null;
      }
    })();

    this.groups.set(key, record);
    this.evictIfNeeded();
    return record;
  }

  /**
   * Update the album-art source label *after* the cascade resolves so the UI
   * can report which provider supplied the artwork (CAA, Deezer, etc.).
   * Safe to call multiple times — last write wins, but each art cascade
   * generally resolves once.
   */
  setArtSource(key: string, source: string | null): void {
    const record = this.groups.get(key);
    if (record) record.artSource = source;
  }

  /**
   * Drop all cached entries (used by the BatchProcessor between runs).
   */
  clear(): void {
    this.groups.clear();
  }

  /** Number of cached album groups. */
  get size(): number {
    return this.groups.size;
  }

  /**
   * Bounded eviction: when the cache grows past MAX_ALBUM_CACHE_ENTRIES,
   * remove the oldest entries (insertion-order Maps make this O(1)).
   */
  private evictIfNeeded(): void {
    while (this.groups.size > MAX_ALBUM_CACHE_ENTRIES) {
      const firstKey = this.groups.keys().next().value;
      if (firstKey === undefined) break;
      this.groups.delete(firstKey);
    }
  }

  /** Static helper mirroring the free function for ergonomics. */
  static key(
    artist: string | null | undefined,
    album: string | null | undefined,
  ): string | null {
    return albumGroupKey(artist, album);
  }
}
