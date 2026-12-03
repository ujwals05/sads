-- Workspace projects: a workspace owns many logical projects. Local checkout
-- paths are never stored here (they live in each developer's VS Code storage).
-- Purely additive: no existing table or column is changed.

-- CreateEnum
CREATE TYPE "ProjectIdentitySource" AS ENUM ('GIT_REMOTE', 'LOCAL');

-- CreateTable
CREATE TABLE "Project" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "identityKey" TEXT NOT NULL,
    "identitySource" "ProjectIdentitySource" NOT NULL,
    "repositoryUrl" TEXT,
    "ecosystem" TEXT NOT NULL,
    "language" TEXT,
    "packageManager" TEXT,
    "manifestFiles" TEXT[],
    "lockfiles" TEXT[],
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Project_workspaceId_updatedAt_idx" ON "Project"("workspaceId", "updatedAt");

-- CreateIndex
CREATE INDEX "Project_createdById_idx" ON "Project"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "Project_workspaceId_identityKey_key" ON "Project"("workspaceId", "identityKey");

-- AddForeignKey
ALTER TABLE "Project" ADD CONSTRAINT "Project_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Project" ADD CONSTRAINT "Project_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

