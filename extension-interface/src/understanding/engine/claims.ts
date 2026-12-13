import {
  CONFIDENCE_RANK,
  type AiClaim,
  type AiEvidenceRef,
  type Claim,
  type ConfidenceLevel,
  type ContextPack,
  type EvidenceReference,
  type EvidenceVerification,
  type SourceExcerpt,
  type StageId,
} from '../contracts';

/**
 * Deterministic checks applied to every claim the model makes, before it is
 * stored or passed to a later stage:
 *  - evidence must cite an excerpt that was sent in that request; the file
 *    path comes from the context pack, never from the model;
 *  - quotes must appear in the excerpt text; line ranges must lie inside it;
 *  - confidence is only ever lowered: "confirmed" needs verified evidence,
 *    claims without valid evidence become "uncertain";
 *  - file names mentioned in statements must exist in the scanned project.
 */

/** Quotes shorter than this (after normalisation) prove nothing and are ignored. */
export const MIN_QUOTE_CHARS = 6;
const VERIFICATION_RANK: Record<EvidenceVerification, number> = { invalid: 0, unverified: 1, partial: 2, verified: 3 };

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function clip(text: string, max: number): string {
  const single = text.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single || '-';
}

function lowerOf(a: ConfidenceLevel, b: ConfidenceLevel): ConfidenceLevel {
  return CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b;
}

export interface LedgerEntry {
  stage: StageId;
  claim: Claim;
}

/** All stored claims of a run, plus what the checks found. */
export class ClaimLedger {
  readonly entries: LedgerEntry[] = [];
  invalidReferences = 0;
  readonly fabrications: Array<{ claimId: string; mention: string }> = [];
  private readonly ids = new Set<string>();
  private readonly knownPaths: Set<string>;
  private readonly excerpts: Map<string, SourceExcerpt>;

  constructor(pack: ContextPack) {
    this.excerpts = new Map(pack.excerpts.map((e) => [e.id, e]));
    this.knownPaths = new Set<string>([
      ...pack.candidates.map((c) => c.path),
      ...pack.audit.filesRead.map((f) => f.path),
      ...pack.audit.exclusionExamples.map((x) => x.path),
      ...pack.architecture.entryPoints.map((e) => e.file),
      ...pack.architecture.modules.flatMap((m) => [m.path, ...m.entryPoints]).filter(Boolean),
    ]);
  }

  /** A unique, contract-valid claim ID (e.g. "features.login.behaviour.0"). */
  private uniqueId(base: string): string {
    let id = base;
    for (let n = 2; this.ids.has(id); n++) {
      id = `${base}-${n}`;
    }
    this.ids.add(id);
    return id;
  }

  /**
   * Convert a model claim into a stored claim. `sent` are the excerpt IDs of
   * the request that produced it. `cap` lowers the final confidence further
   * (e.g. a relationship the import graph does not show).
   */
  resolve(stage: StageId, idBase: string, ai: AiClaim, sent: ReadonlySet<string>, cap?: { max: ConfidenceLevel; note: string }): Claim {
    const id = this.uniqueId(idBase);
    const notes: string[] = [];
    const evidence: EvidenceReference[] = [];
    for (const ref of ai.evidence) {
      const resolved = this.resolveEvidence(ref, sent);
      if (resolved) {
        evidence.push(resolved);
      } else {
        this.invalidReferences++;
        notes.push('cited an excerpt that was not supplied');
      }
    }
    const valid = evidence.filter((e) => e.verification !== 'invalid');
    this.invalidReferences += evidence.length - valid.length;
    if (evidence.length > valid.length) {
      notes.push(`${evidence.length - valid.length} evidence reference(s) did not match the excerpt text or lines`);
    }

    let final: ConfidenceLevel = ai.confidence;
    if (valid.length === 0) {
      if (final !== 'uncertain') {
        notes.push('no valid evidence');
      }
      final = 'uncertain';
    } else if (final === 'confirmed' && !valid.some((e) => e.verification === 'verified')) {
      final = 'inferred';
      notes.push('no quote could be verified in the cited excerpt');
    }
    const unknownFiles = this.unknownFileMentions(ai.statement);
    for (const mention of unknownFiles) {
      this.fabrications.push({ claimId: id, mention: clip(mention, 200) });
    }
    if (unknownFiles.length > 0) {
      final = lowerOf(final, 'inferred');
      notes.push('mentions a file that is not in the scanned project');
    }
    if (cap && CONFIDENCE_RANK[cap.max] < CONFIDENCE_RANK[final]) {
      final = cap.max;
      notes.push(cap.note);
    }
    const deterministic = evidence.reduce<EvidenceVerification>(
      (best, e) => (VERIFICATION_RANK[e.verification] > VERIFICATION_RANK[best] ? e.verification : best),
      evidence.length > 0 ? 'invalid' : 'unverified',
    );
    const claim: Claim = {
      id,
      statement: ai.statement,
      kind: final === 'confirmed' ? 'fact' : 'inference',
      evidence,
      validation: {
        deterministic,
        ai: 'not-checked',
        modelConfidence: ai.confidence,
        finalConfidence: final,
        notes: [...new Set(notes)].slice(0, 5).map((n) => clip(n, 300)),
      },
    };
    this.entries.push({ stage, claim });
    return claim;
  }

  private resolveEvidence(ref: AiEvidenceRef, sent: ReadonlySet<string>): EvidenceReference | null {
    const excerpt = this.excerpts.get(ref.excerptId);
    if (!excerpt || !sent.has(ref.excerptId)) {
      return null;
    }
    const startOk = ref.startLine === null || (ref.startLine >= excerpt.startLine && ref.startLine <= excerpt.endLine);
    const endOk = ref.endLine === null || (ref.endLine >= excerpt.startLine && ref.endLine <= excerpt.endLine);
    const linesGiven = ref.startLine !== null || ref.endLine !== null;
    const linesOk = startOk && endOk && (ref.startLine === null || ref.endLine === null || ref.startLine <= ref.endLine);
    const quote = ref.quote === null ? '' : normalize(ref.quote);
    const usableQuote = quote.length >= MIN_QUOTE_CHARS;

    let verification: EvidenceVerification;
    if (usableQuote) {
      if (!normalize(excerpt.content).includes(quote)) {
        verification = 'invalid';
      } else {
        verification = linesGiven && !linesOk ? 'partial' : 'verified';
      }
    } else if (linesGiven) {
      verification = linesOk ? 'partial' : 'invalid';
    } else {
      verification = 'unverified';
    }
    return {
      path: excerpt.path,
      startLine: linesOk ? (ref.startLine ?? excerpt.startLine) : excerpt.startLine,
      endLine: linesOk ? (ref.endLine ?? ref.startLine ?? excerpt.endLine) : excerpt.endLine,
      source: excerpt.kind === 'documentation' ? 'documentation' : 'source-excerpt',
      excerptId: excerpt.id,
      contentSha256: excerpt.contentSha256,
      why: clip(ref.why, 300),
      verification,
    };
  }

  /** Path-like tokens ("src/a.ts") that match no scanned file. URLs are ignored. */
  unknownFileMentions(statement: string): string[] {
    const found: string[] = [];
    const pattern = /(^|[\s`'"(\[])((?:[\w@.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5})(?=$|[\s`'"),.:;\]])/g;
    for (const match of statement.matchAll(pattern)) {
      const mention = match[2].replace(/^\.\//, '');
      const before = statement.slice(Math.max(0, (match.index ?? 0) - 3), (match.index ?? 0) + match[1].length);
      if (before.includes('//') || /^[\w-]+\.(com|org|net|io|dev)\//i.test(mention)) {
        continue;
      }
      const known = this.knownPaths.has(mention) || [...this.knownPaths].some((p) => p.endsWith(`/${mention}`));
      if (!known) {
        found.push(mention);
      }
    }
    return [...new Set(found)];
  }

  /** Apply a stage-6 verdict: never raises confidence. */
  applyVerdict(claimId: string, verdict: 'supported' | 'partially-supported' | 'unsupported' | 'contradicted', reason: string): boolean {
    const entry = this.entries.find((e) => e.claim.id === claimId);
    if (!entry) {
      return false;
    }
    const validation = entry.claim.validation;
    validation.ai = verdict;
    let final = validation.finalConfidence;
    if (verdict === 'contradicted' || verdict === 'unsupported') {
      final = 'uncertain';
    } else if (verdict === 'partially-supported') {
      final = lowerOf(final, 'inferred');
    }
    if (final !== validation.finalConfidence) {
      validation.finalConfidence = final;
      validation.notes = [...validation.notes, clip(`validation: ${verdict} (${reason})`, 300)].slice(-5);
    }
    entry.claim.kind = final === 'confirmed' ? 'fact' : 'inference';
    return true;
  }
}
