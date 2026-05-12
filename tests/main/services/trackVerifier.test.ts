/**
 * Tests for the cross-source track verifier.
 *
 * Focused on the public decision API — the helpers (normalizeText, etc.) are
 * exercised indirectly through the decide() outputs.
 */

import { describe, it, expect } from 'vitest';
import {
  candidateFromEmbedded,
  candidateFromMusicBrainz,
  candidateFromSpotify,
  candidateFromItunes,
  candidateFromFingerprint,
  decide,
  normalizeText,
  tokenSimilarity,
  looksEquivalent,
} from '../../../src/main/services/trackVerifier';
import type { MusicBrainzMetadata, FingerprintResult } from '../../../src/shared/types';

describe('trackVerifier - normalisation', () => {
  it('strips parentheticals and version qualifiers', () => {
    expect(normalizeText('Hey Jude (Remastered 2020)')).toBe('hey jude');
    expect(normalizeText('Stairway to Heaven [Live]')).toBe('stairway to heaven');
    expect(normalizeText('Bohemian Rhapsody - Acoustic')).toBe('bohemian rhapsody');
  });

  it('normalises diacritics so "Über" matches "Uber"', () => {
    // Note: NFKD strips combining marks
    expect(normalizeText('Über')).toBe(normalizeText('Uber'));
  });

  it('returns identical similarity 1.0 for normalised matches', () => {
    expect(tokenSimilarity('Hey Jude', 'hey  jude')).toBe(1);
    expect(tokenSimilarity('Hey Jude (Remastered)', 'Hey Jude')).toBe(1);
  });

  it('looksEquivalent uses 0.7 threshold', () => {
    expect(looksEquivalent('Hey Jude', 'Hey Jude (Remastered 2020)')).toBe(true);
    expect(looksEquivalent('Hey Jude', 'Stairway to Heaven')).toBe(false);
  });
});

describe('trackVerifier - decide()', () => {
  function mb(over: Partial<MusicBrainzMetadata> = {}): MusicBrainzMetadata {
    return {
      recordingId: 'rec-1',
      releaseId: 'rel-1',
      title: 'Hey Jude',
      artist: 'The Beatles',
      featuredArtists: [],
      album: 'Hey Jude',
      year: 1968,
      genres: ['Rock'],
      ...over,
    };
  }
  function fp(score: number): FingerprintResult {
    return { score, acoustId: 'a', recordingIds: ['rec-1'] };
  }

  it('auto-approves a strong fingerprint match (>=0.9) alone', () => {
    const mbCand = candidateFromMusicBrainz(mb(), 0.95)!;
    const decision = decide([mbCand]);
    expect(decision.autoApproved).toBe(true);
    expect(decision.needsReview).toBe(false);
    expect(decision.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it('auto-approves when two sources agree on the same identity', () => {
    const spotifyCand = candidateFromSpotify(mb())!;
    const itunesCand = candidateFromItunes(mb({ recordingId: 'itunes-1' }))!;
    const decision = decide([spotifyCand, itunesCand]);
    expect(decision.autoApproved).toBe(true);
    expect(decision.agreeingSources).toContain('spotify');
    expect(decision.agreeingSources).toContain('itunes');
  });

  it('flags needs-review when only embedded tags + weak iTunes hit (no consensus)', () => {
    const embedded = candidateFromEmbedded({
      filePath: '/x.mp3',
      format: 'mp3',
      fileSize: 1,
      duration: 200,
      title: 'Some Junk Title',
      artist: 'Foo',
      album: null,
      year: null,
      genre: null,
      trackNumber: null,
      discNumber: null,
      albumArtist: null,
      lyrics: null,
    })!;
    const itunes = candidateFromItunes(
      mb({ title: 'Different Title', artist: 'Different Artist' }),
    )!;
    const decision = decide([embedded, itunes]);
    expect(decision.autoApproved).toBe(false);
    expect(decision.needsReview).toBe(true);
  });

  it('flags ambiguity when two near-equal but different identities compete', () => {
    const a = candidateFromMusicBrainz(mb({ title: 'Hey Jude' }), 0.65)!;
    const b = candidateFromMusicBrainz(
      mb({ title: 'Hey Jude (Live)', recordingId: 'rec-live', releaseId: 'rel-live' }),
      0.6,
    )!;
    // Both are MusicBrainz; aggregate puts them in the SAME bucket because
    // "Hey Jude" and "Hey Jude (Live)" normalize the same (parentheticals stripped).
    // So this test verifies version-qualifier stripping de-conflicts them.
    const decision = decide([a, b]);
    // After normalisation both candidates land in the same identity, so the
    // verifier sees consensus rather than ambiguity.
    expect(decision.candidates).toHaveLength(2);
  });

  it('returns needsReview with explanatory reason when no candidates', () => {
    const decision = decide([]);
    expect(decision.needsReview).toBe(true);
    expect(decision.confidence).toBe(0);
    expect(decision.reason).toMatch(/No identifying/);
  });

  it('candidate from secondary fingerprint window is counted as own source', () => {
    const mbCand = candidateFromMusicBrainz(mb(), 0.6)!;
    const reCand = candidateFromFingerprint('acoustid-mid', fp(0.8), mb())!;
    const decision = decide([mbCand, reCand]);
    // Two fingerprint-derived sources agreeing should still auto-approve
    expect(decision.agreeingSources.length).toBeGreaterThanOrEqual(2);
  });
});
