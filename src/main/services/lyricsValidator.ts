export type LyricsSource = 'lrclib' | 'chartlyrics' | 'genius';
export type LyricsLookupStrategy = 'exact' | 'search' | 'fallback';

export interface LyricsCandidate {
  source: LyricsSource;
  lyrics: string;
  validated: boolean;
  matchScore: number;
  responseArtist?: string | null;
  responseTitle?: string | null;
  lookupStrategy?: LyricsLookupStrategy;
}

export interface LyricsAssessment {
  candidate: LyricsCandidate;
  score: number;
  confidence: number;
  accepted: boolean;
  consensusScore: number;
  matchedSources: LyricsSource[];
  reasons: string[];
  issues: string[];
}

export interface LyricsSelectionResult {
  bestAccepted: LyricsAssessment | null;
  bestOverall: LyricsAssessment | null;
  assessments: LyricsAssessment[];
}

const SOURCE_TRUST_POINTS: Record<LyricsSource, number> = {
  lrclib: 24,
  genius: 18,
  chartlyrics: 12,
};

const SUSPICIOUS_LYRICS_PATTERN =
  /\b(you might also like|contributors|embed|translations?|romanized|submit corrections|get tickets|see .* live)\b/i;

function stripDiacritics(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeSearchValue(value: string): string {
  return normalizeWhitespace(
    stripDiacritics(value)
      .toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, ' '),
  );
}

function tokenize(value: string): string[] {
  return value
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length > 1);
}

function jaccardSimilarity(left: string[], right: string[]): number {
  const leftSet = new Set(left);
  const rightSet = new Set(right);

  if (leftSet.size === 0 || rightSet.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const token of leftSet) {
    if (rightSet.has(token)) {
      intersection++;
    }
  }

  const union = leftSet.size + rightSet.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function similarity(
  expected: string | null | undefined,
  actual: string | null | undefined,
): number {
  if (!expected || !actual) {
    return 0;
  }

  const normalizedExpected = normalizeSearchValue(expected);
  const normalizedActual = normalizeSearchValue(actual);

  if (!normalizedExpected || !normalizedActual) {
    return 0;
  }

  if (normalizedExpected === normalizedActual) {
    return 1;
  }

  if (
    normalizedExpected.includes(normalizedActual) ||
    normalizedActual.includes(normalizedExpected)
  ) {
    return 0.9;
  }

  return jaccardSimilarity(tokenize(normalizedExpected), tokenize(normalizedActual));
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function scoreLyricsMetadataMatch(
  queryArtist: string,
  queryTitle: string,
  responseArtist: string | undefined | null,
  responseTitle: string | undefined | null,
): number {
  if (!responseArtist && !responseTitle) {
    return 0.75;
  }

  const artistScore = responseArtist ? similarity(queryArtist, responseArtist) : 0.68;
  const titleScore = responseTitle ? similarity(queryTitle, responseTitle) : 0.68;
  return artistScore * 0.45 + titleScore * 0.55;
}

export function validateLyricsMatch(
  queryArtist: string,
  queryTitle: string,
  responseArtist: string | undefined | null,
  responseTitle: string | undefined | null,
): boolean {
  return scoreLyricsMetadataMatch(queryArtist, queryTitle, responseArtist, responseTitle) >= 0.72;
}

function normalizeLyricsForComparison(value: string): string {
  return normalizeWhitespace(
    stripDiacritics(value)
      .toLowerCase()
      .replace(/\[[^\]]+\]/g, ' ')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[^a-z0-9\s]+/g, ' '),
  );
}

function getNormalizedLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => normalizeLyricsForComparison(line))
    .filter((line) => line.length > 0);
}

export function compareLyricsConsensus(left: string, right: string): number {
  const normalizedLeft = normalizeLyricsForComparison(left);
  const normalizedRight = normalizeLyricsForComparison(right);

  if (!normalizedLeft || !normalizedRight) {
    return 0;
  }

  if (normalizedLeft === normalizedRight) {
    return 1;
  }

  const tokenScore = jaccardSimilarity(tokenize(normalizedLeft), tokenize(normalizedRight));
  const lineScore = jaccardSimilarity(getNormalizedLines(left), getNormalizedLines(right));
  return Math.max(tokenScore, lineScore);
}

export function evaluateLyricsCandidate(
  candidate: LyricsCandidate,
  peers: LyricsCandidate[],
): LyricsAssessment {
  const reasons: string[] = [];
  const issues: string[] = [];
  let score = SOURCE_TRUST_POINTS[candidate.source];
  let hardReject = false;

  reasons.push(`${candidate.source} base trust ${SOURCE_TRUST_POINTS[candidate.source]}/100`);

  if (candidate.source === 'lrclib') {
    if (candidate.lookupStrategy === 'exact') {
      score += 10;
      reasons.push('exact LRCLIB lookup');
    } else if (candidate.lookupStrategy === 'search') {
      score += 4;
      reasons.push('LRCLIB search fallback');
    }
  }

  score += candidate.matchScore * 28;
  reasons.push(`metadata match ${(candidate.matchScore * 100).toFixed(0)}%`);

  if (!candidate.validated) {
    hardReject = true;
    issues.push('lyrics source metadata does not match the selected song closely enough');
  }

  const length = candidate.lyrics.length;
  const lineCount = getNormalizedLines(candidate.lyrics).length;

  if (length >= 220) {
    score += 14;
    reasons.push('lyrics length looks complete');
  } else if (length >= 80) {
    score += 8;
    reasons.push('lyrics length looks plausible');
  } else if (length >= 30) {
    score += 2;
    reasons.push('lyrics are short but still plausible');
  } else if (length >= 16) {
    reasons.push('very short lyrics snippet');
  } else {
    hardReject = true;
    issues.push('lyrics are too short to trust');
    score -= 18;
  }

  if (lineCount >= 12) {
    score += 8;
    reasons.push('multi-line lyrics structure');
  } else if (lineCount >= 6) {
    score += 4;
    reasons.push('basic lyrics structure');
  }

  if (SUSPICIOUS_LYRICS_PATTERN.test(candidate.lyrics)) {
    score -= 20;
    issues.push('lyrics text contains site or scraper artifacts');
  }

  let consensusScore = 0;
  let bestPeerSource: LyricsSource | null = null;

  for (const peer of peers) {
    const currentConsensus = compareLyricsConsensus(candidate.lyrics, peer.lyrics);
    if (currentConsensus > consensusScore) {
      consensusScore = currentConsensus;
      bestPeerSource = peer.source;
    }
  }

  if (peers.length === 0) {
    if (candidate.source === 'lrclib' && candidate.matchScore >= 0.95) {
      if (candidate.lookupStrategy === 'exact') {
        score += 12;
        reasons.push('trusted exact lyrics accepted without peer consensus');
      } else {
        score += 6;
        reasons.push('trusted LRCLIB lyrics accepted without peer consensus');
      }
    } else {
      score -= 12;
      issues.push('no cross-source lyrics consensus available');
    }
  } else if (consensusScore >= 0.9) {
    score += 24;
    reasons.push(
      `lyrics closely match ${bestPeerSource} (${(consensusScore * 100).toFixed(0)}% consensus)`,
    );
  } else if (consensusScore >= 0.8) {
    score += 14;
    reasons.push(
      `lyrics align with ${bestPeerSource} (${(consensusScore * 100).toFixed(0)}% consensus)`,
    );
  } else if (consensusScore >= 0.7) {
    score += 4;
    issues.push(
      `lyrics only partially align with ${bestPeerSource} (${(consensusScore * 100).toFixed(0)}% consensus)`,
    );
  } else {
    hardReject = true;
    score -= 18;
    issues.push('lyrics do not match other available sources closely enough');
  }

  const finalScore = clampScore(score);
  const singleSourceThreshold =
    candidate.source === 'lrclib'
      ? candidate.lookupStrategy === 'exact'
        ? 74
        : 70
      : 82;
  const threshold = peers.length === 0 ? singleSourceThreshold : 68;
  const accepted =
    !hardReject &&
    finalScore >= threshold &&
    candidate.matchScore >= 0.72 &&
    (peers.length === 0
      ? candidate.source === 'lrclib' && candidate.matchScore >= 0.95
      : consensusScore >= 0.78);

  if (!accepted && issues.length === 0) {
    issues.push(`lyrics confidence ${finalScore}/100 is below the acceptance threshold`);
  }

  return {
    candidate,
    score: finalScore,
    confidence: finalScore / 100,
    accepted,
    consensusScore,
    matchedSources: bestPeerSource ? [bestPeerSource] : [],
    reasons,
    issues,
  };
}

export function selectBestLyricsCandidate(
  candidates: LyricsCandidate[],
): LyricsSelectionResult {
  const assessments = candidates.map((candidate, index) =>
    evaluateLyricsCandidate(
      candidate,
      candidates.filter(
        (peer, peerIndex) => peerIndex !== index && peer.source !== candidate.source,
      ),
    ),
  );

  let bestAccepted: LyricsAssessment | null = null;
  let bestOverall: LyricsAssessment | null = null;

  for (const assessment of assessments) {
    if (!bestOverall || assessment.score > bestOverall.score) {
      bestOverall = assessment;
    }

    if (assessment.accepted && (!bestAccepted || assessment.score > bestAccepted.score)) {
      bestAccepted = assessment;
    }
  }

  return {
    bestAccepted,
    bestOverall,
    assessments,
  };
}
