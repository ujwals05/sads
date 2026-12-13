import { STAGE_ORDER, type Claim, type ProjectUnderstandingResult, type StageId } from '../contracts';
import { STAGE_LABELS } from './orchestrator';

const n = (value: number) => value.toLocaleString('en-US');

function label(claim: Claim): string {
  const c = claim.validation.finalConfidence;
  return c === 'confirmed' ? 'fact' : c;
}

/** "statement [fact] — README.md:3-5 (E1, verified)". Paths come from the context pack, not the model. */
export function formatClaim(claim: Claim, indent = '  '): string[] {
  const lines = [`${indent}- ${claim.statement} [${label(claim)}]`];
  const refs = claim.evidence.map((e) => `${e.path}${e.startLine ? `:${e.startLine}${e.endLine && e.endLine !== e.startLine ? `-${e.endLine}` : ''}` : ''} (${e.excerptId ?? '-'}, ${e.verification})`);
  if (refs.length > 0) {
    lines.push(`${indent}    evidence: ${refs.join('; ')}`);
  }
  const notes = [...claim.validation.notes];
  if (claim.validation.ai !== 'not-checked' && claim.validation.ai !== 'supported') {
    notes.unshift(`AI review: ${claim.validation.ai}`);
  }
  if (notes.length > 0) {
    lines.push(`${indent}    note: ${notes.join('; ')}`);
  }
  return lines;
}

function header(result: ProjectUnderstandingResult, stage: StageId): string {
  const s = result.stages[stage];
  const usage = s.usage ? `, ${n(s.usage.totalTokens)} tokens` : '';
  const error = s.error ? ` — ${s.error.message}` : '';
  return `== ${STAGE_ORDER.indexOf(stage) + 1}. ${STAGE_LABELS[stage]} (${s.status}, ${s.attempts} request(s)${usage})${error} ==`;
}

/** Safe per-attempt diagnostics (shown when a stage failed or needed more than one request). */
function attemptLines(result: ProjectUnderstandingResult, stage: StageId): string[] {
  const s = result.stages[stage];
  const lines: string[] = [];
  if (s.error && s.attemptLog.length === 0) {
    lines.push(`  diagnostics: ${s.error.diagnostics}`);
  }
  if (s.status === 'succeeded' && s.attemptLog.length <= 1) {
    return lines;
  }
  for (const a of s.attemptLog) {
    const parts = [
      a.outcome,
      a.httpStatus !== null ? `HTTP ${a.httpStatus}${a.providerStatus ? ` ${a.providerStatus}` : ''}` : '',
      a.reason ? `reason ${a.reason}` : '',
      `${a.schemaForm} schema (${n(a.schemaCharacters)} chars)`,
      `request ${n(a.requestCharacters)} chars ~${n(a.estimatedInputTokens)} tokens`,
      `excerpts ${n(a.excerptCharacters)} chars`,
      a.model ? `model ${a.model}` : '',
      a.finishReason ? `finish ${a.finishReason}` : '',
      `${(a.durationMs / 1000).toFixed(1)} s`,
    ].filter(Boolean);
    lines.push(`  attempt ${a.attempt}: ${parts.join(', ')}`);
    if (a.providerMessage) {
      lines.push(`    provider said: ${a.providerMessage}`);
    }
  }
  return lines;
}

/** Readable report of a Project Understanding run. */
export function formatUnderstanding(result: ProjectUnderstandingResult, projectName: string): string {
  const out: string[] = [];
  const push = (...lines: string[]) => out.push(...lines);
  const { stages } = result;

  push(`SADS Project Understanding — ${projectName}`);
  push(`Run ${result.runId}, ${result.generatedAt}. Status: ${result.status}.`);
  if (result.provider) {
    push(`Provider: ${result.provider.id}, model ${result.provider.model}.`);
  }
  push(
    `Sent ${result.context.excerpts.length} distinct excerpt(s) from ${result.context.filesSent} file(s) (${n(result.context.uniqueCharactersSent)} characters, ${result.context.redactions} redaction(s)).`,
    `Transmitted ${n(result.context.charactersSent)} of ${n(result.context.characterBudget)} budgeted source characters across ${result.usage.requests} request(s) (excerpts repeat across stages and retries); ${n(result.context.requestCharactersSent)} request characters in total including instructions, project facts, findings and schemas.`,
    `${n(result.usage.inputTokens)} input / ${n(result.usage.outputTokens)} output tokens, ${(result.usage.elapsedMs / 1000).toFixed(1)} s.`,
  );
  push('Labels: [fact] = confirmed by a verified quote; [inferred] = reasoned from evidence; [uncertain] = weak or no evidence. Results are kept in memory only.');
  push('');

  push(header(result, 'overview'));
  push(...attemptLines(result, 'overview'));
  const o = stages.overview.data;
  if (o) {
    push(`  ${o.name}: ${o.summary}`, `  Type: ${o.projectType.category}`);
    push('  Purpose:', ...formatClaim(o.purpose, '    '));
    push('  Problem solved:', ...formatClaim(o.problemSolved, '    '));
    if (o.targetUsers.length) {push('  Target users:', ...o.targetUsers.flatMap((c) => formatClaim(c, '    ')));}
    if (o.goals.length) {push('  Goals:', ...o.goals.flatMap((c) => formatClaim(c, '    ')));}
    if (o.keyCapabilities.length) {push('  Key capabilities:', ...o.keyCapabilities.flatMap((c) => formatClaim(c, '    ')));}
    if (o.openQuestions.length) {push('  Open questions:', ...o.openQuestions.map((q) => `    - ${q}`));}
  }
  push('');

  push(header(result, 'modules'));
  push(...attemptLines(result, 'modules'));
  for (const m of stages.modules.data ?? []) {
    push(`  [${m.moduleId}]`, ...formatClaim(m.responsibility, '    '));
    for (const c of m.publicInterface) {push(...formatClaim(c, '    '));}
    for (const r of m.relationships) {
      push(`    → ${r.kind} ${r.targetModuleId}${r.matchesImportGraph === false ? ' (not in import graph)' : r.matchesImportGraph ? ' (import graph agrees)' : ''}`, ...formatClaim(r.claim, '      '));
    }
  }
  push('');

  push(header(result, 'features'));
  push(...attemptLines(result, 'features'));
  for (const f of stages.features.data ?? []) {
    push(`  ${f.name} (${f.id}, ${f.status}${f.userFacing ? ', user-facing' : ''}): ${f.description}`);
    if (f.moduleIds.length) {push(`    modules: ${f.moduleIds.join(', ')}`);}
    for (const c of f.behaviour) {push(...formatClaim(c, '    '));}
    for (const e of f.entryPoints) {push(`    entry ${e.kind}: ${e.identifier}`, ...formatClaim(e.claim, '      '));}
  }
  push('');

  push(header(result, 'workflows'));
  push(...attemptLines(result, 'workflows'));
  for (const w of stages.workflows.data ?? []) {
    push(`  ${w.name} (${w.id})${w.featureIds.length ? ` — features: ${w.featureIds.join(', ')}` : ''}`);
    push('    Trigger:', ...formatClaim(w.trigger, '      '));
    for (const s of w.steps) {push(`    ${s.order}. ${s.kind}${s.moduleId ? ` in ${s.moduleId}` : ''}`, ...formatClaim(s.claim, '      '));}
    push('    Outcome:', ...formatClaim(w.outcome, '      '));
    for (const g of w.gaps) {push(`    gap: ${g}`);}
  }
  push('');

  push(header(result, 'relationships'));
  push(...attemptLines(result, 'relationships'));
  const r = stages.relationships.data;
  if (r) {
    for (const e of r.apiEndpoints) {push(`  ${e.method} ${e.path}${e.matchesRouteEvidence ? '' : ' (route not seen in excerpts)'}`, ...formatClaim(e.claim, '    '));}
    for (const l of r.clientServerLinks) {push(`  ${l.clientModuleId} ⇄ ${l.serverModuleId} (${l.mechanism})`, ...formatClaim(l.claim, '    '));}
    for (const d of r.dataEntities) {push(`  entity ${d.name} (${d.storage})${d.relations.length ? `: ${d.relations.map((x) => `${x.kind} ${x.to}`).join(', ')}` : ''}`, ...formatClaim(d.claim, '    '));}
    for (const s of r.externalServices) {push(`  service ${s.name}`, ...formatClaim(s.purpose, '    '));}
  }
  push('');

  push(header(result, 'validation'));
  push(...attemptLines(result, 'validation'));
  const v = stages.validation.data;
  if (v) {
    push(
      `  Claims: ${v.claimsTotal}, reviewed by AI: ${v.claimsCheckedByAi}. Evidence: ${v.evidence.verified} verified, ${v.evidence.partial} partial, ${v.evidence.unverified} unverified, ${v.evidence.invalid} invalid. Invalid references: ${v.invalidReferences}.`,
    );
    for (const d of v.downgradedClaims.slice(0, 30)) {push(`  downgraded ${d.claimId}: ${d.from} → ${d.to} (${d.reason})`);}
    for (const x of v.rejectedClaims) {push(`  rejected ${x.claimId}: ${x.reason}`);}
    for (const f of v.possibleFabrications) {push(`  unknown file mentioned in ${f.claimId}: ${f.mention}`);}
    if (v.knowledgeGaps.length) {push('  Knowledge gaps:', ...v.knowledgeGaps.map((g) => `    - ${g.topic}: ${g.description}${g.relatedModuleIds.length ? ` [${g.relatedModuleIds.join(', ')}]` : ''} (${g.source})`));}
  }
  push('');

  push('Warnings');
  push(...(result.warnings.length ? result.warnings.map((w) => `  - ${w}`) : ['  (none)']));
  return out.join('\n');
}
