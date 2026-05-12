import * as path from 'path';
import { AudioFileMetadata, MusicBrainzMetadata } from '../../shared/types';
import { readAudioFile } from './audioReader';

export type MetadataSource = 'musicbrainz' | 'spotify' | 'deezer' | 'itunes' | 'youtube-music';

export interface MetadataCandidate {
  source: MetadataSource;
  metadata: MusicBrainzMetadata;
  artworkUrl?: string;
  fingerprintScore?: number | null;
}

export interface MetadataValidationEvidence {
  filePath: string;
  searchTitle?: string | null;
  searchArtist?: string | null;
  originalTitle?: string | null;
  originalArtist?: string | null;
  originalAlbum?: string | null;
  isCoverIntentTrack?: boolean;
}

export interface CandidateAssessment {
  candidate: MetadataCandidate;
  score: number;
  confidence: number;
  accepted: boolean;
  reasons: string[];
  issues: string[];
}

export interface MetadataSelectionResult {
  bestAccepted: CandidateAssessment | null;
  bestOverall: CandidateAssessment | null;
  assessments: CandidateAssessment[];
}

export interface VerificationTarget {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  year?: number | null;
  albumArtist?: string | null;
  lyrics?: string | null;
}

export interface PostWriteVerificationResult {
  passed: boolean;
  mismatches: string[];
  actualMetadata: AudioFileMetadata | null;
}

const SOURCE_TRUST_POINTS: Record<MetadataSource, number> = {
  musicbrainz: 18,
  spotify: 15,
  deezer: 14,
  itunes: 13,
  'youtube-music': 11,
};

const SUSPICIOUS_METADATA_PATTERN =
  /\b(official|video|audio|lyrics|visualizer|hq|hd|topic|download|karaoke)\b/i;
const FEATURING_PATTERN = /\b(feat\.?|ft\.?|featuring)\b.*$/i;
const DOMAIN_PATTERN = /[\w.-]+\.(com|net|org|io|co|fm|me|to)\b/i;
const GENERIC_TITLE_PATTERN =
  /^(love theme|theme|main theme|beach music|climax theme|instrumental|score|background score|ost)$/i;

function stripDiacritics(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeTitle(value: string): string {
  return normalizeWhitespace(
    stripDiacritics(value)
      .toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/\b(remaster(?:ed)?|version|edit|mix)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' '),
  );
}

function normalizeArtist(value: string): string {
  return normalizeWhitespace(
    stripDiacritics(value)
      .toLowerCase()
      .replace(FEATURING_PATTERN, ' ')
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

function getParentFolderName(filePath: string): string | null {
  const folder = path.basename(path.dirname(filePath)).trim();
  if (!folder || folder === '.' || folder === path.basename(filePath)) {
    return null;
  }
  return folder;
}

function isReliableTitleEvidence(value: string | null | undefined): boolean {
  if (!value || DOMAIN_PATTERN.test(value)) {
    return false;
  }

  const normalized = normalizeTitle(value);
  const tokens = tokenize(normalized);
  if (tokens.length === 0 || tokens.length > 8) {
    return false;
  }

  const compact = normalized.replace(/\s+/g, '');
  if (/\d/.test(compact) && compact.length > 12) {
    return false;
  }

  return true;
}

function isGenericTitle(value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }
  return GENERIC_TITLE_PATTERN.test(normalizeTitle(value));
}

function jaccardSimilarity(left: string, right: string): number {
  const leftSet = new Set(tokenize(left));
  const rightSet = new Set(tokenize(right));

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
  normalizer: (value: string) => string,
): number {
  if (!expected || !actual) {
    return 0;
  }

  const normalizedExpected = normalizer(expected);
  const normalizedActual = normalizer(actual);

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
    return 0.92;
  }

  return jaccardSimilarity(normalizedExpected, normalizedActual);
}

function getBestSimilarity(
  actual: string | null | undefined,
  evidence: Array<{ value: string | null | undefined; weight: number }>,
  normalizer: (value: string) => string,
): { similarity: number; matchedValue: string | null } {
  let bestSimilarity = 0;
  let matchedValue: string | null = null;

  for (const item of evidence) {
    if (!item.value) {
      continue;
    }

    const currentSimilarity = similarity(item.value, actual, normalizer) * item.weight;
    if (currentSimilarity > bestSimilarity) {
      bestSimilarity = currentSimilarity;
      matchedValue = item.value;
    }
  }

  return { similarity: bestSimilarity, matchedValue };
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function evaluateMetadataCandidate(
  candidate: MetadataCandidate,
  evidence: MetadataValidationEvidence,
): CandidateAssessment {
  const reasons: string[] = [];
  const issues: string[] = [];

  let score = SOURCE_TRUST_POINTS[candidate.source];
  reasons.push(`${candidate.source} base trust ${SOURCE_TRUST_POINTS[candidate.source]}/100`);

  const titleEvidence = [
    { value: evidence.searchTitle, weight: 1 },
    { value: evidence.originalTitle, weight: 0.55 },
  ];
  const artistEvidence = [
    { value: evidence.searchArtist, weight: 1 },
    { value: evidence.originalArtist, weight: 0.55 },
  ];
  const folderAlbum = getParentFolderName(evidence.filePath);
  const albumEvidence = [
    { value: evidence.originalAlbum, weight: 0.7 },
    { value: folderAlbum, weight: 0.85 },
  ];

  const titleMatch = getBestSimilarity(candidate.metadata.title, titleEvidence, normalizeTitle);
  const artistMatch = getBestSimilarity(candidate.metadata.artist, artistEvidence, normalizeArtist);
  const albumMatch = getBestSimilarity(candidate.metadata.album, albumEvidence, normalizeTitle);

  const hasTitleEvidence = titleEvidence.some((item) => Boolean(item.value));
  const hasArtistEvidence = artistEvidence.some((item) => Boolean(item.value));
  const reliableTitleEvidence = titleEvidence.find((item) => isReliableTitleEvidence(item.value));

  score += titleMatch.similarity * 30;
  score += artistMatch.similarity * 18;
  score += albumMatch.similarity * 8;

  if (hasTitleEvidence && titleMatch.matchedValue) {
    reasons.push(
      `title similarity ${(titleMatch.similarity * 100).toFixed(0)}% vs "${titleMatch.matchedValue}"`,
    );
  }
  if (hasArtistEvidence && artistMatch.matchedValue) {
    reasons.push(
      `artist similarity ${(artistMatch.similarity * 100).toFixed(0)}% vs "${artistMatch.matchedValue}"`,
    );
  }
  if (albumMatch.matchedValue) {
    reasons.push(
      `album similarity ${(albumMatch.similarity * 100).toFixed(0)}% vs "${albumMatch.matchedValue}"`,
    );
  }

  if (candidate.source === 'musicbrainz' && candidate.fingerprintScore) {
    const fingerprintBonus = 12 + candidate.fingerprintScore * 18;
    score += fingerprintBonus;
    reasons.push(`fingerprint confidence ${(candidate.fingerprintScore * 100).toFixed(0)}%`);
  }

  if (candidate.metadata.album) {
    score += 4;
  }
  if (candidate.metadata.year) {
    score += 2;
  }

  if (SUSPICIOUS_METADATA_PATTERN.test(candidate.metadata.title)) {
    score -= 20;
    issues.push('candidate title contains suspicious video/download markers');
  }
  if (SUSPICIOUS_METADATA_PATTERN.test(candidate.metadata.artist)) {
    score -= 12;
    issues.push('candidate artist contains suspicious markers');
  }

  let hardReject = false;
  if (reliableTitleEvidence && titleMatch.similarity < 0.35) {
    hardReject = true;
    issues.push('title does not match available filename/tag evidence');
  }

  if (
    hasArtistEvidence &&
    artistMatch.similarity < 0.3 &&
    candidate.source !== 'musicbrainz' &&
    !evidence.isCoverIntentTrack
  ) {
    hardReject = true;
    issues.push('artist does not match available filename/tag evidence');
  }

  const folderAlbumSimilarity = folderAlbum
    ? similarity(folderAlbum, candidate.metadata.album, normalizeTitle)
    : 0;
  if (
    folderAlbum &&
    isGenericTitle(reliableTitleEvidence?.value) &&
    candidate.metadata.album &&
    folderAlbumSimilarity < 0.35
  ) {
    hardReject = true;
    issues.push('generic title matched a different album than the source folder');
  }

  const threshold = 40;

  const finalScore = clampScore(score);
  const accepted = !hardReject && finalScore >= threshold;

  if (!accepted && issues.length === 0) {
    issues.push(`score ${finalScore}/100 is below acceptance threshold ${threshold}/100`);
  }

  return {
    candidate,
    score: finalScore,
    confidence: finalScore / 100,
    accepted,
    reasons,
    issues,
  };
}

export function selectBestMetadataCandidate(
  candidates: MetadataCandidate[],
  evidence: MetadataValidationEvidence,
): MetadataSelectionResult {
  const assessments = candidates.map((candidate) => evaluateMetadataCandidate(candidate, evidence));

  let bestOverall: CandidateAssessment | null = null;
  let bestAccepted: CandidateAssessment | null = null;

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

function compareNormalizedString(
  label: string,
  expected: string | null | undefined,
  actual: string | null | undefined,
  normalizer: (value: string) => string,
  mismatches: string[],
): void {
  if (!expected) {
    return;
  }

  const expectedNormalized = normalizer(expected);
  const actualNormalized = actual ? normalizer(actual) : '';

  if (expectedNormalized !== actualNormalized) {
    mismatches.push(`${label} mismatch (expected "${expected}", got "${actual ?? ''}")`);
  }
}

export async function verifyWrittenFile(
  filePath: string,
  expected: VerificationTarget,
): Promise<PostWriteVerificationResult> {
  try {
    const actualMetadata = await readAudioFile(filePath);
    const mismatches: string[] = [];

    compareNormalizedString(
      'title',
      expected.title,
      actualMetadata.title,
      normalizeTitle,
      mismatches,
    );
    compareNormalizedString(
      'artist',
      expected.artist,
      actualMetadata.artist,
      normalizeArtist,
      mismatches,
    );
    compareNormalizedString(
      'album',
      expected.album,
      actualMetadata.album,
      normalizeTitle,
      mismatches,
    );
    compareNormalizedString(
      'album artist',
      expected.albumArtist,
      actualMetadata.albumArtist,
      normalizeArtist,
      mismatches,
    );

    if (
      expected.year !== undefined &&
      expected.year !== null &&
      actualMetadata.year !== expected.year
    ) {
      mismatches.push(
        `year mismatch (expected "${expected.year}", got "${actualMetadata.year ?? ''}")`,
      );
    }

    if (expected.lyrics) {
      const expectedLyrics = normalizeWhitespace(expected.lyrics);
      const actualLyrics = normalizeWhitespace(actualMetadata.lyrics ?? '');
      if (expectedLyrics !== actualLyrics) {
        mismatches.push('lyrics mismatch after write verification');
      }
    }

    return {
      passed: mismatches.length === 0,
      mismatches,
      actualMetadata,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      passed: false,
      mismatches: [`failed to re-read written file: ${path.basename(filePath)}: ${message}`],
      actualMetadata: null,
    };
  }
}
