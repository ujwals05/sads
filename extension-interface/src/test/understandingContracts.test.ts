import * as assert from 'assert';

import {
  Claim,
  ContractScopeError,
  EvidenceReference,
  ModuleUnderstanding,
  ProjectUnderstandingResult,
  RelativePath,
  STAGE_ORDER,
  SourceExcerpt,
  SourceExcerptMetadata,
  createModelContracts,
  normalizeScope,
} from '../understanding/contracts';

const SHA = 'a'.repeat(64);
const MOD_A = '.::src/a';
const MOD_B = '.::src/b';
const SCOPE = { excerptIds: ['E1', 'E2'], moduleIds: [MOD_A, MOD_B], featureIds: ['login'], claimIds: ['overview.purpose', 'features.login.behaviour.0'] };
const contracts = () => createModelContracts(SCOPE);

const ref = (excerptId = 'E1') => ({ excerptId, startLine: 1, endLine: 3, quote: 'Purpose', why: 'States the purpose.' });
const aiClaim = (overrides: Record<string, unknown> = {}) => ({ statement: 'Does a thing.', confidence: 'confirmed', evidence: [ref()], ...overrides });

function overview(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Demo',
    summary: 'A demo project.',
    purpose: aiClaim(),
    problemSolved: aiClaim({ confidence: 'inferred' }),
    targetUsers: [aiClaim({ confidence: 'uncertain', evidence: [] })],
    projectType: { category: 'vscode-extension', claim: aiClaim() },
    goals: [],
    keyCapabilities: [aiClaim()],
    openQuestions: ['Who deploys it?'],
    ...overrides,
  };
}

function issuePaths(result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }): string[] {
  assert.strictEqual(result.success, false, 'expected validation to fail');
  return result.error!.issues.map((i) => i.path.map(String).join('.'));
}

suite('Understanding contracts', () => {
  suite('scope', () => {
    test('normalizes valid IDs and rejects bad scopes', () => {
      const scope = normalizeScope(SCOPE);
      assert.deepStrictEqual(scope.excerptIds, ['E1', 'E2']);
      assert.deepStrictEqual(normalizeScope({ excerptIds: ['E1'], moduleIds: [] }).claimIds, []);
      const bad: Array<[Parameters<typeof normalizeScope>[0], RegExp]> = [
        [{ excerptIds: [], moduleIds: [] }, /At least one excerpt/],
        [{ excerptIds: ['E1', 'E1'], moduleIds: [] }, /Duplicate/],
        [{ excerptIds: ['E0'], moduleIds: [] }, /Invalid excerpt ID/],
        [{ excerptIds: ['src/a.ts'], moduleIds: [] }, /Invalid excerpt ID/],
        [{ excerptIds: ['E1'], moduleIds: ['src/a'] }, /Invalid module ID/],
        [{ excerptIds: ['E1'], moduleIds: [], featureIds: ['Not A Slug'] }, /Invalid feature ID/],
        [{ excerptIds: Array.from({ length: 201 }, (_, i) => `E${i + 1}`), moduleIds: [] }, /Too many excerpt IDs/],
      ];
      for (const [scopeIn, message] of bad) {
        assert.throws(() => normalizeScope(scopeIn), (e: unknown) => e instanceof ContractScopeError && message.test(e.message));
      }
    });

    test('stage contracts that need IDs which were not supplied throw when built', () => {
      const c = createModelContracts({ excerptIds: ['E1'], moduleIds: [] });
      assert.throws(() => c.modules(), ContractScopeError);
      assert.throws(() => c.validation(), ContractScopeError);
      assert.doesNotThrow(() => c.overview());
      assert.doesNotThrow(() => c.relationships());
    });
  });

  suite('model output', () => {
    test('accepts a valid overview and returns typed data', () => {
      const result = contracts().overview().safeParse(overview());
      assert.ok(result.success, JSON.stringify(result.error?.issues));
      assert.strictEqual(result.data.purpose.evidence[0].excerptId, 'E1');
    });

    test('rejects missing fields, unexpected keys and wrong types', () => {
      const schema = contracts().overview();
      const { purpose: _omit, ...missing } = overview();
      assert.ok(issuePaths(schema.safeParse(missing)).includes('purpose'));
      assert.ok(issuePaths(schema.safeParse({ ...overview(), extra: true })).length > 0);
      assert.ok(issuePaths(schema.safeParse(overview({ purpose: aiClaim({ path: 'src/a.ts' }) }))).length > 0, 'unexpected key inside a claim');
      assert.ok(issuePaths(schema.safeParse(overview({ goals: 'none' }))).includes('goals'));
      assert.ok(issuePaths(schema.safeParse(null)).length > 0);
    });

    test('evidence may only cite supplied excerpt IDs, never paths', () => {
      const schema = contracts().overview();
      for (const excerptId of ['E3', 'E0', 'src/index.ts', '', 'e1']) {
        const paths = issuePaths(schema.safeParse(overview({ purpose: aiClaim({ evidence: [ref(excerptId)] }) })));
        assert.ok(paths.includes('purpose.evidence.0.excerptId'), `${excerptId}: ${paths.join(',')}`);
      }
      const withPath = { ...ref(), path: '/etc/passwd' };
      assert.ok(issuePaths(schema.safeParse(overview({ purpose: aiClaim({ evidence: [withPath] }) }))).length > 0);
    });

    test('rejects invalid enum values, line ranges, sizes and blank or control text', () => {
      const schema = contracts().overview();
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ purpose: aiClaim({ confidence: 'certain' }) }, 'purpose.confidence'],
        [{ projectType: { category: 'game', claim: aiClaim() } }, 'projectType.category'],
        [{ purpose: aiClaim({ evidence: [{ ...ref(), startLine: 9, endLine: 2 }] }) }, 'purpose.evidence.0.endLine'],
        [{ purpose: aiClaim({ evidence: [{ ...ref(), startLine: 0 }] }) }, 'purpose.evidence.0.startLine'],
        [{ purpose: aiClaim({ evidence: [{ ...ref(), startLine: 1.5 }] }) }, 'purpose.evidence.0.startLine'],
        [{ purpose: aiClaim({ evidence: Array.from({ length: 7 }, () => ref()) }) }, 'purpose.evidence'],
        [{ keyCapabilities: Array.from({ length: 13 }, () => aiClaim()) }, 'keyCapabilities'],
        [{ name: '   ' }, 'name'],
        [{ name: 'two\nlines' }, 'name'],
        [{ summary: 'bell\u0007' }, 'summary'],
        [{ summary: 'x'.repeat(801) }, 'summary'],
      ];
      for (const [overrides, path] of cases) {
        assert.ok(issuePaths(schema.safeParse(overview(overrides))).includes(path), `${path}`);
      }
    });

    test('modules: only supplied module IDs, each once, no self-relations', () => {
      const schema = contracts().modules();
      const entry = (moduleId: string, relationships: unknown[] = []) => ({
        moduleId,
        responsibility: aiClaim(),
        keyExcerpts: ['E1'],
        publicInterface: [],
        relationships,
      });
      const rel = (targetModuleId: string) => ({ targetModuleId, kind: 'imports', description: 'Uses it.', claim: aiClaim() });
      assert.ok(schema.safeParse({ modules: [entry(MOD_A, [rel(MOD_B)]), entry(MOD_B)] }).success);
      assert.ok(issuePaths(schema.safeParse({ modules: [entry('.::src/unknown')] })).includes('modules.0.moduleId'));
      assert.ok(issuePaths(schema.safeParse({ modules: [entry(MOD_A, [rel('.::src/zzz')])] })).includes('modules.0.relationships.0.targetModuleId'));
      assert.ok(issuePaths(schema.safeParse({ modules: [entry(MOD_A, [rel(MOD_A)])] })).includes('modules.0.relationships'));
      assert.ok(issuePaths(schema.safeParse({ modules: [entry(MOD_A), entry(MOD_A)] })).includes('modules'));
      assert.ok(issuePaths(schema.safeParse({ modules: [{ ...entry(MOD_A), keyExcerpts: ['E9'] }] })).includes('modules.0.keyExcerpts.0'));
      assert.ok(issuePaths(schema.safeParse({ modules: [{ ...entry(MOD_A), keyExcerpts: ['E1', 'E1'] }] })).includes('modules.0.keyExcerpts'));
      assert.ok(issuePaths(schema.safeParse({ modules: [{ ...entry(MOD_A, [{ ...rel(MOD_B), kind: 'owns' }]) }] })).includes('modules.0.relationships.0.kind'));
      assert.ok(issuePaths(schema.safeParse({ modules: [] })).includes('modules'));
    });

    test('features: slug IDs, unique, supplied module IDs only', () => {
      const schema = contracts().features();
      const feature = (overrides: Record<string, unknown> = {}) => ({
        id: 'login',
        name: 'Login',
        description: 'Signs users in.',
        userFacing: true,
        status: 'implemented',
        behaviour: [aiClaim()],
        moduleIds: [MOD_A],
        entryPoints: [{ kind: 'vscode-command', identifier: 'sads.login', claim: aiClaim() }],
        ...overrides,
      });
      assert.ok(schema.safeParse({ features: [feature()] }).success);
      assert.ok(issuePaths(schema.safeParse({ features: [feature({ id: 'Log In' })] })).includes('features.0.id'));
      assert.ok(issuePaths(schema.safeParse({ features: [feature(), feature()] })).includes('features'));
      assert.ok(issuePaths(schema.safeParse({ features: [feature({ moduleIds: ['.::other'] })] })).includes('features.0.moduleIds.0'));
      assert.ok(issuePaths(schema.safeParse({ features: [feature({ status: 'done' })] })).includes('features.0.status'));
      assert.ok(issuePaths(schema.safeParse({ features: [feature({ behaviour: [] })] })).includes('features.0.behaviour'));
      // Without modules, only an empty module list is valid.
      const noModules = createModelContracts({ excerptIds: ['E1'], moduleIds: [] }).features();
      assert.ok(noModules.safeParse({ features: [feature({ moduleIds: [] })] }).success);
      assert.ok(!noModules.safeParse({ features: [feature()] }).success);
    });

    test('workflows: ordered steps, supplied feature and module IDs', () => {
      const schema = contracts().workflows();
      const step = (order: number, moduleId: string | null = MOD_A) => ({ order, kind: 'ui', moduleId, claim: aiClaim() });
      const workflow = (overrides: Record<string, unknown> = {}) => ({
        id: 'sign-in',
        name: 'Sign in',
        featureIds: ['login'],
        trigger: aiClaim(),
        steps: [step(1), step(2, null)],
        outcome: aiClaim(),
        gaps: [],
        ...overrides,
      });
      assert.ok(schema.safeParse({ workflows: [workflow()] }).success);
      assert.ok(issuePaths(schema.safeParse({ workflows: [workflow({ steps: [step(2), step(1)] })] })).includes('workflows.0.steps'));
      assert.ok(issuePaths(schema.safeParse({ workflows: [workflow({ featureIds: ['billing'] })] })).includes('workflows.0.featureIds.0'));
      assert.ok(issuePaths(schema.safeParse({ workflows: [workflow({ steps: [step(1, '.::x')] })] })).includes('workflows.0.steps.0.moduleId'));
      assert.ok(issuePaths(schema.safeParse({ workflows: [workflow({ steps: [] })] })).includes('workflows.0.steps'));
    });

    test('relationships: route paths, known entities, unique endpoints, module scope', () => {
      const schema = contracts().relationships();
      const endpoint = (path = '/api/users', method = 'GET') => ({ method, path, handlerModuleId: MOD_B, consumerModuleIds: [MOD_A], claim: aiClaim() });
      const entity = (name: string, to: string[] = []) => ({ name, storage: 'prisma', accessedByModuleIds: [MOD_B], relations: to.map((t) => ({ to: t, kind: 'one-to-many' })), claim: aiClaim() });
      const output = (overrides: Record<string, unknown> = {}) => ({
        apiEndpoints: [endpoint()],
        clientServerLinks: [{ clientModuleId: MOD_A, serverModuleId: MOD_B, mechanism: 'http', claim: aiClaim() }],
        dataEntities: [entity('User', ['Post']), entity('Post')],
        externalServices: [{ name: 'Stripe', purpose: aiClaim(), moduleIds: [MOD_B] }],
        ...overrides,
      });
      assert.ok(schema.safeParse(output()).success);
      assert.ok(issuePaths(schema.safeParse(output({ apiEndpoints: [endpoint('api/users')] }))).includes('apiEndpoints.0.path'));
      assert.ok(issuePaths(schema.safeParse(output({ apiEndpoints: [endpoint('/a b')] }))).includes('apiEndpoints.0.path'));
      assert.ok(issuePaths(schema.safeParse(output({ apiEndpoints: [endpoint('/x', 'FETCH')] }))).includes('apiEndpoints.0.method'));
      assert.ok(issuePaths(schema.safeParse(output({ apiEndpoints: [endpoint(), endpoint()] }))).includes('apiEndpoints'));
      assert.ok(issuePaths(schema.safeParse(output({ dataEntities: [entity('User', ['Ghost'])] }))).includes('dataEntities'));
      assert.ok(issuePaths(schema.safeParse(output({ dataEntities: [entity('drop table;')] }))).includes('dataEntities.0.name'));
      const noModules = createModelContracts({ excerptIds: ['E1'], moduleIds: [] }).relationships();
      const plain = { ...endpoint(), handlerModuleId: null, consumerModuleIds: [] };
      assert.ok(noModules.safeParse({ apiEndpoints: [plain], clientServerLinks: [], dataEntities: [], externalServices: [] }).success);
      assert.ok(!noModules.safeParse({ apiEndpoints: [endpoint()], clientServerLinks: [], dataEntities: [], externalServices: [] }).success);
    });

    test('validation verdicts: only supplied claim IDs, each once', () => {
      const schema = contracts().validation();
      const verdict = (claimId: string, value = 'supported') => ({ claimId, verdict: value, reason: 'Shown in E1.', suggestedCorrection: null });
      const out = (verdicts: unknown[], knowledgeGaps: unknown[] = []) => ({ verdicts, knowledgeGaps });
      assert.ok(schema.safeParse(out([verdict('overview.purpose')])).success);
      assert.ok(issuePaths(schema.safeParse(out([verdict('overview.goals.0')]))).includes('verdicts.0.claimId'));
      assert.ok(issuePaths(schema.safeParse(out([verdict('overview.purpose', 'maybe')]))).includes('verdicts.0.verdict'));
      assert.ok(issuePaths(schema.safeParse(out([verdict('overview.purpose'), verdict('overview.purpose')]))).includes('verdicts'));
      assert.ok(!schema.safeParse({ verdicts: [verdict('overview.purpose')] }).success, 'knowledgeGaps required');
      const gap = (relatedModuleIds: string[]) => ({ topic: 'Auth', description: 'Token refresh is not shown.', relatedModuleIds });
      assert.ok(schema.safeParse(out([verdict('overview.purpose')], [gap([])])).success);
      assert.ok(!schema.safeParse(out([verdict('overview.purpose')], [gap(['invented::module'])])).success, 'gap module IDs come from the scope');
    });
  });

  suite('stored contracts', () => {
    const evidence = (overrides: Record<string, unknown> = {}) => ({
      path: 'src/a.ts',
      startLine: 1,
      endLine: 2,
      source: 'source-excerpt',
      excerptId: 'E1',
      contentSha256: SHA,
      why: 'Defines it.',
      verification: 'verified',
      ...overrides,
    });
    const claim = (overrides: Record<string, unknown> = {}, validation: Record<string, unknown> = {}) => ({
      id: 'overview.purpose',
      statement: 'Does a thing.',
      kind: 'fact',
      evidence: [evidence()],
      validation: { deterministic: 'verified', ai: 'supported', modelConfidence: 'confirmed', finalConfidence: 'confirmed', notes: [], ...validation },
      ...overrides,
    });

    test('relative paths cannot escape the project', () => {
      for (const ok of ['src/a.ts', 'README.md', '.github/workflows/ci.yml', 'a/b..c/d']) {
        assert.ok(RelativePath.safeParse(ok).success, ok);
      }
      for (const bad of ['/etc/passwd', '../x', 'src/../../x', './a', 'a//b', 'a/', 'C:/x', 'c:x', 'a\\b', '', 'a\u0000b', 'x'.repeat(513)]) {
        assert.ok(!RelativePath.safeParse(bad).success, JSON.stringify(bad));
      }
      assert.ok(!EvidenceReference.safeParse(evidence({ path: '../secret' })).success);
    });

    test('evidence source and excerpt fields must agree', () => {
      assert.ok(EvidenceReference.safeParse(evidence()).success);
      assert.ok(EvidenceReference.safeParse(evidence({ source: 'deterministic-analysis', excerptId: null, contentSha256: null })).success);
      assert.ok(!EvidenceReference.safeParse(evidence({ excerptId: null })).success);
      assert.ok(!EvidenceReference.safeParse(evidence({ source: 'manifest' })).success);
      assert.ok(!EvidenceReference.safeParse(evidence({ contentSha256: 'abc' })).success);
    });

    test('claims: confidence is never upgraded and facts need verified evidence', () => {
      assert.ok(Claim.safeParse(claim()).success);
      assert.ok(Claim.safeParse(claim({ kind: 'inference' }, { modelConfidence: 'confirmed', finalConfidence: 'inferred' })).success);
      assert.ok(!Claim.safeParse(claim({}, { modelConfidence: 'inferred', finalConfidence: 'confirmed' })).success, 'upgrade');
      assert.ok(!Claim.safeParse(claim({ kind: 'inference' })).success, 'confirmed must be fact');
      assert.ok(!Claim.safeParse(claim({ kind: 'fact' }, { finalConfidence: 'inferred' })).success, 'inferred is not a fact');
      assert.ok(!Claim.safeParse(claim({ evidence: [evidence({ verification: 'partial' })] })).success, 'no verified evidence');
      assert.ok(!Claim.safeParse(claim({ id: 'Bad ID' })).success);
    });

    test('stored module IDs must be architecture IDs', () => {
      const module = { moduleId: MOD_A, responsibility: claim(), keyExcerpts: ['E1'], publicInterface: [], relationships: [] };
      assert.ok(ModuleUnderstanding.safeParse(module).success);
      assert.ok(!ModuleUnderstanding.safeParse({ ...module, moduleId: 'src/a' }).success);
    });

    test('source excerpts: line ranges, whole files, and metadata without content', () => {
      const excerpt = {
        id: 'E1',
        path: 'src/a.ts',
        moduleId: MOD_A,
        kind: 'source',
        language: 'typescript',
        startLine: 1,
        endLine: 10,
        totalLines: 10,
        wholeFile: true,
        reasons: ['entry-point'],
        content: 'export {}',
        redactions: 0,
        truncatedLines: 0,
        contentSha256: SHA,
        fileSha256: SHA,
        stages: ['overview'],
      };
      assert.ok(SourceExcerpt.safeParse(excerpt).success);
      assert.ok(!SourceExcerpt.safeParse({ ...excerpt, endLine: 11 }).success);
      assert.ok(!SourceExcerpt.safeParse({ ...excerpt, startLine: 2 }).success, 'whole file must start at 1');
      assert.ok(!SourceExcerpt.safeParse({ ...excerpt, path: '/abs/a.ts' }).success);
      assert.ok(!SourceExcerpt.safeParse({ ...excerpt, stages: ['validation'] }).success, 'validation re-uses cited excerpts');
      assert.ok(!SourceExcerpt.safeParse({ ...excerpt, stages: ['overview', 'overview'] }).success);
      const { content: _c, ...metadata } = excerpt;
      assert.ok(SourceExcerptMetadata.safeParse(metadata).success);
      assert.ok(!SourceExcerptMetadata.safeParse(excerpt).success, 'stored metadata must not contain source text');
    });

    test('result status must match the stage outcomes', () => {
      const notRun = (stage: string) => ({ stage, status: 'not-run', data: null, error: null, attempts: 0, excerptIdsSent: [], usage: null, elapsedMs: 0, attemptLog: [] as unknown[] });
      const attempt = {
        attempt: 1,
        schemaForm: 'standard',
        outcome: 'timeout',
        reason: null,
        httpStatus: null,
        providerStatus: null,
        providerMessage: null,
        model: 'test-model',
        finishReason: null,
        excerptCharacters: 10,
        requestCharacters: 100,
        schemaCharacters: 50,
        estimatedInputTokens: 25,
        durationMs: 5,
      };
      const failed = (stage: string) => ({
        ...notRun(stage),
        status: 'failed',
        attempts: 1,
        excerptIdsSent: ['E1'],
        error: { code: 'timeout', reason: null, message: 'Timed out.', diagnostics: 'category=timeout' },
        attemptLog: [attempt],
      });
      const result = (stages: Record<string, unknown>, status: string, provider: unknown = { id: 'gemini', model: 'test-model' }) => ({
        schemaVersion: 1,
        runId: 'run-12345678',
        generatedAt: '2026-01-01T00:00:00Z',
        generator: { extensionVersion: '0.0.1', promptVersion: 'p1', contractVersion: 1 },
        provider,
        status,
        project: { rootName: 'demo', identityKey: null },
        deterministic: {
          scan: { filesListed: 1, truncated: false, scannedAt: '2026-01-01T00:00:00Z' },
          technologies: [],
          architecture: { modules: 0, entryPoints: 0, moduleEdges: 0, truncated: false },
        },
        stages: { ...Object.fromEntries(STAGE_ORDER.map((s) => [s, notRun(s)])), ...stages },
        context: { filesRead: 0, filesSent: 0, charactersSent: 0, uniqueCharactersSent: 0, requestCharactersSent: 0, characterBudget: 1000, redactions: 0, excerpts: [] },
        usage: { requests: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0 },
        warnings: [],
      });
      assert.ok(ProjectUnderstandingResult.safeParse(result({ overview: failed('overview') }, 'failed')).success);
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: failed('overview') }, 'complete')).success);
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: failed('overview') }, 'failed', null)).success, 'provider required');
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: { ...failed('overview'), error: null } }, 'failed')).success, 'failed needs error');
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: { ...notRun('overview'), attempts: 1 } }, 'failed')).success, 'not-run sent nothing');
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: { ...notRun('modules') } }, 'failed')).success, 'stage name mismatch');
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: { ...failed('overview'), status: 'succeeded', error: null } }, 'partial')).success, 'succeeded needs data');
      assert.ok(ProjectUnderstandingResult.safeParse(result({ overview: { ...failed('overview'), status: 'cancelled' } }, 'cancelled')).success);
      assert.ok(!ProjectUnderstandingResult.safeParse(result({ overview: { ...failed('overview'), attemptLog: [] } }, 'failed')).success, 'one log entry per attempt');
      const overBudget = { ...result({ overview: failed('overview') }, 'failed') } as Record<string, unknown> & { context: Record<string, unknown> };
      overBudget.context = { ...overBudget.context, charactersSent: 1001 };
      assert.ok(!ProjectUnderstandingResult.safeParse(overBudget).success, 'transmitted characters cannot exceed the budget');
    });
  });

  test('model-output contracts never ask the model for file paths or project identity', () => {
    const c = contracts();
    const keys = (node: unknown, out = new Set<string>()): Set<string> => {
      if (node && typeof node === 'object') {
        const props = (node as { properties?: Record<string, unknown> }).properties;
        Object.keys(props ?? {}).forEach((k) => out.add(k));
        Object.values(node).forEach((v) => keys(v, out));
      }
      return out;
    };
    const forbidden = ['file', 'filePath', 'filename', 'projectId', 'identityKey', 'rootName', 'contentSha256', 'sha256', 'absolutePath'];
    for (const [stage, schema] of Object.entries({ overview: c.overview(), modules: c.modules(), features: c.features(), workflows: c.workflows(), relationships: c.relationships(), validation: c.validation() })) {
      const found = keys(schema.toJSONSchema());
      assert.deepStrictEqual(forbidden.filter((k) => found.has(k)), [], stage);
      // The only "path" is an HTTP route (validated to start with "/").
      assert.strictEqual(found.has('path'), stage === 'relationships', stage);
    }
  });
});
