import { LOCKFILES } from '../../project/ecosystems/nodeDetector';
import { isEnvTemplate } from './sensitiveFiles';
import type { ImportantFileKind } from './types';

const LOCKFILE_NAMES = new Set(LOCKFILES.map(([file]) => file));

/** Matched against the lower-cased file name. Order matters: first match wins. */
const NAME_RULES: ReadonlyArray<[pattern: RegExp, kind: ImportantFileKind]> = [
  [/^readme(\.[a-z0-9]+)?$/, 'readme'],
  [/^(licen[cs]e|copying)(\.[a-z0-9]+)?$/, 'license'],
  [/^(changelog|changes|history)(\.[a-z0-9]+)?$/, 'changelog'],
  [/^contributing(\.[a-z0-9]+)?$/, 'contributing'],
  [/^(package\.json|pnpm-workspace\.yaml|lerna\.json|nx\.json|turbo\.json|rush\.json)$/, 'package-manifest'],
  [/^tsconfig(\..+)?\.json$/, 'typescript-config'],
  [/^jsconfig(\..+)?\.json$/, 'javascript-config'],
  [
    /^(vite|webpack|rollup|esbuild|tsup|rspack|parcel|babel|swc|snowpack|turbopack)\.config\.[cm]?[jt]s$|^\.babelrc(\.json)?$|^\.swcrc$|^\.parcelrc$|^babel\.config\.json$/,
    'build-config',
  ],
  [
    /^(next|nuxt|svelte|astro|remix|vue|tailwind|postcss|electron-builder|capacitor|ionic)\.config\.([cm]?[jt]s|json)$|^gatsby-(config|node)\.[cm]?[jt]s$|^angular\.json$|^nest-cli\.json$|^vercel\.json$|^netlify\.toml$/,
    'framework-config',
  ],
  [
    /^(\.eslintrc(\.[a-z]+)?|eslint\.config\.[cm]?[jt]s|\.prettierrc(\.[a-z]+)?|prettier\.config\.[cm]?[jt]s|\.stylelintrc(\.[a-z]+)?|biome\.jsonc?|\.editorconfig|\.lintstagedrc(\.[a-z]+)?|commitlint\.config\.[cm]?[jt]s)$/,
    'lint-format-config',
  ],
  [
    /^(jest|vitest|playwright|cypress|karma|ava)\.config\.[cm]?[jt]s$|^\.mocharc(\.[a-z]+)?$|^\.vscode-test\.[cm]?[jt]s$|^jest\.config\.json$/,
    'test-config',
  ],
  [/^(\.nvmrc|\.node-version|\.tool-versions|\.npmignore)$/, 'runtime-version'],
  [/^(dockerfile(\..+)?|containerfile|docker-compose(\..+)?\.ya?ml|compose\.ya?ml|\.dockerignore)$/, 'container'],
  [/^(\.gitlab-ci\.yml|azure-pipelines\.ya?ml|jenkinsfile|\.travis\.yml|bitbucket-pipelines\.yml)$/, 'ci'],
  [/^(\.gitignore|\.gitattributes|\.gitmodules)$/, 'vcs-config'],
];

/** Classify a scanned file by path. Returns null for ordinary files. */
export function classifyImportantFile(relativePath: string, name: string): ImportantFileKind | null {
  const lower = name.toLowerCase();

  if (LOCKFILE_NAMES.has(name)) {
    return 'lockfile';
  }
  if (isEnvTemplate(name)) {
    return 'env-example';
  }
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relativePath) || /^\.circleci\/config\.ya?ml$/i.test(relativePath)) {
    return 'ci';
  }
  if (/^\.vscode\/(launch|tasks|extensions)\.json$/i.test(relativePath)) {
    return 'editor-config';
  }
  for (const [pattern, kind] of NAME_RULES) {
    if (pattern.test(lower)) {
      return kind;
    }
  }
  return null;
}
