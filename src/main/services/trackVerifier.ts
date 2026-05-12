/**
 * Track Verification Service
 *
 * Cross-verifies a song's identity at multiple "intervals" (independent fingerprint
 * windows + multiple metadata sources) before the pipeline writes anything to the
 * file. Goal: never overwrite tags with a different version of the same song.
 *
 * Strategy (hybrid strict + multi-interval):
 *   1. Strict consensus pass — gather candidates from every source we already
 *      had to query (AcoustID, MusicBrainz, Spotify, iTunes, embedded tags) and
 *      check whether ≥2 independent sources agree on the same title+artist.
 *   2. Re-verification pass (only when strict fails) — fingerprint the file
 *      again with a shorter length window so the AcoustID match is computed
 *      over a different signal slice. Add the new AcoustID/MB lookups as
 *      additional candidates and re-check consensus.
 *   3. Anything still without consensus is reported as `needs_review` so the
 *      user can approve/reject manually. The tag writer is skipped in that
 *      case to preserve the original file.
 *
 * No external calls are made directly from this module — callers pass in the
 * results they already have plus a re-fingerprint closure, which keeps rate-
 * limiter wiring + caching in the BatchProcessor.
 */

import type {
  AudioFileMetadata,
  FingerprintResult,
  MusicBrainzMetadata,
  VerificationCandidate,
  VerificationDecision,
  VerificationSource,
} from '../../shared/types';

// ─── Public helpers ──────────────────────────────────────────────────────────

/** Normalises a title/artist for fuzzy comparison. */
export function normalizeText(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .normalize('NFKD')
    // strip diacritics
    .replace(/[̀-ͯ]/g, '')
    // strip parentheticals like "(remastered 2020)", "(deluxe edition)"
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    // strip common version qualifiers that distinguish different cuts
    .replace(
      /\b(remaster(ed)?|live|acoustic|demo|radio edit|extended|remix|version|edit|mono|stereo|deluxe|bonus|instrumental)\b/g,
      ' ',
    )
    // collapse whitespace + drop most punctuation
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Jaccard-ish similarity on token sets. Returns 1.0 for identical normalised
 * tokens, 0.0 for disjoint, fractional in between.
 */
export function tokenSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = new Set(na.split(' ').filter(Boolean));
  const tb = new Set(nb.split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return inter / union;
}

/** True when two strings look like the same song/artist after normalisation. */
export function looksEquivalent(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return tokenSimilarity(a, b) >= 0.7;
}

// ─── Candidate construction ──────────────────────────────────────────────────

/** Builds a candidate from already-read embedded tags (no API call). */
export function candidateFromEmbedded(
  meta: AudioFileMetadata | null,
): VerificationCandidate | null {
  if (!meta) return null;
  if (!meta.title && !meta.artist) return null;
  // Filter junk titles (download-site domains)
  const titleLooksJunk =
    !!meta.title && /[\w.-]+\.(com|net|org|io|co|fm|me|to)\b/i.test(meta.title);
  return {
    source: 'embedded',
    rawScore: titleLooksJunk ? 0.1 : 0.5,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    externalId: null,
  };
}

/** Builds a candidate from a MusicBrainz lookup result. */
export function candidateFromMusicBrainz(
  metadata: MusicBrainzMetadata | null,
  fingerprintScore: number,
): VerificationCandidate | null {
  if (!metadata) return null;
  return {
    source: 'musicbrainz',
    rawScore: Math.max(0, Math.min(1, fingerprintScore)),
    title: metadata.title,
    artist: metadata.artist,
    album: metadata.album,
    externalId: metadata.recordingId,
  };
}

/** Builds a candidate from a Spotify track (mapped MB shape). */
export function candidateFromSpotify(
  metadata: MusicBrainzMetadata | null,
): VerificationCandidate | null {
  if (!metadata) return null;
  return {
    source: 'spotify',
    rawScore: 0.7,
    title: metadata.title,
    artist: metadata.artist,
    album: metadata.album,
    externalId: metadata.recordingId,
  };
}

/** Builds a candidate from an iTunes track (mapped MB shape). */
export function candidateFromItunes(
  metadata: MusicBrainzMetadata | null,
): VerificationCandidate | null {
  if (!metadata) return null;
  return {
    source: 'itunes',
    rawScore: 0.6,
    title: metadata.title,
    artist: metadata.artist,
    album: metadata.album,
    externalId: metadata.recordingId,
  };
}

/** Builds a candidate from a secondary AcoustID fingerprint window. */
export function candidateFromFingerprint(
  source: VerificationSource,
  fingerprint: FingerprintResult | undefined,
  metadata: MusicBrainzMetadata | null,
): VerificationCandidate | null {
  if (!fingerprint) return null;
  return {
    source,
    rawScore: Math.max(0, Math.min(1, fingerprint.score)),
    title: metadata?.title ?? null,
    artist: metadata?.artist ?? null,
    album: metadata?.album ?? null,
    externalId: metadata?.recordingId ?? fingerprint.recordingIds[0] ?? null,
  };
}

// ─── Verification core ───────────────────────────────────────────────────────

export interface VerificationOptions {
  /**
   * Minimum confidence (0-1) below which we mark `needs_review`.
   * 0.7 means "at least one strong source + decent secondary agreement".
   */
  autoApproveThreshold?: number;
  /** Optional: identifier weights for tie-breaking. */
}

interface AggregatedIdentity {
  title: string;
  artist: string;
  album: string | null;
  agreeing: VerificationSource[];
  score: number;
}

/**
 * Aggregates candidates into ranked identities. Two candidates are merged into
 * the same identity when both their normalised title and artist match.
 */
function aggregate(candidates: VerificationCandidate[]): AggregatedIdentity[] {
  const buckets: AggregatedIdentity[] = [];
  for (const c of candidates) {
    if (!c.title || !c.artist) continue;
    const slot = buckets.find(
      (b) => looksEquivalent(b.title, c.title) && looksEquivalent(b.artist, c.artist),
    );
    if (slot) {
      slot.agreeing.push(c.source);
      slot.score += c.rawScore + 0.25; // secondary-source bonus
      if (!slot.album && c.album) slot.album = c.album;
    } else {
      buckets.push({
        title: c.title,
        artist: c.artist,
        album: c.album,
        agreeing: [c.source],
        score: c.rawScore,
      });
    }
  }
  return buckets.sort((a, b) => b.score - a.score || b.agreeing.length - a.agreeing.length);
}

/**
 * Decides whether the candidates we've gathered constitute consensus.
 *
 * Returns a {@link VerificationDecision} with `autoApproved=true` when there is
 * either (a) ≥2 independent sources agreeing on title+artist, or (b) a single
 * fingerprint-level source with score ≥0.9. Lower scores are marked
 * `needsReview` so the UI can surface them.
 */
export function decide(
  candidates: VerificationCandidate[],
  options: VerificationOptions = {},
): VerificationDecision {
  const threshold = options.autoApproveThreshold ?? 0.7;
  // Deduplicate exact (source, externalId) pairs so we don't double-count the
  // same fingerprint window contributing twice.
  const seen = new Set<string>();
  const dedup: VerificationCandidate[] = [];
  for (const c of candidates) {
    const k = `${c.source}|${c.externalId ?? `${c.title}|${c.artist}`}`;
    if (seen.has(k)) continue;
    seen.add(k);
    dedup.push(c);
  }

  const identities = aggregate(dedup);
  if (identities.length === 0) {
    return {
      confidence: 0,
      autoApproved: false,
      needsReview: true,
      reason: 'No identifying metadata returned from any source.',
      candidates: dedup,
      agreeingSources: [],
    };
  }

  const winner = identities[0];
  const uniqueAgreeingSources = new Set(winner.agreeing);
  // Strict consensus: ≥2 *distinct* sources for the top identity.
  const strictConsensus = uniqueAgreeingSources.size >= 2;
  // Bonus when a high-score fingerprint match by itself is in the winner.
  const dominantFingerprint = dedup.some(
    (c) =>
      (c.source === 'acoustid' ||
        c.source === 'acoustid-mid' ||
        c.source === 'acoustid-end' ||
        c.source === 'musicbrainz') &&
      c.rawScore >= 0.9 &&
      looksEquivalent(c.title, winner.title) &&
      looksEquivalent(c.artist, winner.artist),
  );

  // Confidence calculation: scale raw aggregate score by # of agreeing sources.
  // Caps at 1.0.
  const rawConf = Math.min(
    1,
    winner.score / 2.5 + uniqueAgreeingSources.size * 0.1 + (dominantFingerprint ? 0.15 : 0),
  );

  // Detect a competing identity that's almost as confident as the winner —
  // this is the "different version of the same song" risk we want to surface.
  const runnerUp = identities[1];
  const ambiguous =
    runnerUp !== undefined && runnerUp.score > 0 && runnerUp.score / winner.score >= 0.7;

  if (ambiguous && !strictConsensus) {
    return {
      confidence: rawConf * 0.5,
      autoApproved: false,
      needsReview: true,
      reason: `Ambiguous: top match "${winner.title}" by ${winner.artist} vs. "${runnerUp.title}" by ${runnerUp.artist}.`,
      candidates: dedup,
      agreeingSources: [...uniqueAgreeingSources],
    };
  }

  if (dominantFingerprint) {
    // A ≥0.9 AcoustID/MusicBrainz fingerprint match is reliable enough on its
    // own to auto-approve — the threshold mainly exists to gate weaker sources
    // like iTunes/Spotify free-text search where titles can fuzzy-match the
    // wrong recording. Always trust a dominant fingerprint unless ambiguous
    // (which we already handled above).
    return {
      confidence: Math.max(rawConf, 0.9),
      autoApproved: true,
      needsReview: false,
      reason: strictConsensus
        ? `Consensus among ${uniqueAgreeingSources.size} sources (${[...uniqueAgreeingSources].join(', ')}) + strong fingerprint.`
        : 'Strong single-source fingerprint match (≥0.9).',
      candidates: dedup,
      agreeingSources: [...uniqueAgreeingSources],
    };
  }
  if (strictConsensus && rawConf >= threshold) {
    return {
      confidence: rawConf,
      autoApproved: true,
      needsReview: false,
      reason: `Consensus among ${uniqueAgreeingSources.size} sources (${[...uniqueAgreeingSources].join(', ')}).`,
      candidates: dedup,
      agreeingSources: [...uniqueAgreeingSources],
    };
  }

  return {
    confidence: rawConf,
    autoApproved: false,
    needsReview: true,
    reason: `Confidence ${rawConf.toFixed(2)} below auto-approve threshold ${threshold}.`,
    candidates: dedup,
    agreeingSources: [...uniqueAgreeingSources],
  };
}

/**
 * Convenience: when the verifier decides `needsReview` because of low score
 * (not ambiguity), the caller may want to take the top candidate's metadata
 * anyway — for example, when the user opted into strict verification but no
 * disagreement was detected. This returns that candidate, or null if none.
 */
export function pickTopCandidate(
  decision: VerificationDecision,
): VerificationCandidate | null {
  if (decision.candidates.length === 0) return null;
  // The decision.reason logic ranks identities by score; recover from candidates
  // by re-running aggregation lightweight here.
  const identities = aggregate(decision.candidates);
  if (identities.length === 0) return null;
  const top = identities[0];
  return (
    decision.candidates.find(
      (c) => looksEquivalent(c.title, top.title) && looksEquivalent(c.artist, top.artist),
    ) ?? null
  );
}
