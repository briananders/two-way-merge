import { defineConfig } from 'vitest/config';

// Count all application files and prevent reduced execution coverage from passing the release gate.
export default defineConfig({
  test: {
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['index.js', 'src/**/*.js'],
      reporter: ['text', 'json-summary', 'html'],
      thresholds: { statements: 95, branches: 90, functions: 100, lines: 98 },
    },
  },
});
