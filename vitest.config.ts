import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    // 性能基准（*.perf.test.ts）与属性测试（*.property.test.ts）独立运行，
    // 默认不参与常规回归。
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.perf.test.ts', '**/*.property.test.ts'],
  },
})
