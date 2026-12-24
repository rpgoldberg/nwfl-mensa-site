import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        // Astro's virtual modules do not exist outside its build; unit tests see a full build.
        resolve: { alias: { 'astro:env/server': new URL('./test/stubs/astro-env-server.ts', import.meta.url).pathname } },
        test: { name: 'unit', include: ['server/**/*.test.{ts,mjs}', 'src/**/*.test.ts', 'test/**/*.test.ts'], exclude: ['test/components/**'] },
      },
      // EDITOR E2: .astro components, rendered by Astro's container in Astro's own Vite setup.
      './vitest.components.config.ts',
    ],
    coverage: {
      provider: 'v8',
      include: ['server/**/*.mjs', 'scripts/e2e-long.mjs', 'scripts/e2e-parts.mjs', 'scripts/make-logo.mjs', 'scripts/path-table.mjs', 'src/lib/**/*.ts', 'src/data/**/*.ts', 'src/middleware.ts', 'src/pages/**/*.ts', 'public/scripts/**/*.js'],
      exclude: ['**/*.test.*'],
      reporter: ['text', 'lcov'],
      // The 85 % line AND branch gate, here so CI and a local run fail alike.
      thresholds: { lines: 85, branches: 85 },
    },
  },
});
