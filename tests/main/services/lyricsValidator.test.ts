import { describe, expect, it } from 'vitest';
import {
  compareLyricsConsensus,
  evaluateLyricsCandidate,
  scoreLyricsMetadataMatch,
  selectBestLyricsCandidate,
  validateLyricsMatch,
  type LyricsCandidate,
} from '../../../src/main/services/lyricsValidator';

function makeCandidate(overrides: Partial<LyricsCandidate> = {}): LyricsCandidate {
  return {
    source: 'lrclib',
    lyrics:
      'Is this the real life?\nIs this just fantasy?\nCaught in a landslide\nNo escape from reality',
    validated: true,
    matchScore: 0.98,
    responseArtist: 'Queen',
    responseTitle: 'Bohemian Rhapsody',
    lookupStrategy: 'exact',
    ...overrides,
  };
}

describe('scoreLyricsMetadataMatch', () => {
  it('returns a strong score for exact matches', () => {
    expect(
      scoreLyricsMetadataMatch('Queen', 'Bohemian Rhapsody', 'Queen', 'Bohemian Rhapsody'),
    ).toBeGreaterThan(0.95);
  });

  it('returns a weak score for mismatches', () => {
    expect(
      scoreLyricsMetadataMatch('Queen', 'Bohemian Rhapsody', 'Different Artist', 'Different Song'),
    ).toBeLessThan(0.3);
  });
});

describe('validateLyricsMatch', () => {
  it('accepts a close metadata match', () => {
    expect(validateLyricsMatch('Queen', 'Bohemian Rhapsody', 'Queen', 'Bohemian Rhapsody')).toBe(
      true,
    );
  });

  it('rejects an unrelated metadata match', () => {
    expect(validateLyricsMatch('Queen', 'Bohemian Rhapsody', 'Beatles', 'Yesterday')).toBe(false);
  });
});

describe('compareLyricsConsensus', () => {
  it('returns a high score for matching lyrics', () => {
    const left = 'Hello from the other side\nI must have called a thousand times';
    const right = 'Hello from the other side\nI must have called a thousand times';
    expect(compareLyricsConsensus(left, right)).toBeGreaterThan(0.95);
  });

  it('returns a low score for different lyrics', () => {
    const left = 'Hello from the other side\nI must have called a thousand times';
    const right = 'Yesterday all my troubles seemed so far away';
    expect(compareLyricsConsensus(left, right)).toBeLessThan(0.35);
  });
});

describe('evaluateLyricsCandidate', () => {
  it('accepts a trusted exact LRCLIB match without peers', () => {
    const assessment = evaluateLyricsCandidate(makeCandidate(), []);
    expect(assessment.accepted).toBe(true);
    expect(assessment.score).toBeGreaterThanOrEqual(74);
  });

  it('rejects a single fallback candidate without consensus', () => {
    const assessment = evaluateLyricsCandidate(
      makeCandidate({
        source: 'chartlyrics',
        lookupStrategy: 'fallback',
        matchScore: 0.96,
      }),
      [],
    );

    expect(assessment.accepted).toBe(false);
    expect(assessment.issues).toContain('no cross-source lyrics consensus available');
  });
});

describe('selectBestLyricsCandidate', () => {
  it('selects an accepted candidate when sources agree', () => {
    const lrclib = makeCandidate({
      lookupStrategy: 'search',
      matchScore: 0.91,
    });
    const genius = makeCandidate({
      source: 'genius',
      lookupStrategy: 'fallback',
      matchScore: 0.9,
    });

    const selection = selectBestLyricsCandidate([lrclib, genius]);

    expect(selection.bestAccepted).not.toBeNull();
    expect(selection.bestAccepted!.accepted).toBe(true);
    expect(selection.bestAccepted!.matchedSources.length).toBeGreaterThan(0);
  });

  it('rejects candidates when sources disagree', () => {
    const lrclib = makeCandidate({
      lookupStrategy: 'search',
      matchScore: 0.91,
      lyrics: 'Hello from the other side\nI must have called a thousand times',
    });
    const genius = makeCandidate({
      source: 'genius',
      lookupStrategy: 'fallback',
      matchScore: 0.9,
      lyrics: 'Yesterday all my troubles seemed so far away',
    });

    const selection = selectBestLyricsCandidate([lrclib, genius]);

    expect(selection.bestAccepted).toBeNull();
    expect(selection.bestOverall).not.toBeNull();
    expect(selection.bestOverall!.issues).toContain(
      'lyrics do not match other available sources closely enough',
    );
  });
});
