import config from './vitest.config.ts'
export default {
  ...config,
  test: {
    setupFiles: ['tests/offline.ts'],
    include: ['tests/checks/**/*.test.ts'],
    allowOnly: false,
    coverage: { enabled: false },
  },
}
