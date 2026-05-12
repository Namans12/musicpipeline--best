import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioFileMetadata, MusicBrainzMetadata } from '../../../src/shared/types';
import {
  evaluateMetadataCandidate,
  selectBestMetadataCandidate,
  verifyWrittenFile,
  type MetadataCandidate,
} from '../../../src/main/services/metadataValidator';
import { readAudioFile } from '../../../src/main/services/audioReader';

vi.mock('../../../src/main/services/audioReader', () => ({
  readAudioFile: vi.fn(),
}));

const mockedReadAudioFile = vi.mocked(readAudioFile);

function createActualMetadata(overrides: Partial<AudioFileMetadata> = {}): AudioFileMetadata {
  return {
    filePath: '/music/test.mp3',
    format: 'mp3',
    fileSize: 123456,
    duration: 240,
    title: 'Song Title',
    artist: 'Artist Name',
    album: 'Album Name',
    year: 2024,
    genre: ['Pop'],
    trackNumber: 1,
    discNumber: 1,
    albumArtist: 'Artist Name',
    lyrics: 'Line one\nLine two',
    ...overrides,
  };
}

function createCandidate(
  source: MetadataCandidate['source'],
  overrides: Partial<MusicBrainzMetadata> = {},
): MetadataCandidate {
  return {
    source,
    metadata: {
      recordingId: `${source}-1`,
      releaseId: null,
      title: 'Song Title',
      artist: 'Artist Name',
      featuredArtists: [],
      album: 'Album Name',
      year: 2024,
      genres: ['Pop'],
      ...overrides,
    },
  };
}

describe('metadataValidator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('evaluateMetadataCandidate', () => {
    it('rejects fingerprint-backed MusicBrainz candidates when reliable title evidence conflicts', () => {
      const assessment = evaluateMetadataCandidate(
        {
          ...createCandidate('musicbrainz', {
            title: 'Correct Song',
            artist: 'Correct Artist',
          }),
          fingerprintScore: 0.97,
        },
        {
          filePath: '/music/badly-tagged.mp3',
          searchTitle: 'Wrong Title',
          searchArtist: 'Wrong Artist',
          originalTitle: 'Wrong Title',
          originalArtist: 'Wrong Artist',
        },
      );

      expect(assessment.accepted).toBe(false);
      expect(assessment.issues.join(' ')).toContain('title does not match');
    });

    it('rejects cross-language fingerprint matches when the filename title is clear', () => {
      const assessment = evaluateMetadataCandidate(
        {
          ...createCandidate('musicbrainz', {
            title: 'Akadanu Naanga',
            artist: 'Swarnalatha',
            album: 'Indian',
          }),
          fingerprintScore: 0.97,
        },
        {
          filePath: '/music/A.R. Rehman/Latka.mp3',
          searchTitle: 'Latka',
          searchArtist: null,
          originalTitle: 'Latka',
          originalArtist: 'Latka',
        },
      );

      expect(assessment.accepted).toBe(false);
      expect(assessment.issues.join(' ')).toContain('title does not match');
    });

    it('rejects generic title matches from a different album folder', () => {
      const assessment = evaluateMetadataCandidate(
        createCandidate('itunes', {
          title: 'Love Theme',
          artist: 'London Philharmonic Orchestra & Wendy Carlos',
          album: 'Tron (Original Motion Picture Soundtrack)',
        }),
        {
          filePath: '/music/A Strange Love Story/5. Love Theme.mp3',
          searchTitle: 'Love Theme',
          searchArtist: null,
          originalTitle: null,
          originalArtist: null,
        },
      );

      expect(assessment.accepted).toBe(false);
      expect(assessment.issues.join(' ')).toContain('different album');
    });

    it('rejects weak fallback candidates that do not match available evidence', () => {
      const assessment = evaluateMetadataCandidate(
        createCandidate('itunes', {
          title: 'Completely Different Song',
          artist: 'Another Artist',
        }),
        {
          filePath: '/music/test.mp3',
          searchTitle: 'Song Title',
          searchArtist: 'Artist Name',
          originalTitle: 'Song Title',
          originalArtist: 'Artist Name',
        },
      );

      expect(assessment.accepted).toBe(false);
      expect(assessment.issues.join(' ')).toContain('title');
    });

    it('accepts title-only matches when artist evidence is unavailable', () => {
      const assessment = evaluateMetadataCandidate(
        createCandidate('itunes', {
          title: 'Everybody Wants to Rule the World',
          artist: 'Tears for Fears',
        }),
        {
          filePath: '/music/Everybody Wants to Rule the World.mp3',
          searchTitle: 'Everybody Wants to Rule the World',
          searchArtist: null,
          originalTitle: null,
          originalArtist: null,
        },
      );

      expect(assessment.accepted).toBe(true);
      expect(assessment.score).toBeGreaterThanOrEqual(46);
    });
  });

  describe('selectBestMetadataCandidate', () => {
    it('chooses the highest-scoring accepted candidate', () => {
      const selection = selectBestMetadataCandidate(
        [
          createCandidate('youtube-music', {
            title: 'Song Title (Live)',
            artist: 'Artist Name',
          }),
          createCandidate('deezer'),
        ],
        {
          filePath: '/music/Artist Name - Song Title.mp3',
          searchTitle: 'Song Title',
          searchArtist: 'Artist Name',
          originalTitle: null,
          originalArtist: null,
        },
      );

      expect(selection.bestAccepted).not.toBeNull();
      expect(selection.bestAccepted?.candidate.source).toBe('deezer');
      expect(selection.bestOverall?.score).toBeGreaterThan(0);
    });
  });

  describe('verifyWrittenFile', () => {
    it('passes when the written metadata matches the intended values', async () => {
      mockedReadAudioFile.mockResolvedValueOnce(
        createActualMetadata({
          title: 'Song Title',
          artist: 'Artist Name',
          album: 'Album Name',
          year: 2024,
          lyrics: 'Line one\nLine two',
        }),
      );

      const result = await verifyWrittenFile('/music/test.mp3', {
        title: 'Song Title',
        artist: 'Artist Name',
        album: 'Album Name',
        year: 2024,
        albumArtist: 'Artist Name',
        lyrics: 'Line one\nLine two',
      });

      expect(result.passed).toBe(true);
      expect(result.mismatches).toEqual([]);
    });

    it('fails when the written metadata differs from the expected values', async () => {
      mockedReadAudioFile.mockResolvedValueOnce(
        createActualMetadata({
          title: 'Wrong Title',
          artist: 'Artist Name',
        }),
      );

      const result = await verifyWrittenFile('/music/test.mp3', {
        title: 'Song Title',
        artist: 'Artist Name',
      });

      expect(result.passed).toBe(false);
      expect(result.mismatches[0]).toContain('title mismatch');
    });

    it('returns a verification failure when the file cannot be re-read', async () => {
      mockedReadAudioFile.mockRejectedValueOnce(new Error('parse failed'));

      const result = await verifyWrittenFile('/music/test.mp3', {
        title: 'Song Title',
      });

      expect(result.passed).toBe(false);
      expect(result.mismatches[0]).toContain('failed to re-read written file');
    });
  });
});
