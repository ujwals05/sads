import type { ScanLimits } from './types';

export const DEFAULT_SCAN_LIMITS: Readonly<ScanLimits> = Object.freeze({
  maxDepth: 12,
  maxFiles: 5000,
  maxDirectories: 2000,
  maxFileSizeBytes: 1024 * 1024,
});

/** Upper bounds so a misconfigured setting cannot make a scan unbounded. */
const LIMIT_RANGES: Readonly<Record<keyof ScanLimits, [min: number, max: number]>> = {
  maxDepth: [0, 64],
  maxFiles: [1, 100_000],
  maxDirectories: [1, 50_000],
  maxFileSizeBytes: [1024, 10 * 1024 * 1024],
};

/** Merge user-supplied limits with defaults; invalid values fall back, others are clamped. */
export function normalizeLimits(partial: Partial<ScanLimits> | undefined): ScanLimits {
  const result = { ...DEFAULT_SCAN_LIMITS };
  for (const key of Object.keys(LIMIT_RANGES) as Array<keyof ScanLimits>) {
    const value = partial?.[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      continue;
    }
    const [min, max] = LIMIT_RANGES[key];
    result[key] = Math.min(max, Math.max(min, Math.floor(value)));
  }
  return result;
}
