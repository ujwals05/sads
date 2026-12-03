import { Prisma } from "../../generated/prisma/client.js";
import { ServiceError } from "../../utils/http.js";
import { requireMembership } from "../workspaces/workspace.service.js";
import { projectRepository } from "./project.repository.js";
import type { RegisterProjectInput } from "./project.validation.js";

const projectNotFound = () =>
  new ServiceError("PROJECT_NOT_FOUND", "Project not found.", 404);

const alreadyRegistered = () =>
  new ServiceError(
    "PROJECT_ALREADY_REGISTERED",
    "This project is already registered in the workspace.",
    409,
  );

function isPrismaError(error: unknown, code: string): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

/**
 * Credential-free https URL for display, derived server-side from the
 * identity key so clients cannot store arbitrary links.
 */
export function repositoryUrlFromIdentity(identityKey: string): string | null {
  if (!identityKey.startsWith("git:")) return null;
  const location = identityKey.slice("git:".length).split("#")[0];
  return `https://${location}`;
}

export const projectService = {
  async list(workspaceId: string, userId: string, identityKey?: string) {
    // Membership is always checked server-side; the workspace ID from the
    // client is never trusted on its own.
    await requireMembership(workspaceId, userId);
    return projectRepository.listForWorkspace(workspaceId, identityKey);
  },

  async get(workspaceId: string, projectId: string, userId: string) {
    await requireMembership(workspaceId, userId);
    const project = await projectRepository.findById(projectId);
    // A project from another workspace is reported as not found.
    if (!project || project.workspaceId !== workspaceId) throw projectNotFound();
    return project;
  },

  /** Any workspace member may register a project. */
  async register(workspaceId: string, userId: string, input: RegisterProjectInput) {
    await requireMembership(workspaceId, userId);

    const existing = await projectRepository.findByIdentity(
      workspaceId,
      input.identityKey,
    );
    if (existing) throw alreadyRegistered();

    try {
      return await projectRepository.create({
        workspaceId,
        createdById: userId,
        name: input.name,
        identityKey: input.identityKey,
        identitySource: input.identitySource,
        repositoryUrl: repositoryUrlFromIdentity(input.identityKey),
        ecosystem: input.ecosystem,
        language: input.language ?? null,
        packageManager: input.packageManager ?? null,
        manifestFiles: input.manifestFiles,
        lockfiles: input.lockfiles,
      });
    } catch (error) {
      // Concurrent registration of the same identity: the unique index wins.
      if (isPrismaError(error, "P2002")) throw alreadyRegistered();
      // Workspace deleted between the membership check and the insert.
      if (isPrismaError(error, "P2003")) {
        throw new ServiceError("WORKSPACE_NOT_FOUND", "Workspace not found.", 404);
      }
      throw error;
    }
  },
};
