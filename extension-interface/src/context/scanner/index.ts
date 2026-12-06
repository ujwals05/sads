export { scanProject } from './projectScanner';
export { ProjectScanError, ScanCancelledError, type ProjectScanErrorCode } from './errors';
export { resolveRegisteredProjectRoot, type RegisteredProjectRoot } from './registeredProject';
export { DEFAULT_SCAN_LIMITS, normalizeLimits } from './limits';
export { DEFAULT_EXCLUDED_DIRECTORIES } from './ignoreRules';
export { formatScanSummary } from './summary';
export type * from './types';
export { readSmallTextFile, SCANNER_READABLE_FILES } from './safeRead';
export { isSensitiveDirectoryName, isSensitiveFileName } from './sensitiveFiles';
