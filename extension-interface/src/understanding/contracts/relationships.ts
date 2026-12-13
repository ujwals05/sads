import { z } from 'zod';

import { Claim, aiClaim } from './common';
import { ModuleId, idList, idOf, line, optionalIdOf, unique, type NormalizedScope } from './primitives';

export const HttpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'ALL', 'UNKNOWN']);
export const ClientServerMechanism = z.enum(['http', 'websocket', 'vscode-webview-message', 'ipc', 'other']);
export const DataStorage = z.enum(['prisma', 'sql', 'mongodb', 'other']);
export const EntityRelationKind = z.enum(['one-to-one', 'one-to-many', 'many-to-many', 'reference', 'unknown']);

/** Endpoint path as written in code: starts with "/", no spaces or control characters. */
const EndpointPath = line(200).refine((p) => p.startsWith('/') && !/\s/.test(p), { message: 'must be a route path starting with "/"' });
const EntityName = line(80).refine((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n), { message: 'must be an identifier' });

function relationsPointToKnownEntities(entities: ReadonlyArray<{ name: string; relations: ReadonlyArray<{ to: string }> }>): boolean {
  const names = new Set(entities.map((e) => e.name));
  return entities.every((e) => e.relations.every((r) => names.has(r.to)));
}

/** Stage 5 model output. Modules are optional (projects without detected modules still get endpoints/entities). */
export function aiTechnicalRelationships(scope: NormalizedScope) {
  const claim = aiClaim(scope);
  const hasModules = scope.moduleIds.length > 0;
  const moduleRef = hasModules ? idOf(scope.moduleIds, 'module IDs') : null;
  const entity = z.strictObject({
    name: EntityName,
    storage: DataStorage,
    accessedByModuleIds: idList(scope.moduleIds, 10),
    relations: z.array(z.strictObject({ to: EntityName, kind: EntityRelationKind })).max(10),
    claim,
  });
  return z
    .strictObject({
      apiEndpoints: z
        .array(
          z.strictObject({
            method: HttpMethod,
            path: EndpointPath,
            handlerModuleId: optionalIdOf(scope.moduleIds),
            consumerModuleIds: idList(scope.moduleIds, 10),
            claim,
          }),
        )
        .max(80),
      clientServerLinks: moduleRef
        ? z.array(z.strictObject({ clientModuleId: moduleRef, serverModuleId: moduleRef, mechanism: ClientServerMechanism, claim })).max(20)
        : z.array(z.strictObject({ mechanism: ClientServerMechanism })).max(0),
      dataEntities: z.array(entity).max(40),
      externalServices: z.array(z.strictObject({ name: line(80), purpose: claim, moduleIds: idList(scope.moduleIds, 8) })).max(15),
    })
    .refine((out) => unique(out.dataEntities.map((e) => e.name)), { message: 'entity names must be unique', path: ['dataEntities'] })
    .refine((out) => relationsPointToKnownEntities(out.dataEntities), { message: 'relations must point to listed entities', path: ['dataEntities'] })
    .refine((out) => unique(out.apiEndpoints.map((e) => `${e.method} ${e.path}`)), { message: 'endpoints must be unique', path: ['apiEndpoints'] });
}
export type AiTechnicalRelationships = z.infer<ReturnType<typeof aiTechnicalRelationships>>;

export const TechnicalRelationships = z
  .strictObject({
    apiEndpoints: z
      .array(
        z.strictObject({
          method: HttpMethod,
          path: EndpointPath,
          handlerModuleId: ModuleId.nullable(),
          consumerModuleIds: z.array(ModuleId).max(10),
          /** The path appears in a route-layer excerpt. */
          matchesRouteEvidence: z.boolean(),
          claim: Claim,
        }),
      )
      .max(80),
    clientServerLinks: z.array(z.strictObject({ clientModuleId: ModuleId, serverModuleId: ModuleId, mechanism: ClientServerMechanism, claim: Claim })).max(20),
    dataEntities: z
      .array(
        z.strictObject({
          name: EntityName,
          storage: DataStorage,
          accessedByModuleIds: z.array(ModuleId).max(10),
          relations: z.array(z.strictObject({ to: EntityName, kind: EntityRelationKind })).max(10),
          claim: Claim,
        }),
      )
      .max(40),
    externalServices: z.array(z.strictObject({ name: line(80), purpose: Claim, moduleIds: z.array(ModuleId).max(8) })).max(15),
  })
  .refine((out) => relationsPointToKnownEntities(out.dataEntities), { message: 'relations must point to listed entities', path: ['dataEntities'] });
export type TechnicalRelationships = z.infer<typeof TechnicalRelationships>;
