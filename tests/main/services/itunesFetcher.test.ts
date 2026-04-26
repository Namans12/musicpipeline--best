import { describe, expect, it } from 'vitest';
import {
  buildFallbackSearchCandidates,
  extractSearchTerms,
  parseSearchTermsFromFilename,
  sanitizeTitleForSearch,
  titleFromFilename,
} from '../../../src/main/services/itunesFetcher';

describe('itunesFetcher filename term extraction', () => {
  it('parses artist-title format from filename', () => {
    const terms = parseSearchTermsFromFilename('/music/Dhurandhar The Revenge - Aari Aari.mp3');
    expect(terms.artist).toBe('Dhurandhar The Revenge');
    expect(terms.title).toBe('Aari Aari');
  });

  it('parses title-artist format from filename when the suffix looks artist-like', () => {
    const terms = parseSearchTermsFromFilename('/music/Ami Je Tomar 3.0 - Amaal Mallik feat. Shreya Ghoshal.mp3');
    expect(terms.artist).toBe('Amaal Mallik feat. Shreya Ghoshal');
    expect(terms.title).toBe('Ami Je Tomar 3.0');
  });

  it('sanitizes noisy live/cover suffixes in title', () => {
    const sanitized = sanitizeTitleForSearch(
      'Everybody Wants To Rule The World (Tears For Fears cover) in the Live Lounge',
    );
    expect(sanitized).toBe('Everybody Wants To Rule The World');
  });

  it('titleFromFilename strips domain prefix and returns normalized title', () => {
    const title = titleFromFilename('/music/spotifydown.com - Feel My Love.mp3');
    expect(title).toBe('Feel My Love');
  });

  it('extractSearchTerms prefers embedded tags when present but sanitizes title', () => {
    const terms = extractSearchTerms(
      {
        filePath: '/music/test.mp3',
        format: 'mp3',
        fileSize: 100,
        duration: 120,
        title: 'Everybody Wants To Rule The World (Live)',
        artist: 'Harry Styles',
        album: null,
        year: null,
        genre: null,
        trackNumber: null,
        discNumber: null,
        albumArtist: null,
        lyrics: null,
      },
      '/music/Harry Styles - Everybody Wants To Rule The World (Tears For Fears cover) in the Live Lounge.mp3',
    );

    expect(terms.artist).toBe('Harry Styles');
    expect(terms.title).toBe('Everybody Wants To Rule The World');
  });

  it('extractSearchTerms falls back to artist-title parsed from filename when tags are junk', () => {
    const terms = extractSearchTerms(
      {
        filePath: '/music/test.mp3',
        format: 'mp3',
        fileSize: 100,
        duration: 120,
        title: 'spotifydown.com',
        artist: 'spotifydown.com',
        album: null,
        year: null,
        genre: null,
        trackNumber: null,
        discNumber: null,
        albumArtist: null,
        lyrics: null,
      },
      '/music/Dhurandhar The Revenge - Aari Aari.mp3',
    );

    expect(terms.artist).toBe('Dhurandhar The Revenge');
    expect(terms.title).toBe('Aari Aari');
  });

  it('buildFallbackSearchCandidates includes strict and title-only retries', () => {
    const candidates = buildFallbackSearchCandidates({
      title: 'Everybody Wants To Rule The World (Tears For Fears cover) in the Live Lounge',
      artist: 'Harry Styles',
    });

    expect(candidates.length).toBeGreaterThan(1);
    expect(candidates[0]).toEqual({
      title: 'Everybody Wants To Rule The World',
      artist: 'Harry Styles',
    });
    expect(candidates).toContainEqual({ title: 'Everybody Wants To Rule The World', artist: undefined });
  });
});
