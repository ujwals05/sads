import * as assert from 'assert';
import { z } from 'zod';

import { DEFAULT_GEMINI_SCHEMA_LIMITS, GeminiSchemaError, toGeminiJsonSchema } from '../ai/providers/gemini';
import { createModelContracts } from '../understanding/contracts';

function rejects(schema: z.ZodType, problem: RegExp, limits = {}) {
  assert.throws(
    () => toGeminiJsonSchema(schema, limits),
    (e: unknown) => e instanceof GeminiSchemaError && problem.test(e.problem),
    `expected rejection matching ${problem}`,
  );
}

suite('Gemini schema conversion', () => {
  test('keeps supported keywords and strips nothing that Gemini supports', () => {
    const { schema, removed } = toGeminiJsonSchema(
      z.strictObject({
        name: z.string().describe('The name'),
        kind: z.enum(['a', 'b']),
        count: z.number().int().min(0).max(10),
        ratio: z.number().min(0).max(1),
        tags: z.array(z.string()).min(1).max(3),
        maybe: z.string().nullable(),
        when: z.iso.date(),
        flag: z.boolean(),
      }),
    );
    assert.deepStrictEqual(schema, {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name' },
        kind: { type: 'string', enum: ['a', 'b'] },
        count: { type: 'integer', minimum: 0, maximum: 10 },
        ratio: { type: 'number', minimum: 0, maximum: 1 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
        maybe: { type: ['string', 'null'] },
        when: { type: 'string', format: 'date' },
        flag: { type: 'boolean' },
      },
      required: ['name', 'kind', 'count', 'ratio', 'tags', 'maybe', 'when', 'flag'],
      additionalProperties: false,
    });
    assert.deepStrictEqual(
      removed.map((r) => r.keyword).sort(),
      ['$schema', 'pattern'],
      'only the annotation and the date pattern (still validated locally) are removed',
    );
  });

  test('reports every removed keyword with its location', () => {
    const { schema, removed } = toGeminiJsonSchema(
      z.strictObject({ id: z.string().min(2).max(5).regex(/^[a-z]+$/), n: z.number().int(), list: z.array(z.string()).refine(() => true) }),
    );
    const at = (path: string) => removed.filter((r) => r.path === path).map((r) => r.keyword).sort();
    assert.deepStrictEqual(at('/'), ['$schema']);
    assert.deepStrictEqual(at('/properties/id'), ['maxLength', 'minLength', 'pattern']);
    assert.deepStrictEqual(at('/properties/n'), ['maximum', 'minimum'], 'implicit safe-integer bounds');
    assert.deepStrictEqual((schema.properties as Record<string, unknown>).n, { type: 'integer' });
  });

  test('rewrites const and integer exclusive bounds equivalently', () => {
    const { schema } = toGeminiJsonSchema(z.strictObject({ v: z.literal(1), s: z.literal('x'), p: z.number().int().positive().lt(10) }));
    const props = schema.properties as Record<string, Record<string, unknown>>;
    assert.deepStrictEqual(props.v, { type: 'number', enum: [1] });
    assert.deepStrictEqual(props.s, { type: 'string', enum: ['x'] });
    assert.deepStrictEqual(props.p, { type: 'integer', minimum: 1, maximum: 9 });
    rejects(z.strictObject({ r: z.number().positive() }), /exclusiveMinimum is only supported on integers/);
  });

  test('rejects constructs Gemini cannot represent instead of weakening them', () => {
    rejects(z.strictObject({ u: z.discriminatedUnion('t', [z.strictObject({ t: z.literal('a') }), z.strictObject({ t: z.literal('b') })]) }), /oneOf/);
    // Zod merges intersections of objects into one object; other intersections become allOf.
    rejects(z.strictObject({ i: z.intersection(z.string().min(1), z.string().max(3)) }), /allOf/);
    rejects(z.strictObject({ r: z.record(z.string(), z.number()) }), /records/);
    rejects(z.strictObject({ x: z.unknown() }), /without a type/);
    rejects(z.strictObject({ x: z.any() }), /without a type/);
    rejects(z.strictObject({ t: z.tuple([z.string(), z.number()]) }), /prefixItems/);
    rejects(z.strictObject({ m: z.number().multipleOf(5) }), /multipleOf/);
    rejects(z.strictObject({ d: z.date() }), /cannot be expressed/);
    rejects(z.strictObject({ s: z.string().transform((v) => v.length) }), /cannot be expressed/);
    rejects(z.string(), /root schema must be an object/);
    rejects(z.array(z.string()), /root schema must be an object/);
    rejects(z.object({ 'bad key': z.string() }), /not a simple identifier/);
    rejects(z.object({ a: z.object({}).catchall(z.string()) }), /additionalProperties schemas/);
    rejects(z.strictObject({ e: z.number().int().min(5).max(1) }), /minimum is greater than maximum/);
    rejects(z.strictObject({ a: z.array(z.string()).min(4).max(2) }), /minItems is greater than maxItems/);

    interface Node {
      children: Node[];
    }
    const tree: z.ZodType<Node> = z.lazy(() => z.strictObject({ children: z.array(tree) }));
    rejects(z.strictObject({ tree }), /cannot be expressed/);
  });

  test('validates enums', () => {
    rejects(z.strictObject({ e: z.enum(Array.from({ length: 257 }, (_, i) => `v${i}`) as [string, ...string[]]) }), /257 values/);
    rejects(z.strictObject({ e: z.enum(['a', 'x'.repeat(300)]) }), /1-256 characters/);
    rejects(z.strictObject({ e: z.enum(['', 'a']) }), /1-256 characters/);
    rejects(z.strictObject({ e: z.literal(['a', 1]) }), /all strings or all numbers/);
    // A union of differently typed literals is an anyOf of typed alternatives, which is fine.
    assert.doesNotThrow(() => toGeminiJsonSchema(z.strictObject({ e: z.union([z.literal('a'), z.literal(1)]) })));
    assert.doesNotThrow(() => toGeminiJsonSchema(z.strictObject({ e: z.enum(['a', 'b']) }), { maxEnumValues: 2 }));
    rejects(z.strictObject({ e: z.enum(['a', 'b', 'c']) }), /3 values \(limit 2\)/, { maxEnumValues: 2 });
  });

  test('enforces nesting depth, property count and total size', () => {
    let nested: z.ZodType = z.strictObject({ leaf: z.string() });
    for (let i = 0; i < 10; i++) {
      nested = z.strictObject({ next: nested });
    }
    rejects(nested as z.ZodObject, /nesting deeper than 10/);
    assert.doesNotThrow(() => toGeminiJsonSchema(nested, { maxDepth: 12 }));

    const wide = z.strictObject(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, z.string()])));
    rejects(wide, /65 properties/);
    rejects(z.strictObject({ a: z.string().describe('x'.repeat(500)) }), /characters \(limit 100\)/, { maxSchemaCharacters: 100 });
  });

  test('converts every Project Understanding model contract within the default limits', () => {
    const c = createModelContracts({ excerptIds: ['E1', 'E2'], moduleIds: ['.::src/a', '.::src/b'], featureIds: ['login'], claimIds: ['overview.purpose'] });
    for (const [stage, build] of Object.entries({ overview: c.overview, modules: c.modules, features: c.features, workflows: c.workflows, relationships: c.relationships, validation: c.validation })) {
      const { schema, removed } = toGeminiJsonSchema(build());
      assert.strictEqual(schema.type, 'object', stage);
      assert.ok(JSON.stringify(schema).length <= DEFAULT_GEMINI_SCHEMA_LIMITS.maxSchemaCharacters, stage);
      assert.ok(!JSON.stringify(schema).includes('"$schema"'), stage);
      // Only annotations and constraints Zod still enforces are removed.
      assert.deepStrictEqual(
        [...new Set(removed.map((r) => r.keyword))].filter((k) => !['$schema', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum'].includes(k)),
        [],
        stage,
      );
    }
    // Evidence IDs reach Gemini as an enum of the supplied excerpt IDs.
    const overview = JSON.stringify(toGeminiJsonSchema(c.overview()).schema);
    assert.ok(overview.includes('"excerptId":{"type":"string","enum":["E1","E2"]}'), overview.slice(0, 400));
  });

  test('refinements are not representable, so the response is still validated with Zod', () => {
    // The JSON schema cannot express "start <= end"; the Zod schema does.
    const schema = z.strictObject({ start: z.number().int(), end: z.number().int() }).refine((v) => v.start <= v.end);
    const { schema: json } = toGeminiJsonSchema(schema);
    assert.deepStrictEqual(Object.keys(json.properties as object), ['start', 'end']);
    assert.ok(!schema.safeParse({ start: 2, end: 1 }).success);
  });
});
