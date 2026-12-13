import { analyzeArchitecture, type ArchitectureOptions, type ArchitectureReport } from '../../context/architecture';
import { scanProject, type CancellationSignal, type ProjectScanResult, type ScanOptions } from '../../context/scanner';
import { detectTechnologies, type TechnologyReport } from '../../context/technology';

/** SADS's own output directory; excluded through the scanner's directory exclusion. */
export const SADS_OUTPUT_DIRECTORY = '.sads';
/** SADS's generated project summary; excluded from context preparation. */
export const SADS_PROJECT_FILE = 'SADS_PROJECT.md';

export interface ProjectAnalysis {
  scan: ProjectScanResult;
  technologies: TechnologyReport;
  architecture: ArchitectureReport;
  /** True when this result came from the cache. */
  reused: boolean;
}

export interface AnalysisEngines {
  scanProject: typeof scanProject;
  detectTechnologies: typeof detectTechnologies;
  analyzeArchitecture: typeof analyzeArchitecture;
}

export interface ProjectAnalysisServiceDeps {
  readScanSettings: () => Omit<ScanOptions, 'cancellation'>;
  readArchitectureSettings: () => ArchitectureOptions['limits'];
  /** Injected in tests; default: the existing engines. */
  engines?: Partial<AnalysisEngines>;
  now?: () => number;
  /** Cached results older than this are recomputed (default 5 minutes). */
  maxAgeMs?: number;
}

export interface AnalyzeOptions {
  cancellation?: CancellationSignal;
  /** Ignore the cache. */
  refresh?: boolean;
  onProgress?: (message: string) => void;
}

interface CacheEntry {
  key: string;
  at: number;
  analysis: Omit<ProjectAnalysis, 'reused'>;
}

export const DEFAULT_ANALYSIS_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Runs the existing deterministic engines (scanner -> technology detection ->
 * architecture analysis) for Project Understanding and caches the latest
 * result in memory. The cache is reused only for the same root and the same
 * settings, while it is younger than `maxAgeMs` and no file change has been
 * reported (`invalidate`). Excerpt reading re-checks every file anyway.
 */
export class ProjectAnalysisService {
  private cache: CacheEntry | null = null;
  private readonly engines: AnalysisEngines;

  constructor(private readonly deps: ProjectAnalysisServiceDeps) {
    this.engines = { scanProject, detectTechnologies, analyzeArchitecture, ...deps.engines };
  }

  /** Drop the cached analysis (e.g. after a file change). */
  invalidate(): void {
    this.cache = null;
  }

  async analyze(rootPath: string, options: AnalyzeOptions = {}): Promise<ProjectAnalysis> {
    const now = this.deps.now ?? Date.now;
    const scanSettings = this.deps.readScanSettings();
    const scanOptions: Omit<ScanOptions, 'cancellation'> = {
      ...scanSettings,
      // Exclude SADS's own output with the scanner's existing mechanism.
      extraExcludedDirectories: [...new Set([...(scanSettings.extraExcludedDirectories ?? []), SADS_OUTPUT_DIRECTORY])],
    };
    const architectureLimits = this.deps.readArchitectureSettings();
    const key = JSON.stringify([rootPath, scanOptions, architectureLimits ?? null]);
    const maxAge = this.deps.maxAgeMs ?? DEFAULT_ANALYSIS_MAX_AGE_MS;

    if (!options.refresh && this.cache && this.cache.key === key && now() - this.cache.at <= maxAge) {
      return { ...this.cache.analysis, reused: true };
    }

    options.onProgress?.('Scanning project structure…');
    const scan = await this.engines.scanProject(rootPath, { ...scanOptions, cancellation: options.cancellation });
    options.onProgress?.('Detecting technologies…');
    const technologies = await this.engines.detectTechnologies(scan, { cancellation: options.cancellation });
    options.onProgress?.('Analysing architecture…');
    const architecture = await this.engines.analyzeArchitecture(scan, technologies, { cancellation: options.cancellation, limits: architectureLimits });
    const analysis = { scan, technologies, architecture };
    this.cache = { key, at: now(), analysis };
    return { ...analysis, reused: false };
  }
}
