import { defineConfig } from 'vite-plus'

/** These tests need their own packages, so `npm test` leaves them out. */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
