import type { SourceAnalysis } from './sourceAnalysis';
import type { ArchitecturalLayer, Evidence, LayerFinding } from './types';

/** What the layer classifier knows about one analysed file. */
export interface LayerInput {
  path: string;
  extension: string;
  /** null for schema files (.prisma/.sql). */
  analysis: SourceAnalysis | null;
  schemaKind: 'prisma-schema' | 'sql-schema' | null;
  /** External package roots imported by the file. */
  packages: ReadonlySet<string>;
  /** Project files imported (runtime and type-only). */
  imports: readonly string[];
  importedBy: readonly string[];
  /** Next.js detected in the file's subproject. */
  nextjs: boolean;
  /** Imports a project file that constructs a database client. */
  importsDatabaseClient: boolean;
  /** Imports a project file that creates a server app (express(), new Hono(), ...). */
  importsServerApp: boolean;
}

const HTTP_FRAMEWORKS = ['express', 'fastify', 'koa', '@koa/router', 'koa-router', 'hono', '@hapi/hapi'];
const DATA_PACKAGES = ['@prisma/client', 'mongoose', 'pg', 'mysql2', 'mysql', 'sqlite3', 'better-sqlite3', 'knex', 'drizzle-orm', 'typeorm', 'sequelize', 'mongodb', '@supabase/supabase-js', 'redis', 'ioredis'];
const VALIDATION_PACKAGES = ['zod', 'joi', 'yup', 'class-validator', 'valibot'];
const HTTP_CLIENTS = ['axios', 'ky', 'ofetch', 'got', 'node-fetch', 'undici'];
const ROUTER_PACKAGES = ['react-router', 'react-router-dom', '@tanstack/react-router'];

/**
 * Filename/directory hints. These are never sufficient on their own: they
 * only turn relationship evidence into an "inferred" finding.
 */
const NAME_HINTS: ReadonlyArray<[RegExp, ArchitecturalLayer]> = [
  [/(^|[./])(routes?|router)(\.|\/)|\/(routes|routers)\//i, 'route'],
  [/(^|[./])controllers?(\.|\/)|\/controllers\//i, 'controller'],
  [/(^|[./])services?(\.|\/)|\/services\//i, 'service'],
  [/(^|[./])(repository|repositories|repo|dao)(\.|\/)/i, 'repository'],
  [/(^|[./])(models?|entity|entities)(\.|\/)/i, 'model'],
  [/(^|[./])middlewares?(\.|\/)/i, 'middleware'],
  [/(^|[./])(validation|validators?|schemas?)(\.|\/)/i, 'validation'],
  [/\/(pages|views|screens|routes)\/[^/]+\.[jt]sx$/i, 'page'],
];

function nameHints(path: string): Set<ArchitecturalLayer> {
  const hints = new Set<ArchitecturalLayer>();
  const normalized = `/${path}`;
  for (const [pattern, layer] of NAME_HINTS) {
    if (pattern.test(normalized)) {
      hints.add(layer);
    }
  }
  return hints;
}

function usesAny(input: LayerInput, names: readonly string[]): string | null {
  return names.find((name) => input.packages.has(name)) ?? null;
}

const isPascal = (name: string) => /^[A-Z][A-Za-z0-9]*$/.test(name);

class FindingSet {
  readonly findings = new Map<ArchitecturalLayer, LayerFinding>();

  constructor(private readonly file: string) {}

  add(layer: ArchitecturalLayer, confidence: LayerFinding['confidence'], evidence: Evidence[]): void {
    const existing = this.findings.get(layer);
    if (existing) {
      if (confidence === 'confirmed') {
        existing.confidence = 'confirmed';
      }
      existing.evidence.push(...evidence);
      return;
    }
    this.findings.set(layer, { file: this.file, layer, confidence, evidence });
  }

  has(layer: ArchitecturalLayer): boolean {
    return this.findings.has(layer);
  }
}

/** Phase 1: layers proven by the file's own content, imports and exports. */
function contentLayers(input: LayerInput): FindingSet {
  const set = new FindingSet(input.path);
  const file = input.path;

  if (input.schemaKind) {
    set.add('schema', 'confirmed', [
      {
        kind: 'content',
        file,
        detail: input.schemaKind === 'prisma-schema' ? 'Prisma schema with model/datasource blocks' : 'SQL CREATE/ALTER TABLE statements',
      },
    ]);
    return set;
  }
  const a = input.analysis;
  if (!a) {
    return set;
  }
  const s = a.signals;
  const exportsRuntime = a.exports.filter((e) => !e.typeOnly);

  // Routes: path registrations such as router.get('/x', handler) in code that
  // uses a server framework (import, Router() or app creation).
  const framework = usesAny(input, HTTP_FRAMEWORKS);
  if (s.routeRegistrations > 0 && (framework || s.routerCreations > 0 || s.appCreations > 0)) {
    set.add('route', 'confirmed', [
      { kind: 'content', file, line: s.routeRegistrationLine ?? undefined, detail: `registers ${s.routeRegistrations} HTTP route(s)` },
      framework
        ? { kind: 'import', file, detail: `imports ${framework}` }
        : { kind: 'content', file, detail: 'creates a router/app instance' },
    ]);
  }
  if (input.nextjs && s.httpMethodExports > 0 && /(^|\/)app\/(.+\/)?route\.[jt]sx?$/.test(file)) {
    set.add('route', 'confirmed', [{ kind: 'export', file, detail: 'Next.js route handler exports (GET/POST/...)' }]);
  }

  // Middleware: (req, res, next) handlers that pass control on with a bare next(),
  // or (err, req, res, next) error handlers. Controllers that only call next(err) are not middleware.
  const isMiddleware = (s.middlewareHandlers > 0 && s.nextPassCalls > 0) || s.errorHandlers > 0;
  if (isMiddleware) {
    set.add('middleware', 'confirmed', [
      {
        kind: 'content',
        file,
        line: s.requestHandlerLine ?? undefined,
        detail: s.errorHandlers > 0 ? 'defines an (err, req, res, next) error handler' : 'defines (req, res, next) handlers that call next()',
      },
    ]);
  }

  // Controllers: non-error request handlers that write responses and do not register routes.
  // Pure middleware files (all handlers take next and pass it on) are excluded.
  const responseHandlers = s.plainHandlers + (s.nextPassCalls > 0 ? 0 : s.middlewareHandlers);
  if (responseHandlers > 0 && s.responseCalls > 0 && s.routeRegistrations === 0) {
    set.add('controller', 'confirmed', [
      {
        kind: 'content',
        file,
        line: s.requestHandlerLine ?? undefined,
        detail: `${responseHandlers} request handler(s) writing responses (${s.responseCalls} res.* calls)`,
      },
    ]);
  }
  if (s.decorators.includes('Controller')) {
    set.add('controller', 'confirmed', [{ kind: 'content', file, detail: '@Controller decorator' }]);
  }

  // Data access: query calls on a client from a data package or a project database module.
  const dataSource = usesAny(input, DATA_PACKAGES) ?? (input.importsDatabaseClient ? 'project database client' : null);
  if (s.dataAccessCalls > 0 && s.requestHandlers === 0 && dataSource) {
    set.add('repository', 'confirmed', [
      { kind: 'content', file, line: s.dataAccessLine ?? undefined, detail: `${s.dataAccessCalls} database query call(s)` },
      { kind: 'import', file, detail: `uses ${dataSource}` },
    ]);
  }
  if (s.dbClientConstructions.length > 0) {
    set.add('database', 'confirmed', [
      {
        kind: 'content',
        file,
        line: s.dbClientLine ?? undefined,
        detail: `creates a database client (${[...new Set(s.dbClientConstructions)].join(', ')})`,
      },
    ]);
  }
  if (s.modelDefinitions > 0) {
    set.add('model', 'confirmed', [{ kind: 'content', file, detail: `${s.modelDefinitions} model/entity definition(s)` }]);
  } else if (a.generated && a.exports.some((e) => /Model$/.test(e.name))) {
    set.add('model', 'confirmed', [{ kind: 'export', file, detail: 'generated ORM model types' }]);
  }
  const validator = usesAny(input, VALIDATION_PACKAGES);
  if (s.schemaBuilders > 0 && validator) {
    set.add('validation', 'confirmed', [
      { kind: 'content', file, detail: `${s.schemaBuilders} ${validator} schema builder call(s)` },
    ]);
  }

  // Frontend
  const componentExports = a.exports.filter(
    (e) => !e.typeOnly && (isPascal(e.name) || (e.kind === 'default' && e.name === 'default')),
  );
  if (s.jsxElements > 0 && componentExports.length > 0) {
    set.add('component', 'confirmed', [
      {
        kind: 'content',
        file,
        detail: `renders JSX (${s.jsxElements} element(s)); exports ${componentExports.map((e) => e.name).slice(0, 3).join(', ')}`,
      },
    ]);
  }
  const hookExports = exportsRuntime.filter((e) => /^use[A-Z]/.test(e.name));
  if (hookExports.length > 0 && (s.reactHookCalls > 0 || usesAny(input, ['react']))) {
    set.add('hook', 'confirmed', [
      { kind: 'export', file, detail: `exports hook(s) ${hookExports.map((e) => e.name).slice(0, 3).join(', ')}` },
      ...(s.reactHookCalls > 0 ? [{ kind: 'content' as const, file, detail: `${s.reactHookCalls} React hook call(s)` }] : []),
    ]);
  }

  // Bootstrap
  if (s.serverListenLine !== null && (framework || usesAny(input, ['http', 'https']) || s.appCreations > 0 || input.importsServerApp)) {
    set.add('bootstrap', 'confirmed', [{ kind: 'content', file, line: s.serverListenLine, detail: 'starts an HTTP server (listen/createServer)' }]);
  }
  if (s.renderRootLine !== null) {
    set.add('bootstrap', 'confirmed', [{ kind: 'content', file, line: s.renderRootLine, detail: 'mounts the UI root (createRoot/render)' }]);
  }
  if (input.packages.has('vscode') && a.exports.some((e) => e.name === 'activate' && e.kind === 'function')) {
    set.add('bootstrap', 'confirmed', [{ kind: 'export', file, detail: 'VS Code extension activate() export' }]);
  }

  if (s.testCalls > 0) {
    set.add('test', 'confirmed', [{ kind: 'content', file, detail: `${s.testCalls} test/suite declaration(s)` }]);
  }

  const strongServerLayer = ['route', 'controller', 'repository', 'middleware', 'test'].some((l) =>
    set.has(l as ArchitecturalLayer),
  );
  if (s.envReads > 0 && exportsRuntime.length > 0 && !strongServerLayer && !set.has('bootstrap')) {
    set.add('config', 'confirmed', [{ kind: 'content', file, detail: `reads environment variables (${s.envReads}x) and exports values` }]);
  }

  const httpClient = usesAny(input, HTTP_CLIENTS);
  if ((httpClient || s.fetchCalls > 0) && exportsRuntime.length > 0 && !strongServerLayer && !set.has('component')) {
    set.add('api-client', 'confirmed', [
      { kind: httpClient ? 'import' : 'content', file, detail: httpClient ? `imports ${httpClient}` : `${s.fetchCalls} fetch() call(s)` },
    ]);
  }

  if (a.exports.length > 0 && a.exports.every((e) => e.typeOnly) && s.jsxElements === 0) {
    set.add('type-definitions', 'confirmed', [{ kind: 'export', file, detail: `exports only types (${a.exports.length})` }]);
  }
  return set;
}

/**
 * Classify every file. Phase 1 uses each file's own content; phase 2 adds
 * relationship-based layers (services, pages, and name-hinted inferences)
 * using the phase-1 layers of importers and imports.
 */
export function classifyLayers(inputs: readonly LayerInput[]): Map<string, LayerFinding[]> {
  const phase1 = new Map<string, FindingSet>();
  for (const input of inputs) {
    phase1.set(input.path, contentLayers(input));
  }
  const has = (file: string, layers: ArchitecturalLayer[]) => layers.some((l) => phase1.get(file)?.has(l));
  const byPath = new Map(inputs.map((input) => [input.path, input]));

  for (const input of inputs) {
    const set = phase1.get(input.path)!;
    const a = input.analysis;
    if (!a) {
      continue;
    }
    const hints = nameHints(input.path);
    const file = input.path;
    const runtimeExports = a.exports.filter((e) => !e.typeOnly);
    const handlerImporters = input.importedBy.filter((f) => has(f, ['controller', 'route']));
    const dataImports = input.imports.filter((f) => has(f, ['repository', 'database', 'model']));
    const dataPackage = usesAny(input, DATA_PACKAGES);

    // Services: business logic between handlers and data access.
    const excluded = ['route', 'controller', 'middleware', 'test', 'component', 'hook', 'repository', 'database', 'bootstrap'] as const;
    if (runtimeExports.length > 0 && !excluded.some((l) => set.has(l))) {
      const evidence: Evidence[] = [];
      if (handlerImporters.length > 0) {
        evidence.push({ kind: 'relationship', file, detail: `imported by handler(s) ${handlerImporters.slice(0, 3).join(', ')}` });
      }
      if (dataImports.length > 0) {
        evidence.push({ kind: 'relationship', file, detail: `imports data access ${dataImports.slice(0, 3).join(', ')}` });
      } else if (dataPackage) {
        evidence.push({ kind: 'import', file, detail: `imports ${dataPackage}` });
      }
      const usesData = dataImports.length > 0 || dataPackage !== null;
      if (a.signals.decorators.includes('Injectable')) {
        set.add('service', 'confirmed', [{ kind: 'content', file, detail: '@Injectable decorator' }, ...evidence]);
      } else if (handlerImporters.length > 0 && usesData) {
        set.add('service', 'confirmed', evidence);
      } else if ((handlerImporters.length > 0 || usesData) && hints.has('service')) {
        set.add('service', 'inferred', [...evidence, { kind: 'name-hint', file, detail: 'file/directory name suggests a service' }]);
      }
    }

    // Pages: components with routing evidence.
    if (set.has('component')) {
      if (input.nextjs && /(^|\/)(src\/)?(app\/(.+\/)?(page|layout)|pages\/(?!_document)[^.]+)\.[jt]sx$/.test(file)) {
        set.add('page', 'confirmed', [{ kind: 'convention', file, detail: 'Next.js page/layout file (framework detected)' }]);
      } else {
        const routers = input.importedBy.filter((importer) => {
          const importerInput = byPath.get(importer);
          return importerInput ? usesAny(importerInput, ROUTER_PACKAGES) !== null : false;
        });
        if (routers.length > 0) {
          set.add('page', 'confirmed', [{ kind: 'relationship', file, detail: `imported by router configuration ${routers.slice(0, 2).join(', ')}` }]);
        } else if (hints.has('page')) {
          set.add('page', 'inferred', [{ kind: 'name-hint', file, detail: 'component in a pages/views/screens directory' }]);
        }
      }
    }

    // Name hints corroborated by relationships (never by name alone).
    if (hints.has('controller') && !set.has('controller') && input.importedBy.some((f) => has(f, ['route']))) {
      set.add('controller', 'inferred', [
        { kind: 'relationship', file, detail: 'imported by a route file' },
        { kind: 'name-hint', file, detail: 'file/directory name suggests a controller' },
      ]);
    }
    if (hints.has('route') && !set.has('route') && input.imports.some((f) => has(f, ['controller']))) {
      set.add('route', 'inferred', [
        { kind: 'relationship', file, detail: 'imports a controller' },
        { kind: 'name-hint', file, detail: 'file/directory name suggests routes' },
      ]);
    }
    if (hints.has('repository') && !set.has('repository') && (dataImports.length > 0 || dataPackage)) {
      set.add('repository', 'inferred', [
        { kind: 'relationship', file, detail: dataImports.length > 0 ? `imports ${dataImports[0]}` : `imports ${dataPackage}` },
        { kind: 'name-hint', file, detail: 'file/directory name suggests a repository' },
      ]);
    }
    if (hints.has('validation') && !set.has('validation') && usesAny(input, VALIDATION_PACKAGES)) {
      set.add('validation', 'inferred', [
        { kind: 'import', file, detail: `imports ${usesAny(input, VALIDATION_PACKAGES)}` },
        { kind: 'name-hint', file, detail: 'file/directory name suggests validation' },
      ]);
    }
  }

  const result = new Map<string, LayerFinding[]>();
  for (const [file, set] of phase1) {
    result.set(file, [...set.findings.values()]);
  }
  return result;
}
