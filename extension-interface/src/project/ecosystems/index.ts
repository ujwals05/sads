import { nodeDetector } from './nodeDetector';
import type { EcosystemDetector } from './types';

/** Detectors are tried in order; the first match wins. */
export const ECOSYSTEM_DETECTORS: readonly EcosystemDetector[] = [nodeDetector];

export type { EcosystemDetection, EcosystemDetector, ProjectFiles } from './types';
