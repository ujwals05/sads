/**
 * Files and directories that may hold secrets. They are omitted from scan
 * output entirely (only a count is kept) and are never opened. This is a
 * second line of defence: the scanner only ever reads an allow-list of
 * manifests (package.json, tsconfig*.json, .gitignore) in the first place.
 */

/** Committed templates that hold placeholder values; listed by name, never read. */
const ENV_TEMPLATE_PATTERN = /^\.env\.(example|sample|template|dist|defaults)$/i;

const SENSITIVE_FILE_NAMES = new Set(
  [
    '.envrc',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.pypirc',
    '.netrc',
    '_netrc',
    '.pgpass',
    '.git-credentials',
    '.htpasswd',
    '.vault-token',
    '.boto',
    '.s3cfg',
    'credentials',
    'kubeconfig',
    'auth.json',
  ].map((name) => name.toLowerCase()),
);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env$/i,
  /^\.env\./i,
  /\.env$/i,
  // Private keys, keystores and certificate bundles with private material.
  /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|gpg|pgp|kdbx|asc)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  // Credential / secret files by naming convention.
  /^credentials?([._-].*)?\.(json|ya?ml|xml|ini|txt|toml|properties)$/i,
  /^service[-_]?account.*\.json$/i,
  /^secrets?(\.[a-z0-9_-]+)?\.(json|ya?ml|toml|ini|txt|env|properties|xml)$/i,
  /^secrets?$/i,
  /\.secrets?$/i,
  /^terraform\.tfstate/i,
  /\.tfvars(\.json)?$/i,
];

/** Directories that hold credentials (never descended into). */
const SENSITIVE_DIRECTORY_NAMES = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.gcloud',
  '.docker',
  '.kube',
  'secrets',
  '.secrets',
]);

export function isEnvTemplate(name: string): boolean {
  return ENV_TEMPLATE_PATTERN.test(name);
}

export function isSensitiveFileName(name: string): boolean {
  if (isEnvTemplate(name)) {
    return false;
  }
  if (SENSITIVE_FILE_NAMES.has(name.toLowerCase())) {
    return true;
  }
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

export function isSensitiveDirectoryName(name: string): boolean {
  return SENSITIVE_DIRECTORY_NAMES.has(name.toLowerCase());
}
