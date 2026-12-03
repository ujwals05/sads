import { z } from "zod";

const uuidSchema = z.string().uuid();

const noNullByte = (value: string) => !value.includes("\0");

// A URL-safe path segment ("." / ".." are rejected separately).
const SEGMENT = "[A-Za-z0-9._~%-]+";

/**
 * GIT_REMOTE keys: "git:<host>[:port]/<repo path>[#<sub/dir>]", produced by
 * the extension from a normalised, credential-free remote URL. Host and repo
 * path are lower-case so every clone of a repository maps to the same key.
 */
const GIT_KEY_PATTERN = new RegExp(
  `^git:[a-z0-9.-]+(?::\\d{1,5})?(?:/${SEGMENT})+(?:#${SEGMENT}(?:/${SEGMENT})*)?$`,
);

/** LOCAL keys: "local:<uuid>" generated once for a folder without a remote. */
const LOCAL_KEY_PATTERN =
  /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hasDotSegment = (key: string) =>
  key
    .replace(/^git:/, "")
    .split(/[/#]/)
    .some((segment) => segment === "." || segment === "..");

export const PROJECT_IDENTITY_SOURCES = ["GIT_REMOTE", "LOCAL"] as const;

export const identityKeySchema = z
  .string()
  .trim()
  .min(1, "Project identity is required.")
  .max(512, "Project identity is too long.")
  .refine(
    (key) =>
      (GIT_KEY_PATTERN.test(key) && !hasDotSegment(key)) ||
      LOCAL_KEY_PATTERN.test(key),
    "Project identity is not in a recognised format.",
  );

const nameSchema = z
  .string()
  .trim()
  .min(1, "Project name is required.")
  .max(100, "Project name must not exceed 100 characters.")
  .refine(noNullByte, "Project name contains an invalid character.");

const tokenSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "Invalid identifier.");

const languageSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9+#. -]{0,39}$/, "Invalid language.");

/** Relative file path inside the project, e.g. "package.json" or "apps/web/package.json". */
const relativeFileSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/, "Invalid file name.")
  .refine(
    (path) => !path.split("/").some((s) => s === "." || s === ".."),
    "Invalid file name.",
  );

const fileListSchema = z.array(relativeFileSchema).max(20).default([]);

// `.strict()` keeps server-controlled fields (createdById, repositoryUrl,
// workspaceId) out of the client's reach.
export const registerProjectSchema = z
  .object({
    name: nameSchema,
    identityKey: identityKeySchema,
    identitySource: z.enum(PROJECT_IDENTITY_SOURCES),
    ecosystem: tokenSchema,
    language: languageSchema.nullable().optional(),
    packageManager: tokenSchema.nullable().optional(),
    manifestFiles: fileListSchema,
    lockfiles: fileListSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.identitySource === "GIT_REMOTE"
        ? value.identityKey.startsWith("git:")
        : value.identityKey.startsWith("local:"),
    { message: "Identity source does not match the identity key.", path: ["identitySource"] },
  );

export const projectWorkspaceParamsSchema = z.object({
  workspaceId: uuidSchema,
});

export const projectParamsSchema = z.object({
  workspaceId: uuidSchema,
  projectId: uuidSchema,
});

export const listProjectsQuerySchema = z.object({
  identityKey: identityKeySchema.optional(),
});

export type RegisterProjectInput = z.infer<typeof registerProjectSchema>;
