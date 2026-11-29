import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: [
      'shared/src/**/*.test.ts',
      'server/src/**/*.test.ts',
      'app/src/**/*.test.ts',
    ],
    exclude: ['server/src/extract/eval/**'],
  },
})
