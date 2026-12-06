import type { TechnologyCategory } from './types';

/**
 * Deterministic detection rules. A technology is matched by:
 *  - `packages`: npm package names declared in package.json (strong evidence);
 *  - `configNames` / `configPaths`: config files found by the scanner, matched
 *    against the file name or the path relative to the subproject
 *    (moderate evidence when the tool is also an npm package, strong otherwise);
 *  - `binaries`: commands invoked by package.json scripts (moderate evidence).
 * The first entry in `packages` is the version source when declared.
 */
export interface TechnologyRule {
  id: string;
  name: string;
  category: TechnologyCategory;
  packages?: readonly string[];
  configNames?: RegExp;
  configPaths?: RegExp;
  binaries?: readonly string[];
}

const js = '[cm]?[jt]s';

export const TECHNOLOGY_RULES: readonly TechnologyRule[] = [
  // Platforms
  { id: 'electron', name: 'Electron', category: 'platform', packages: ['electron'], binaries: ['electron'] },

  // Frontend frameworks
  { id: 'react', name: 'React', category: 'frontend-framework', packages: ['react', 'react-dom'] },
  { id: 'vue', name: 'Vue', category: 'frontend-framework', packages: ['vue'] },
  { id: 'svelte', name: 'Svelte', category: 'frontend-framework', packages: ['svelte'], configNames: new RegExp(`^svelte\\.config\\.${js}$`) },
  { id: 'angular', name: 'Angular', category: 'frontend-framework', packages: ['@angular/core'], configNames: /^angular\.json$/, binaries: ['ng'] },
  { id: 'solid', name: 'SolidJS', category: 'frontend-framework', packages: ['solid-js'] },
  { id: 'preact', name: 'Preact', category: 'frontend-framework', packages: ['preact'] },

  // Full-stack frameworks
  { id: 'nextjs', name: 'Next.js', category: 'fullstack-framework', packages: ['next'], configNames: new RegExp(`^next\\.config\\.${js}$`), binaries: ['next'] },
  { id: 'nuxt', name: 'Nuxt', category: 'fullstack-framework', packages: ['nuxt'], configNames: new RegExp(`^nuxt\\.config\\.${js}$`), binaries: ['nuxt', 'nuxi'] },
  { id: 'remix', name: 'Remix', category: 'fullstack-framework', packages: ['@remix-run/react', '@remix-run/node'] },
  { id: 'sveltekit', name: 'SvelteKit', category: 'fullstack-framework', packages: ['@sveltejs/kit'] },
  { id: 'astro', name: 'Astro', category: 'fullstack-framework', packages: ['astro'], configNames: new RegExp(`^astro\\.config\\.${js}$`), binaries: ['astro'] },

  // Backend frameworks
  { id: 'express', name: 'Express', category: 'backend-framework', packages: ['express'] },
  { id: 'fastify', name: 'Fastify', category: 'backend-framework', packages: ['fastify'] },
  { id: 'koa', name: 'Koa', category: 'backend-framework', packages: ['koa'] },
  { id: 'nestjs', name: 'NestJS', category: 'backend-framework', packages: ['@nestjs/core'], configNames: /^nest-cli\.json$/, binaries: ['nest'] },
  { id: 'hapi', name: 'hapi', category: 'backend-framework', packages: ['@hapi/hapi'] },
  { id: 'hono', name: 'Hono', category: 'backend-framework', packages: ['hono'] },

  // ORMs and query builders
  {
    id: 'prisma',
    name: 'Prisma',
    category: 'orm',
    packages: ['prisma', '@prisma/client'],
    configNames: new RegExp(`^prisma\\.config\\.${js}$`),
    configPaths: /(^|\/)[^/]+\.prisma$/,
    binaries: ['prisma'],
  },
  { id: 'typeorm', name: 'TypeORM', category: 'orm', packages: ['typeorm'], binaries: ['typeorm'] },
  { id: 'sequelize', name: 'Sequelize', category: 'orm', packages: ['sequelize'], configNames: /^\.sequelizerc$/ },
  { id: 'drizzle', name: 'Drizzle ORM', category: 'orm', packages: ['drizzle-orm', 'drizzle-kit'], configNames: new RegExp(`^drizzle\\.config\\.${js}$`), binaries: ['drizzle-kit'] },
  { id: 'mongoose', name: 'Mongoose', category: 'orm', packages: ['mongoose'] },
  { id: 'knex', name: 'Knex', category: 'orm', packages: ['knex'], configNames: new RegExp(`^knexfile\\.${js}$`), binaries: ['knex'] },

  // Libraries
  { id: 'react-router', name: 'React Router', category: 'library', packages: ['react-router', 'react-router-dom'] },
  { id: 'tanstack-query', name: 'TanStack Query', category: 'library', packages: ['@tanstack/react-query'] },
  { id: 'redux', name: 'Redux', category: 'library', packages: ['@reduxjs/toolkit', 'redux'] },
  { id: 'zustand', name: 'Zustand', category: 'library', packages: ['zustand'] },
  { id: 'axios', name: 'Axios', category: 'library', packages: ['axios'] },
  { id: 'zod', name: 'Zod', category: 'library', packages: ['zod'] },
  { id: 'jsonwebtoken', name: 'jsonwebtoken (JWT)', category: 'library', packages: ['jsonwebtoken'] },
  { id: 'bcrypt', name: 'bcrypt', category: 'library', packages: ['bcrypt', 'bcryptjs'] },
  { id: 'helmet', name: 'Helmet', category: 'library', packages: ['helmet'] },
  { id: 'cors', name: 'cors', category: 'library', packages: ['cors'] },
  { id: 'dotenv', name: 'dotenv', category: 'library', packages: ['dotenv'] },
  { id: 'socket-io', name: 'Socket.IO', category: 'library', packages: ['socket.io', 'socket.io-client'] },
  { id: 'graphql', name: 'GraphQL', category: 'library', packages: ['graphql'] },
  { id: 'trpc', name: 'tRPC', category: 'library', packages: ['@trpc/server', '@trpc/client'] },
  { id: 'lodash', name: 'Lodash', category: 'library', packages: ['lodash', 'lodash-es'] },

  // Styling
  { id: 'tailwindcss', name: 'Tailwind CSS', category: 'styling', packages: ['tailwindcss'], configNames: new RegExp(`^tailwind\\.config\\.${js}$`) },
  { id: 'postcss', name: 'PostCSS', category: 'styling', packages: ['postcss'], configNames: new RegExp(`^(postcss\\.config\\.${js}|\\.postcssrc(\\.json)?)$`) },
  { id: 'sass', name: 'Sass', category: 'styling', packages: ['sass'] },
  { id: 'styled-components', name: 'styled-components', category: 'styling', packages: ['styled-components'] },
  { id: 'emotion', name: 'Emotion', category: 'styling', packages: ['@emotion/react', '@emotion/styled'] },

  // Build tools
  { id: 'vite', name: 'Vite', category: 'build-tool', packages: ['vite'], configNames: new RegExp(`^vite\\.config\\.${js}$`), binaries: ['vite'] },
  { id: 'webpack', name: 'webpack', category: 'build-tool', packages: ['webpack'], configNames: new RegExp(`^webpack(\\.[\\w-]+)?\\.config\\.${js}$`), binaries: ['webpack', 'webpack-cli'] },
  { id: 'rollup', name: 'Rollup', category: 'build-tool', packages: ['rollup'], configNames: new RegExp(`^rollup\\.config\\.${js}$`), binaries: ['rollup'] },
  { id: 'esbuild', name: 'esbuild', category: 'build-tool', packages: ['esbuild'], binaries: ['esbuild'] },
  { id: 'tsup', name: 'tsup', category: 'build-tool', packages: ['tsup'], configNames: new RegExp(`^tsup\\.config\\.${js}$`), binaries: ['tsup'] },
  { id: 'parcel', name: 'Parcel', category: 'build-tool', packages: ['parcel'], configNames: /^\.parcelrc$/, binaries: ['parcel'] },
  { id: 'swc', name: 'SWC', category: 'build-tool', packages: ['@swc/core'], configNames: /^\.swcrc$/ },
  { id: 'babel', name: 'Babel', category: 'build-tool', packages: ['@babel/core'], configNames: new RegExp(`^(\\.babelrc(\\.json)?|babel\\.config\\.(${js}|json))$`), binaries: ['babel'] },
  { id: 'turborepo', name: 'Turborepo', category: 'build-tool', packages: ['turbo'], configNames: /^turbo\.json$/, binaries: ['turbo'] },
  { id: 'nx', name: 'Nx', category: 'build-tool', packages: ['nx'], configNames: /^nx\.json$/, binaries: ['nx'] },

  // Testing
  { id: 'jest', name: 'Jest', category: 'testing', packages: ['jest'], configNames: new RegExp(`^jest\\.config\\.(${js}|json)$`), binaries: ['jest'] },
  { id: 'vitest', name: 'Vitest', category: 'testing', packages: ['vitest'], configNames: new RegExp(`^vitest\\.(config|workspace)\\.${js}$`), binaries: ['vitest'] },
  { id: 'mocha', name: 'Mocha', category: 'testing', packages: ['mocha'], configNames: /^\.mocharc(\.[a-z]+)?$/, binaries: ['mocha'] },
  { id: 'playwright', name: 'Playwright', category: 'testing', packages: ['@playwright/test', 'playwright'], configNames: new RegExp(`^playwright\\.config\\.${js}$`), binaries: ['playwright'] },
  { id: 'cypress', name: 'Cypress', category: 'testing', packages: ['cypress'], configNames: new RegExp(`^cypress\\.config\\.${js}$`), binaries: ['cypress'] },
  { id: 'testing-library', name: 'Testing Library', category: 'testing', packages: ['@testing-library/react', '@testing-library/dom', '@testing-library/vue', '@testing-library/jest-dom'] },
  { id: 'supertest', name: 'SuperTest', category: 'testing', packages: ['supertest'] },
  { id: 'chai', name: 'Chai', category: 'testing', packages: ['chai'] },
  { id: 'vscode-test', name: 'VS Code Extension Tests', category: 'testing', packages: ['@vscode/test-cli', '@vscode/test-electron'], configNames: new RegExp(`^\\.vscode-test\\.${js}$`), binaries: ['vscode-test'] },
  { id: 'coverage', name: 'c8/nyc coverage', category: 'testing', packages: ['c8', 'nyc'], configNames: /^\.(c8rc|nycrc)(\.json)?$/, binaries: ['c8', 'nyc'] },

  // Development tools
  { id: 'eslint', name: 'ESLint', category: 'dev-tool', packages: ['eslint'], configNames: new RegExp(`^(eslint\\.config\\.${js}|\\.eslintrc(\\.[a-z]+)?)$`), binaries: ['eslint'] },
  { id: 'typescript-eslint', name: 'typescript-eslint', category: 'dev-tool', packages: ['typescript-eslint', '@typescript-eslint/parser', '@typescript-eslint/eslint-plugin'] },
  { id: 'prettier', name: 'Prettier', category: 'dev-tool', packages: ['prettier'], configNames: new RegExp(`^(prettier\\.config\\.${js}|\\.prettierrc(\\.[a-z]+)?)$`), binaries: ['prettier'] },
  { id: 'biome', name: 'Biome', category: 'dev-tool', packages: ['@biomejs/biome'], configNames: /^biome\.jsonc?$/, binaries: ['biome'] },
  { id: 'oxlint', name: 'Oxlint', category: 'dev-tool', packages: ['oxlint'], configNames: /^\.?oxlintrc\.json$/, binaries: ['oxlint'] },
  { id: 'husky', name: 'Husky', category: 'dev-tool', packages: ['husky'], configPaths: /^\.husky\/[^/]+$/ },
  { id: 'lint-staged', name: 'lint-staged', category: 'dev-tool', packages: ['lint-staged'], configNames: /^\.lintstagedrc(\.[a-z]+)?$/ },
  { id: 'nodemon', name: 'nodemon', category: 'dev-tool', packages: ['nodemon'], configNames: /^nodemon\.json$/, binaries: ['nodemon'] },
  { id: 'ts-node', name: 'ts-node', category: 'dev-tool', packages: ['ts-node'], binaries: ['ts-node'] },
  { id: 'tsx', name: 'tsx', category: 'dev-tool', packages: ['tsx'], binaries: ['tsx'] },
  { id: 'concurrently', name: 'concurrently', category: 'dev-tool', packages: ['concurrently'], binaries: ['concurrently'] },
  { id: 'commitlint', name: 'commitlint', category: 'dev-tool', packages: ['@commitlint/cli'], configNames: new RegExp(`^commitlint\\.config\\.${js}$`) },

  // Infrastructure (config-only; config files are strong evidence)
  { id: 'docker', name: 'Docker', category: 'infrastructure', configNames: /^(dockerfile(\..+)?|containerfile|docker-compose(\..+)?\.ya?ml|compose\.ya?ml)$/i },
  { id: 'github-actions', name: 'GitHub Actions', category: 'infrastructure', configPaths: /^\.github\/workflows\/[^/]+\.ya?ml$/ },
  { id: 'vercel', name: 'Vercel', category: 'infrastructure', configNames: /^vercel\.json$/ },
  { id: 'netlify', name: 'Netlify', category: 'infrastructure', configNames: /^netlify\.toml$/ },
];

/** Database client packages. They imply the database is used (moderate evidence). */
export const DATABASE_CLIENTS: Readonly<Record<string, { id: string; name: string }>> = {
  pg: { id: 'postgresql', name: 'PostgreSQL' },
  postgres: { id: 'postgresql', name: 'PostgreSQL' },
  mysql: { id: 'mysql', name: 'MySQL' },
  mysql2: { id: 'mysql', name: 'MySQL' },
  mongodb: { id: 'mongodb', name: 'MongoDB' },
  mongoose: { id: 'mongodb', name: 'MongoDB' },
  sqlite3: { id: 'sqlite', name: 'SQLite' },
  'better-sqlite3': { id: 'sqlite', name: 'SQLite' },
  redis: { id: 'redis', name: 'Redis' },
  ioredis: { id: 'redis', name: 'Redis' },
  '@supabase/supabase-js': { id: 'supabase', name: 'Supabase' },
  firebase: { id: 'firebase', name: 'Firebase' },
  'firebase-admin': { id: 'firebase', name: 'Firebase' },
};

/** Prisma `datasource { provider = "..." }` values. */
export const PRISMA_PROVIDERS: Readonly<Record<string, { id: string; name: string }>> = {
  postgresql: { id: 'postgresql', name: 'PostgreSQL' },
  postgres: { id: 'postgresql', name: 'PostgreSQL' },
  mysql: { id: 'mysql', name: 'MySQL' },
  sqlite: { id: 'sqlite', name: 'SQLite' },
  sqlserver: { id: 'sqlserver', name: 'SQL Server' },
  mongodb: { id: 'mongodb', name: 'MongoDB' },
  cockroachdb: { id: 'cockroachdb', name: 'CockroachDB' },
};

/** Source-file extensions -> language. Declaration files (.d.ts) are not counted. */
export const LANGUAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.cs': 'C#',
  '.swift': 'Swift',
  '.c': 'C',
  '.cpp': 'C++',
  '.sh': 'Shell',
  '.sql': 'SQL',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.sass': 'Sass',
  '.less': 'Less',
  '.html': 'HTML',
  '.vue': 'Vue SFC',
  '.svelte': 'Svelte',
};

/** Order used when listing technologies. */
export const CATEGORY_ORDER: readonly TechnologyCategory[] = [
  'language',
  'runtime',
  'platform',
  'fullstack-framework',
  'frontend-framework',
  'backend-framework',
  'orm',
  'database',
  'library',
  'styling',
  'build-tool',
  'testing',
  'package-manager',
  'dev-tool',
  'infrastructure',
];

/**
 * Files the technology detector may read. All must also be present in the
 * scan result (so they already passed exclusion, .gitignore and secret
 * filters) and be within the scanner's file size limit.
 */
export const TECHNOLOGY_READABLE_FILES =
  /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.nvmrc|\.node-version|[\w.-]+\.prisma)$/;
