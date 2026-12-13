import { z } from 'zod';

/**
 * Shared building blocks for Project Understanding contracts.
 *
 * Two kinds of contracts exist:
 *  - Model-output contracts (`Ai*`, built per request by `createModelContracts`)
 *    describe what the AI may return. Every identifier in them is an enum of
 *    the IDs SADS supplied for that request, so the model cannot cite an
 *    excerpt, module, feature or claim that does not exist.
 *  - Stored contracts describe validated results. File paths in them are
 *    always resolved by SADS from its own excerpt table, never copied from
 *    model output.
 */

export const CONTRACT_VERSION = 1 as const;

/** Excerpt IDs supplied to the model: "E1" .. "E9999". */
export const EXCERPT_ID = /^E[1-9]\d{0,3}$/;
/** Feature/workflow IDs chosen by the model: lower-case slug. */
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
/** Claim IDs assigned by SADS, e.g. "overview.purpose", "features.login.behaviour.2". */
export const CLAIM_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+){0,7}$/;

export const MAX_EXCERPTS_PER_REQUEST = 200;
export const MAX_MODULE_IDS = 200;
export const MAX_FEATURE_IDS = 60;
export const MAX_CLAIM_IDS = 200;

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const ANY_CONTROL = /[\u0000-\u001F\u007F]/;

/** Non-blank text without control characters (newlines and tabs allowed). */
export function text(max: number, min = 1) {
  return z
    .string()
    .min(min)
    .max(max)
    .refine((value) => min === 0 || value.trim().length > 0, { message: 'must not be blank' })
    .refine((value) => !CONTROL_CHARS.test(value), { message: 'must not contain control characters' });
}

/** Single-line text (names, identifiers shown to users). */
export function line(max: number, min = 1) {
  return text(max, min).refine((value) => !/[\r\n]/.test(value), { message: 'must be a single line' });
}

export const LineNumber = z.number().int().min(1).max(1_000_000);
export const Count = z.number().int().min(0).max(1_000_000_000);
export const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const IsoDateTime = z.iso.datetime();

/**
 * A project-relative POSIX path that SADS itself produced. Rejects absolute
 * paths, drive letters, backslashes, "." / ".." segments, empty segments and
 * control characters, so a stored path can never point outside the project.
 */
export const RelativePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !/^[A-Za-z]:/.test(p) &&
      !p.includes('\\') &&
      !ANY_CONTROL.test(p) &&
      p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    { message: 'must be a safe project-relative path' },
  );

/** Deterministic architecture module ID: "<subproject or .>::<directory or .>". */
export const ModuleId = z
  .string()
  .min(4)
  .max(200)
  .refine((id) => id.includes('::') && !ANY_CONTROL.test(id), { message: 'must be an architecture module ID' });

export const ExcerptId = z.string().regex(EXCERPT_ID);
export const FeatureId = z.string().regex(SLUG);
export const ClaimId = z.string().max(160).regex(CLAIM_ID);

export const StageId = z.enum(['overview', 'modules', 'features', 'workflows', 'relationships', 'validation']);
export type StageId = z.infer<typeof StageId>;

// ------------------------------------------------------------------ scope

/** IDs supplied with one model request. */
export interface ContractScope {
  /** Excerpt IDs included in this request (at least one). */
  excerptIds: readonly string[];
  /** Deterministic architecture module IDs the model may reference. */
  moduleIds: readonly string[];
  /** Validated feature IDs from earlier stages (workflow stage). */
  featureIds?: readonly string[];
  /** Claim IDs under review (validation stage). */
  claimIds?: readonly string[];
}

export interface NormalizedScope {
  excerptIds: readonly [string, ...string[]];
  moduleIds: readonly string[];
  featureIds: readonly string[];
  claimIds: readonly string[];
}

export class ContractScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractScopeError';
  }
}

function checkIds(label: string, ids: readonly string[] | undefined, schema: z.ZodType<string>, max: number): string[] {
  const list = [...(ids ?? [])];
  if (list.length > max) {
    throw new ContractScopeError(`Too many ${label} (${list.length}; limit ${max}).`);
  }
  if (new Set(list).size !== list.length) {
    throw new ContractScopeError(`Duplicate ${label}.`);
  }
  for (const id of list) {
    if (!schema.safeParse(id).success) {
      throw new ContractScopeError(`Invalid ${label.replace(/s$/, '')}.`);
    }
  }
  return list;
}

/** Validates the IDs SADS is about to supply. Programming errors throw `ContractScopeError`. */
export function normalizeScope(scope: ContractScope): NormalizedScope {
  const excerptIds = checkIds('excerpt IDs', scope.excerptIds, ExcerptId, MAX_EXCERPTS_PER_REQUEST);
  if (excerptIds.length === 0) {
    throw new ContractScopeError('At least one excerpt must be supplied.');
  }
  return {
    excerptIds: excerptIds as [string, ...string[]],
    moduleIds: checkIds('module IDs', scope.moduleIds, ModuleId, MAX_MODULE_IDS),
    featureIds: checkIds('feature IDs', scope.featureIds, FeatureId, MAX_FEATURE_IDS),
    claimIds: checkIds('claim IDs', scope.claimIds, ClaimId, MAX_CLAIM_IDS),
  };
}

/** One of the supplied IDs. */
export function idOf(ids: readonly string[], label: string) {
  if (ids.length === 0) {
    throw new ContractScopeError(`No ${label} were supplied.`);
  }
  return z.enum(ids as [string, ...string[]]);
}

/** A list of supplied IDs; with none supplied, only an empty list is valid. */
export function idList(ids: readonly string[], max: number) {
  return ids.length > 0
    ? z.array(z.enum(ids as [string, ...string[]])).max(max).refine(unique, { message: 'must not repeat IDs' })
    : z.array(z.string()).max(0);
}

/** A supplied ID or null; with none supplied, only null is valid. */
export function optionalIdOf(ids: readonly string[]) {
  return ids.length > 0 ? z.enum(ids as [string, ...string[]]).nullable() : z.null();
}

export function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}
