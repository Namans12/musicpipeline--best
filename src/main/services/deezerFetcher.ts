/**
 * Deezer Search API Fallback Metadata Fetcher
 *
 * Free, unauthenticated metadata fallback used when MusicBrainz/iTunes don't
 * find a match. Returns data mapped to MusicBrainzMetadata so the rest of the
 * pipeline can remain source-agnostic.
 */

import axios from 'axios';
import { MusicBrainzMetadata } from '../../shared/types';
import { FifoRateLimiter } from './albumArtFetcher';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DeezerSearchTerms {
  title: string;
  artist?: string;
}

export interface DeezerMetadataResult {
  metadata: MusicBrainzMetadata;
  artworkUrl?: string;
}

interface DeezerArtist {
  name: string;
}

interface DeezerAlbum {
  title: string;
  cover_xl?: string;
  cover_big?: string;
  cover_medium?: string;
  release_date?: string;
}

interface DeezerTrack {
  id: number;
  title: string;
  artist: DeezerArtist;
  album?: DeezerAlbum;
  release_date?: string;
}

interface DeezerSearchResponse {
  data: DeezerTrack[];
}

// ─── Constants ──────────────────────────────────────────────────────────────

const DEEZER_SEARCH_URL = 'https://api.deezer.com/search';
const REQUEST_TIMEOUT_MS = 10_000;

// ─── Helpers ────────────────────────────────────────────────────────────────

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleMatches(expected: string, actual: string): boolean {
  const left = normalize(expected);
  const right = normalize(actual);
  if (!left || !right) return false;
  return right.includes(left) || left.includes(right);
}

function artistMatches(expected: string | undefined, actual: string): boolean {
  if (!expected) return true;
  const left = normalize(expected);
  const right = normalize(actual);
  if (!left || !right) return false;
  return right.includes(left) || left.includes(right);
}

function parseYear(dateLike: string | undefined): number | null {
  if (!dateLike) return null;
  const match = dateLike.match(/^(\d{4})/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  return Number.isNaN(year) ? null : year;
}

function pickArtwork(track: DeezerTrack): string | undefined {
  return track.album?.cover_xl ?? track.album?.cover_big ?? track.album?.cover_medium;
}

// ─── Main API ───────────────────────────────────────────────────────────────

export async function searchDeezerMetadata(
  terms: DeezerSearchTerms,
  rateLimiter?: FifoRateLimiter,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<DeezerMetadataResult | null> {
  if (!terms.title?.trim()) return null;

  if (rateLimiter) {
    await rateLimiter.waitForSlot();
  }

  const query = terms.artist ? `${terms.artist} ${terms.title}` : terms.title;

  try {
    const response = await axios.get<DeezerSearchResponse>(DEEZER_SEARCH_URL, {
      params: { q: query },
      timeout: timeoutMs,
    });

    const candidates = response.data?.data ?? [];
    if (candidates.length === 0) return null;

    const best =
      candidates.find(
        (track) =>
          titleMatches(terms.title, track.title) && artistMatches(terms.artist, track.artist.name),
      ) ??
      candidates.find((track) => artistMatches(terms.artist, track.artist.name)) ??
      candidates[0];

    const year = parseYear(best.release_date ?? best.album?.release_date);
    const artworkUrl = pickArtwork(best);

    const metadata: MusicBrainzMetadata = {
      recordingId: `deezer-${best.id}`,
      releaseId: null,
      title: best.title,
      artist: best.artist.name,
      albumArtist: best.artist.name,
      featuredArtists: [],
      album: best.album?.title ?? null,
      year,
      genres: [],
    };

    return { metadata, artworkUrl };
  } catch {
    return null;
  }
}
