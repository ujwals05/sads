import { z } from 'zod';

/**
 * Converts Zod schemas into JSON Schema that the Gemini API accepts for
 * structured output (`responseJsonSchema`).
 *
 * The JSON Schema is only a generation hint: Gemini documents that it does not
 * enforce every keyword and that applications must validate responses. SADS
 * therefore always validates the actual response with the original Zod schema
 * (see `AiService`), and this conversion never changes what is accepted:
 *
 *  - Supported keywords are kept as they are.
 *  - Equivalent rewrites only: `const` -> one-value `enum`; integer
 *    `exclusiveMinimum`/`exclusiveMaximum` -> `minimum`/`maximum` +/- 1.
 *  - Removed (reported in `removed`): keywords Gemini documents as not
 *    enforced or does not list (`minLength`, `maxLength`, `pattern`, ...),
 *    annotations (`$schema`, `default`, `examples`) and the implicit
 *    safe-integer bounds Zod adds to every `int()`. All of these are still
 *    enforced locally by Zod.
 *  - Rejected with `GeminiSchemaError`: anything that would change the shape
 *    Gemini generates or that Gemini cannot represent (`oneOf`, `allOf`,
 *    `not`, `$ref`, records/`propertyNames`, untyped values, unknown
 *    keywords, ...), plus schemas that exceed the structural limits below.
 *
 * Source: Gemini structured-output documentation (supported keywords: type,
 * title, description, properties, required, additionalProperties, enum,
 * format, minimum, maximum, items, prefixItems, minItems, maxItems, anyOf;
 * "always validate values in your application").
 */

export type JsonSchema = Record<string, unknown>;

export interface GeminiSchemaLimits {
  /** Deepest nesting of schema nodes (root = 1). */
  maxDepth: number;
  /** Maximum values in one enum. */
  maxEnumValues: number;
  maxEnumValueLength: number;
  maxPropertiesPerObject: number;
  /** Maximum size of the serialized schema, in characters. */
  maxSchemaCharacters: number;
}

export const DEFAULT_GEMINI_SCHEMA_LIMITS: Readonly<GeminiSchemaLimits> = Object.freeze({
  maxDepth: 10,
  maxEnumValues: 256,
  maxEnumValueLength: 256,
  maxPropertiesPerObject: 64,
  maxSchemaCharacters: 64_000,
});

/**
 * Enums larger than this are dropped in compact mode (IDs are still checked
 * locally by Zod and listed in the prompt).
 */
export const COMPACT_MAX_ENUM_VALUES = 16;

export interface GeminiSchemaOptions {
  /**
   * Compact form for Gemini's constrained decoder. Gemini compiles the
   * schema into a state machine and rejects it with 400 INVALID_ARGUMENT
   * when it has too many states; enum values, anyOf branches, minItems /
   * maxItems (the item schema is duplicated per counted position) and
   * numeric minimum / maximum all add states. Compact mode removes exactly
   * those constructs (large enums, numeric bounds, array bounds) and writes
   * nullable values as a type array instead of anyOf. It never changes what
   * SADS accepts: every response is still validated with the full Zod schema.
   */
  compact?: boolean;
}

export interface RemovedKeyword {
  /** JSON-pointer-like location, e.g. "/properties/name". */
  path: string;
  keyword: string;
}

export interface GeminiSchemaConversion {
  schema: JsonSchema;
  removed: RemovedKeyword[];
}

export class GeminiSchemaError extends Error {
  constructor(
    readonly path: string,
    readonly problem: string,
  ) {
    super(`Schema not usable for Gemini structured output at "${path || '/'}": ${problem}`);
    this.name = 'GeminiSchemaError';
  }
}

const SUPPORTED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
/** Formats Gemini documents; other formats are validated locally only. */
const SUPPORTED_FORMATS = new Set(['date-time', 'date', 'time']);
const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_INT = Number.MAX_SAFE_INTEGER;

/** Constraints Gemini ignores (or does not list) that Zod enforces locally anyway. */
const LOCALLY_ENFORCED = new Set(['minLength', 'maxLength', 'pattern', 'minProperties', 'maxProperties', 'uniqueItems']);
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated']);
/** Keywords whose meaning Gemini cannot reproduce; rejected rather than dropped. */
const REJECTED: Readonly<Record<string, string>> = {
  oneOf: 'oneOf is not supported (use a plain object or anyOf of disjoint types)',
  allOf: 'allOf is not supported',
  not: '"not" is not supported',
  if: 'conditional schemas are not supported',
  then: 'conditional schemas are not supported',
  else: 'conditional schemas are not supported',
  $ref: 'references are not supported (schemas must be inlined)',
  $defs: 'definitions are not supported (schemas must be inlined)',
  definitions: 'definitions are not supported (schemas must be inlined)',
  propertyNames: 'records/dynamic keys are not supported (use an array of objects)',
  patternProperties: 'records/dynamic keys are not supported',
  dependentRequired: 'dependent schemas are not supported',
  dependentSchemas: 'dependent schemas are not supported',
  unevaluatedProperties: 'unevaluatedProperties is not supported',
  unevaluatedItems: 'unevaluatedItems is not supported',
  contains: 'contains is not supported',
  minContains: 'contains is not supported',
  maxContains: 'contains is not supported',
  multipleOf: 'multipleOf is not supported',
};
const KEPT = new Set([
  'type',
  'title',
  'description',
  'properties',
  'required',
  'additionalProperties',
  'enum',
  'format',
  'minimum',
  'maximum',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'anyOf',
  // Rewritten below:
  'const',
  'exclusiveMinimum',
  'exclusiveMaximum',
]);

function isPlainObject(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typesOf(node: JsonSchema, path: string): string[] {
  const type = node.type;
  const list = Array.isArray(type) ? type : type === undefined ? [] : [type];
  for (const t of list) {
    if (typeof t !== 'string' || !SUPPORTED_TYPES.has(t)) {
      throw new GeminiSchemaError(path, `unsupported type ${JSON.stringify(t)}`);
    }
  }
  return list as string[];
}

class Converter {
  readonly removed: RemovedKeyword[] = [];

  constructor(
    private readonly limits: GeminiSchemaLimits,
    private readonly compact = false,
  ) {}

  /** Compact mode: drop state-heavy constraints (enforced locally by Zod) and note them in the description. */
  private compactNode(out: JsonSchema, path: string) {
    const hints: string[] = [];
    if (Array.isArray(out.enum) && out.enum.length > COMPACT_MAX_ENUM_VALUES) {
      delete out.enum;
      this.remove(path, 'enum');
      hints.push('Use only values supplied in the request.');
    }
    for (const bound of ['minimum', 'maximum'] as const) {
      if (bound in out) {
        hints.push(`${bound === 'minimum' ? 'At least' : 'At most'} ${String(out[bound])}.`);
        delete out[bound];
        this.remove(path, bound);
      }
    }
    if (typeof out.maxItems === 'number') {
      hints.push(`At most ${out.maxItems} items.`);
    }
    if (typeof out.minItems === 'number' && out.minItems > 0) {
      hints.push(`At least ${out.minItems} item(s).`);
    }
    for (const bound of ['minItems', 'maxItems'] as const) {
      if (bound in out) {
        delete out[bound];
        this.remove(path, bound);
      }
    }
    // anyOf of plain types (e.g. integer | null) -> type array.
    if (Array.isArray(out.anyOf)) {
      const alts = out.anyOf as JsonSchema[];
      const simple = alts.every((a) => typeof a.type === 'string' && Object.keys(a).every((k) => k === 'type' || k === 'description'));
      const types = alts.map((a) => a.type as string);
      if (simple && new Set(types).size === types.length) {
        delete out.anyOf;
        out.type = types;
        const described = alts.map((a) => a.description).find((d) => typeof d === 'string');
        if (described && out.description === undefined) {
          out.description = described;
        }
      }
    }
    if (hints.length > 0) {
      out.description = [typeof out.description === 'string' ? out.description : '', ...hints].join(' ').trim();
    }
  }

  private remove(path: string, keyword: string) {
    this.removed.push({ path: path || '/', keyword });
  }

  convert(node: unknown, path: string, depth: number): JsonSchema {
    if (depth > this.limits.maxDepth) {
      throw new GeminiSchemaError(path, `nesting deeper than ${this.limits.maxDepth} levels`);
    }
    if (!isPlainObject(node)) {
      throw new GeminiSchemaError(path, 'boolean or non-object schemas are not supported');
    }
    const out: JsonSchema = {};

    for (const [keyword, value] of Object.entries(node)) {
      if (keyword in REJECTED) {
        throw new GeminiSchemaError(path, REJECTED[keyword]);
      }
      if (ANNOTATIONS.has(keyword) || LOCALLY_ENFORCED.has(keyword)) {
        this.remove(path, keyword);
        continue;
      }
      if (!KEPT.has(keyword)) {
        throw new GeminiSchemaError(path, `unknown keyword "${keyword}"`);
      }
      out[keyword] = value;
    }

    // Equivalent rewrites.
    if ('const' in out) {
      if ('enum' in out) {
        throw new GeminiSchemaError(path, 'both const and enum');
      }
      out.enum = [out.const];
      delete out.const;
    }

    const types = typesOf(out, path);
    const isInteger = types.length > 0 && types.every((t) => t === 'integer' || t === 'null');
    for (const [exclusive, inclusive, delta] of [
      ['exclusiveMinimum', 'minimum', 1],
      ['exclusiveMaximum', 'maximum', -1],
    ] as const) {
      if (exclusive in out) {
        const bound = out[exclusive];
        if (!isInteger || typeof bound !== 'number' || !Number.isInteger(bound) || inclusive in out) {
          throw new GeminiSchemaError(path, `${exclusive} is only supported on integers (use an inclusive bound)`);
        }
        out[inclusive] = bound + delta;
        delete out[exclusive];
      }
    }
    // Zod adds +/-MAX_SAFE_INTEGER to every int(); they add state without constraining anything.
    if (out.minimum === -SAFE_INT) {
      delete out.minimum;
      this.remove(path, 'minimum');
    }
    if (out.maximum === SAFE_INT) {
      delete out.maximum;
      this.remove(path, 'maximum');
    }
    for (const bound of ['minimum', 'maximum']) {
      if (bound in out && (typeof out[bound] !== 'number' || !Number.isFinite(out[bound] as number))) {
        throw new GeminiSchemaError(path, `${bound} must be a finite number`);
      }
    }
    if (typeof out.minimum === 'number' && typeof out.maximum === 'number' && out.minimum > out.maximum) {
      throw new GeminiSchemaError(path, 'minimum is greater than maximum');
    }

    if ('format' in out && !(typeof out.format === 'string' && SUPPORTED_FORMATS.has(out.format))) {
      // Validated locally (e.g. by a Zod pattern); Gemini only documents date/time formats.
      delete out.format;
      this.remove(path, 'format');
    }

    if ('anyOf' in out) {
      if (!Array.isArray(out.anyOf) || out.anyOf.length < 2) {
        throw new GeminiSchemaError(path, 'anyOf needs at least two alternatives');
      }
      if (types.length > 0) {
        throw new GeminiSchemaError(path, 'anyOf combined with type');
      }
      out.anyOf = out.anyOf.map((alt, i) => this.convert(alt, `${path}/anyOf/${i}`, depth + 1));
    } else if (types.length === 0 && !('enum' in out)) {
      throw new GeminiSchemaError(path, 'values without a type are not supported (z.unknown/z.any)');
    }

    if ('enum' in out) {
      this.checkEnum(out, types, path);
    }

    if (types.includes('object')) {
      this.convertObject(out, path, depth);
    } else if ('properties' in out || 'required' in out || 'additionalProperties' in out) {
      throw new GeminiSchemaError(path, 'object keywords on a non-object type');
    }

    if (types.includes('array')) {
      this.convertArray(out, path, depth);
    } else if ('items' in out || 'prefixItems' in out || 'minItems' in out || 'maxItems' in out) {
      throw new GeminiSchemaError(path, 'array keywords on a non-array type');
    }
    if (this.compact) {
      this.compactNode(out, path);
    }
    return out;
  }

  private checkEnum(out: JsonSchema, types: string[], path: string) {
    const values = out.enum;
    if (!Array.isArray(values) || values.length === 0) {
      throw new GeminiSchemaError(path, 'enum must be a non-empty array');
    }
    if (values.length > this.limits.maxEnumValues) {
      throw new GeminiSchemaError(path, `enum has ${values.length} values (limit ${this.limits.maxEnumValues})`);
    }
    const allStrings = values.every((v) => typeof v === 'string');
    const allNumbers = values.every((v) => typeof v === 'number' && Number.isFinite(v));
    if (!allStrings && !allNumbers) {
      throw new GeminiSchemaError(path, 'enum values must be all strings or all numbers');
    }
    if (allStrings && values.some((v) => (v as string).length === 0 || (v as string).length > this.limits.maxEnumValueLength)) {
      throw new GeminiSchemaError(path, `enum values must be 1-${this.limits.maxEnumValueLength} characters`);
    }
    if (new Set(values).size !== values.length) {
      throw new GeminiSchemaError(path, 'enum values must be unique');
    }
    if (types.length === 0) {
      out.type = allStrings ? 'string' : 'number';
    } else if (allStrings ? !types.includes('string') : !types.some((t) => t === 'number' || t === 'integer')) {
      throw new GeminiSchemaError(path, 'enum values do not match the declared type');
    }
  }

  private convertObject(out: JsonSchema, path: string, depth: number) {
    const properties = out.properties;
    if (properties === undefined) {
      throw new GeminiSchemaError(path, 'objects must declare their properties');
    }
    if (!isPlainObject(properties)) {
      throw new GeminiSchemaError(path, 'properties must be an object');
    }
    const names = Object.keys(properties);
    if (names.length > this.limits.maxPropertiesPerObject) {
      throw new GeminiSchemaError(path, `object has ${names.length} properties (limit ${this.limits.maxPropertiesPerObject})`);
    }
    const converted: JsonSchema = {};
    for (const name of names) {
      if (!PROPERTY_NAME.test(name)) {
        throw new GeminiSchemaError(path, `property name "${name}" is not a simple identifier`);
      }
      converted[name] = this.convert(properties[name], `${path}/properties/${name}`, depth + 1);
    }
    out.properties = converted;

    const required = out.required ?? [];
    if (!Array.isArray(required) || required.some((r) => typeof r !== 'string' || !(r in converted)) || new Set(required).size !== required.length) {
      throw new GeminiSchemaError(path, 'required must list declared properties once each');
    }
    if ('additionalProperties' in out && out.additionalProperties !== false && out.additionalProperties !== true) {
      // A schema here means dynamic keys (records); SADS contracts use fixed keys only.
      throw new GeminiSchemaError(path, 'additionalProperties schemas (records) are not supported');
    }
  }

  private convertArray(out: JsonSchema, path: string, depth: number) {
    if ('prefixItems' in out) {
      throw new GeminiSchemaError(path, 'tuples (prefixItems) are not supported by SADS contracts');
    }
    if (!isPlainObject(out.items)) {
      throw new GeminiSchemaError(path, 'arrays must declare an item schema');
    }
    out.items = this.convert(out.items, `${path}/items`, depth + 1);
    for (const bound of ['minItems', 'maxItems']) {
      const value = out[bound];
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
        throw new GeminiSchemaError(path, `${bound} must be a non-negative integer`);
      }
    }
    if (typeof out.minItems === 'number' && typeof out.maxItems === 'number' && out.minItems > out.maxItems) {
      throw new GeminiSchemaError(path, 'minItems is greater than maxItems');
    }
  }
}

/**
 * Convert a Zod schema to Gemini-compatible JSON Schema. Throws
 * `GeminiSchemaError` for constructs that cannot be represented faithfully.
 */
export function toGeminiJsonSchema(schema: z.ZodType, limits: Partial<GeminiSchemaLimits> = {}, options: GeminiSchemaOptions = {}): GeminiSchemaConversion {
  const effective = { ...DEFAULT_GEMINI_SCHEMA_LIMITS, ...limits };
  let raw: JsonSchema;
  try {
    raw = z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io: 'output',
      unrepresentable: 'throw',
      cycles: 'throw',
      reused: 'inline',
    }) as JsonSchema;
  } catch (error) {
    throw new GeminiSchemaError('', `Zod schema cannot be expressed as JSON Schema (${error instanceof Error ? error.message : 'unknown reason'})`);
  }
  const converter = new Converter(effective, options.compact === true);
  const converted = converter.convert(raw, '', 1);
  if (converted.type !== 'object') {
    throw new GeminiSchemaError('', 'the root schema must be an object');
  }
  const size = JSON.stringify(converted).length;
  if (size > effective.maxSchemaCharacters) {
    throw new GeminiSchemaError('', `schema is ${size} characters (limit ${effective.maxSchemaCharacters})`);
  }
  return { schema: converted, removed: converter.removed };
}
