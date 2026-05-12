/**
 * YouTube Music Fallback Metadata Fetcher
 *
 * Best-effort fallback used when MusicBrainz/Spotify/Deezer/iTunes fail.
 * Uses YouTube Music search page to discover a video ID, then resolves title
 * and artist via YouTube oEmbed.
 */

import axios from 'axios';
import { MusicBrainzMetadata } from '../../shared/types';
import { FifoRateLimiter } from './albumArtFetcher';

export interface YouTubeMusicSearchTerms {
  title: string;
  artist?: string;
}

export interface YouTubeMusicResult {
  metadata: MusicBrainzMetadata;
  artworkUrl?: string;
}

interface YouTubeOEmbedResponse {
  title: string;
  author_name: string;
}

const YOUTUBE_MUSIC_SEARCH_URL = 'https://music.youtube.com/search';
const YOUTUBE_SEARCH_URL = 'https://www.youtube.com/results';
const YOUTUBE_OEMBED_URL = 'https://www.youtube.com/oembed';
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_TITLE_CONFIDENCE = 0.4;
const MIN_OVERALL_CONFIDENCE_WITH_ARTIST = 0.4;
const MIN_OVERALL_CONFIDENCE_NO_ARTIST = 0.4;

function findFirstVideoId(html: string): string | null {
  const patterns = [
    /"videoId":"([a-zA-Z0-9_-]{11})"/,
    /\/watch\?v=([a-zA-Z0-9_-]{11})/,
    /"url":"\/watch\?v=([a-zA-Z0-9_-]{11})/,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s*-\s*topic\b/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value: string): string[] {
  return normalize(value)
    .split(' ')
    .filter((token) => token.length > 1);
}

function jaccardSimilarity(left: string, right: string): number {
  const leftSet = new Set(tokenize(left));
  const rightSet = new Set(tokenize(right));
  if (leftSet.size === 0 || rightSet.size === 0) return 0;

  let intersection = 0;
  for (const token of leftSet) {
    if (rightSet.has(token)) intersection++;
  }
  const union = leftSet.size + rightSet.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function fuzzySimilarity(left: string, right: string): number {
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);

  if (!normalizedLeft || !normalizedRight) return 0;
  if (normalizedLeft === normalizedRight) return 1;
  if (normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft)) {
    return 0.85;
  }
  return jaccardSimilarity(normalizedLeft, normalizedRight);
}

function parsePotentialArtistFromTitle(title: string): string | null {
  const parts = title
    .split('-')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  return parts[0];
}

export async function searchYouTubeMusicMetadata(
  terms: YouTubeMusicSearchTerms,
  rateLimiter?: FifoRateLimiter,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<YouTubeMusicResult | null> {
  if (!terms.title?.trim()) {
    return null;
  }

  if (rateLimiter) {
    await rateLimiter.waitForSlot();
  }

  const query = terms.artist ? `${terms.artist} ${terms.title}` : terms.title;

  try {
    const musicSearchPage = await axios.get<string>(YOUTUBE_MUSIC_SEARCH_URL, {
      params: { q: query },
      timeout: timeoutMs,
      responseType: 'text',
    });

    let videoId = findFirstVideoId(musicSearchPage.data);
    if (!videoId) {
      const youtubeSearchPage = await axios.get<string>(YOUTUBE_SEARCH_URL, {
        params: { search_query: query },
        timeout: timeoutMs,
        responseType: 'text',
      });
      videoId = findFirstVideoId(youtubeSearchPage.data);
    }

    if (!videoId) {
      return null;
    }

    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const oembedResponse = await axios.get<YouTubeOEmbedResponse>(YOUTUBE_OEMBED_URL, {
      params: { url: videoUrl, format: 'json' },
      timeout: timeoutMs,
    });

    const resolvedTitle = oembedResponse.data.title;
    const resolvedArtist = oembedResponse.data.author_name;
    const titleConfidence = fuzzySimilarity(terms.title, resolvedTitle);

    const artistConfidence = terms.artist
      ? Math.max(
          fuzzySimilarity(terms.artist, resolvedArtist),
          fuzzySimilarity(terms.artist, parsePotentialArtistFromTitle(resolvedTitle) ?? ''),
        )
      : 1;

    const overallConfidence = terms.artist
      ? titleConfidence * 0.7 + artistConfidence * 0.3
      : titleConfidence;

    const minOverallConfidence = terms.artist
      ? MIN_OVERALL_CONFIDENCE_WITH_ARTIST
      : MIN_OVERALL_CONFIDENCE_NO_ARTIST;

    if (titleConfidence < MIN_TITLE_CONFIDENCE || overallConfidence < minOverallConfidence) {
      return null;
    }

    const metadata: MusicBrainzMetadata = {
      recordingId: `youtube-${videoId}`,
      releaseId: null,
      title: resolvedTitle,
      artist: resolvedArtist,
      albumArtist: resolvedArtist,
      featuredArtists: [],
      album: null,
      year: null,
      genres: [],
    };

    return {
      metadata,
      artworkUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    };
  } catch {
    return null;
  }
}
