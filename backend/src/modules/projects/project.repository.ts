import { prisma } from "../../db/prisma.js";

const projectSelect = {
  id: true,
  workspaceId: true,
  name: true,
  identityKey: true,
  identitySource: true,
  repositoryUrl: true,
  ecosystem: true,
  language: true,
  packageManager: true,
  manifestFiles: true,
  lockfiles: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: { id: true, email: true } },
} as const;

export interface CreateProjectData {
  workspaceId: string;
  createdById: string;
  name: string;
  identityKey: string;
  identitySource: "GIT_REMOTE" | "LOCAL";
  repositoryUrl: string | null;
  ecosystem: string;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
}

export const projectRepository = {
  listForWorkspace(workspaceId: string, identityKey?: string) {
    return prisma.project.findMany({
      where: { workspaceId, ...(identityKey ? { identityKey } : {}) },
      select: projectSelect,
      orderBy: { updatedAt: "desc" },
    });
  },

  findById(projectId: string) {
    return prisma.project.findUnique({
      where: { id: projectId },
      select: projectSelect,
    });
  },

  findByIdentity(workspaceId: string, identityKey: string) {
    return prisma.project.findUnique({
      where: { workspaceId_identityKey: { workspaceId, identityKey } },
      select: projectSelect,
    });
  },

  create(data: CreateProjectData) {
    return prisma.project.create({ data, select: projectSelect });
  },
};
