import { defineConfig } from 'vitest/config'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
// 本地开发：npm run test:integration 直接读 .env.local 里的 DATABASE_URL
// 只取 DATABASE_URL —— 不能整份注入：.env.local 里的 SKIP_SOURCE_* 等本地开关
// 会让依赖这些源的端到端链路测试被跳过。CI 显式注入时保持原值不变。
if (!process.env.DATABASE_URL) {
  const envLocal = path.resolve(__dirname, '.env.local')
  if (fs.existsSync(envLocal)) {
    const parsed = dotenv.parse(fs.readFileSync(envLocal))
    if (parsed.DATABASE_URL) process.env.DATABASE_URL = parsed.DATABASE_URL
  }
}
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/db/__tests__/*.test.ts'],
    testTimeout: 30000,
    coverage: {
      provider: 'v8',
      // 集成测试统计：db 层 + API 路由 + 集成测试可触达的业务代码
      include: ['src/**', 'scripts/**'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/**/db/__tests__/**',
        'src/app/components/**',
        'scripts/**',
        'src/app/**/page.tsx',
        'src/app/layout.tsx',
        'src/app/global-error.tsx',
      ],
      reportsDirectory: 'coverage/integration',
      reporter: ['json-summary', 'json'],
      // 合并后总门槛由 scripts/merge-coverage.ts 统一检查
    },
  },
})
