import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as mm from 'music-metadata';
import {
  assessExistingEmbeddedArtwork,
  evaluateArtworkCandidate,
  verifyEmbeddedArtwork,
} from '../../../src/main/services/artworkValidator';

vi.mock('music-metadata', () => ({
  parseFile: vi.fn(),
}));

const mockedParseFile = vi.mocked(mm.parseFile);

function createPng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33, 0);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8;
  buffer[25] = 2;
  return buffer;
}

describe('artworkValidator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('evaluateArtworkCandidate', () => {
    it('accepts strong high-resolution square artwork from trusted sources', () => {
      const assessment = evaluateArtworkCandidate(
        {
          source: 'caa-direct',
          artwork: {
            data: Buffer.concat([createPng(1200, 1200), Buffer.alloc(200_000)]),
            mimeType: 'image/png',
          },
        },
        {
          artist: 'Artist Name',
          title: 'Song Title',
          album: 'Album Name',
          metadataSource: 'musicbrainz',
        },
      );

      expect(assessment.accepted).toBe(true);
      expect(assessment.score).toBeGreaterThanOrEqual(70);
      expect(assessment.width).toBe(1200);
      expect(assessment.height).toBe(1200);
    });

    it('rejects tiny artwork', () => {
      const assessment = evaluateArtworkCandidate(
        {
          source: 'provider-url',
          artwork: {
            data: createPng(64, 64),
            mimeType: 'image/png',
          },
        },
        {
          artist: 'Artist Name',
          title: 'Song Title',
          album: 'Album Name',
          metadataSource: 'spotify',
        },
      );

      expect(assessment.accepted).toBe(false);
      expect(assessment.issues.join(' ')).toContain('resolution too small');
    });
  });

  describe('verifyEmbeddedArtwork', () => {
    it('passes when embedded artwork exists and is large enough', async () => {
      mockedParseFile.mockResolvedValueOnce({
        common: {
          picture: [
            {
              data: createPng(600, 600),
              format: 'image/png',
            },
          ],
        },
      } as unknown as mm.IAudioMetadata);

      const result = await verifyEmbeddedArtwork('/music/test.mp3');

      expect(result.passed).toBe(true);
      expect(result.width).toBe(600);
      expect(result.height).toBe(600);
    });

    it('fails when no embedded artwork is present', async () => {
      mockedParseFile.mockResolvedValueOnce({
        common: {
          picture: [],
        },
      } as unknown as mm.IAudioMetadata);

      const result = await verifyEmbeddedArtwork('/music/test.mp3');

      expect(result.passed).toBe(false);
      expect(result.mismatches[0]).toContain('missing');
    });

    it('fails when embedded artwork is too small', async () => {
      mockedParseFile.mockResolvedValueOnce({
        common: {
          picture: [
            {
              data: createPng(80, 80),
              format: 'image/png',
            },
          ],
        },
      } as unknown as mm.IAudioMetadata);

      const result = await verifyEmbeddedArtwork('/music/test.mp3');

      expect(result.passed).toBe(false);
      expect(result.mismatches[0]).toContain('too small');
    });
  });

  describe('assessExistingEmbeddedArtwork', () => {
    it('accepts strong existing artwork when embedded metadata matches the resolved track', async () => {
      mockedParseFile.mockResolvedValueOnce({
        common: {
          title: 'Song Title',
          artist: 'Artist Name feat. Guest',
          album: 'Album Name',
          albumartist: 'Artist Name',
          picture: [
            {
              data: Buffer.concat([createPng(1200, 1200), Buffer.alloc(200_000)]),
              format: 'image/png',
            },
          ],
        },
      } as unknown as mm.IAudioMetadata);

      const result = await assessExistingEmbeddedArtwork('/music/test.mp3', {
        artist: 'Artist Name',
        artistDisplay: 'Artist Name feat. Guest',
        title: 'Song Title',
        album: 'Album Name',
      });

      expect(result).not.toBeNull();
      expect(result!.accepted).toBe(true);
      expect(result!.score).toBeGreaterThanOrEqual(80);
    });

    it('rejects existing artwork when it is attached to mismatched artist metadata', async () => {
      mockedParseFile.mockResolvedValueOnce({
        common: {
          title: 'Song Title',
          artist: 'Wrong Artist',
          album: 'Album Name',
          picture: [
            {
              data: Buffer.concat([createPng(1200, 1200), Buffer.alloc(200_000)]),
              format: 'image/png',
            },
          ],
        },
      } as unknown as mm.IAudioMetadata);

      const result = await assessExistingEmbeddedArtwork('/music/test.mp3', {
        artist: 'Artist Name',
        artistDisplay: 'Artist Name',
        title: 'Song Title',
        album: 'Album Name',
      });

      expect(result).not.toBeNull();
      expect(result!.accepted).toBe(false);
      expect(result!.issues.join(' ')).toContain('mismatched artist metadata');
    });
  });
});
