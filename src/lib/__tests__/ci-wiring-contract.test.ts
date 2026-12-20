/**
 * CI 接线契约测试
 *
 * 存在的理由（真实事故）：
 * 源码与 CI 配置之间的契约被两次「合理」的重构悄悄剪断——
 *   - a7795e9 删除 `pip install twitter-cli`，但源码仍 execSync 调用该 CLI
 *   - 2dce843 删除 PRODUCTHUNT_TOKEN / TWITTER_AUTH_TOKEN / TWITTER_CT0 注入
 * 契约的两半分别位于 .ts 与 .yml，review 同一个 diff 看不出矛盾——
 * 矛盾在 diff 与「未被改动的源码」之间。
 *
 * 结果：Product Hunt 断流 47 天、X 断流 57 天，全程 workflow 绿色、零告警。
 *
 * 本测试把该契约变成机器可校验的断言：任何单侧改动都会让 CI 红掉。
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { allSourceCredentials } from '@/sources/credentials'

const ROOT = process.cwd()
const WORKFLOWS_DIR = path.join(ROOT, '.github/workflows')
const PIPELINE_ACTION = path.join(ROOT, '.github/actions/scrape-pipeline/action.yml')

/** 读取某源对应的 caller workflow 内容 */
function readSourceWorkflow(slug: string): string {
  // 显式白名单校验：slug 只允许小写字母/数字/下划线/连字符。
  // 校验后再拼接路径，杜绝路径穿越（Semgrep path-traversal 规则）。
  if (!/^[a-z0-9_-]+$/.test(slug)) {
    throw new Error(`非法 slug（仅允许 [a-z0-9_-]）: ${slug}`)
  }
  const p = `${WORKFLOWS_DIR}/scrape-${slug}.yml`
  if (!fs.existsSync(p)) throw new Error(`找不到 workflow: ${p}`)
  return fs.readFileSync(p, 'utf-8')
}

describe('CI 接线契约：源码依赖必须在 workflow 中被满足', () => {
  describe('数据源凭据', () => {
    for (const { slug, required } of allSourceCredentials()) {
      if (required.length === 0) continue

      it(`${slug}: workflow 注入了全部必需凭据 (${required.join(', ')})`, () => {
        const workflow = readSourceWorkflow(slug)
        const missing = required.filter((name) => !workflow.includes(`secrets.${name}`))
        expect(
          missing,
          `scrape-${slug}.yml 未注入: ${missing.join(', ')}\n` +
            `源码在凭据缺失时会直接抛错，抓取将无法进行。\n` +
            `如需新增凭据，请在 src/sources/credentials.ts 与本 workflow 同步更新。`,
        ).toEqual([])
      })
    }
  })

  describe('AI 依赖（X 入库前筛选）', () => {
    it('X 的抓取在入库前调 AI：caller 与 composite action 都要有 AI_*', () => {
      const workflow = readSourceWorkflow('twitter')
      const action = fs.readFileSync(PIPELINE_ACTION, 'utf-8')
      const scrapeStep = action.slice(action.indexOf('Run scraper'))
      for (const name of ['AI_API_KEY', 'AI_BASE_URL', 'AI_MODEL']) {
        expect(
          workflow.includes(`secrets.${name}`),
          `scrape-twitter.yml 未注入 ${name}（X 的筛选 + 摘要在抓取阶段完成，见 ADR-0015）`,
        ).toBe(true)
        expect(scrapeStep.includes(name), `action.yml 的 Run scraper 步骤未透传 ${name}`).toBe(true)
      }
    })
  })
  describe('composite action 透传', () => {
    it('pipeline 将凭据透传给 scrape 步骤', () => {
      const action = fs.readFileSync(PIPELINE_ACTION, 'utf-8')
      // job-level env 会继承到 composite action 的 step，但 scrape 步骤的
      // 显式 env 块必须引用它们，否则脚本读不到
      const scrapeStep = action.slice(action.indexOf('Run scraper'))
      for (const { required } of allSourceCredentials()) {
        for (const name of required) {
          expect(scrapeStep.includes(name), `action.yml 的 Run scraper 步骤未透传 ${name}`).toBe(
            true,
          )
        }
      }
    })
  })

  describe('外部 CLI 依赖', () => {
    it('源码 execSync 调用的 CLI 必须在 pipeline 中安装', () => {
      // 扫源码找出所有 execSync 调用的可执行文件
      const sourcesDir = path.join(ROOT, 'src/sources')
      const calledBins = new Set<string>()
      for (const f of fs.readdirSync(sourcesDir)) {
        if (!f.endsWith('.ts') || f.includes('.test.')) continue
        const content = fs.readFileSync(path.join(sourcesDir, f), 'utf-8')
        for (const m of content.matchAll(/execSync\(\s*['"`]([a-z0-9_-]+)\s/g)) {
          calledBins.add(m[1])
        }
      }

      const action = fs.readFileSync(PIPELINE_ACTION, 'utf-8')
      // 不用动态 RegExp（避免 ReDoS）：先筛出安装类命令行，再做子串匹配
      const installLines = action
        .split('\n')
        .filter((line) => line.includes('pip install') || line.includes('npm i'))
      const uninstalled = [...calledBins].filter(
        (bin) => !installLines.some((line) => line.includes(bin)),
      )
      expect(
        uninstalled,
        `源码调用了这些 CLI 但 action.yml 未安装: ${uninstalled.join(', ')}\n` +
          `历史故障：twitter-cli 的安装步骤被删，源码却仍调用它，导致 X 抓取静默断流。`,
      ).toEqual([])
    })
  })

  describe('反向检查：workflow 不应注入了源码不读的凭据', () => {
    it('每个被注入的 secret 都能在 credentials 声明或源码中被找到', () => {
      const declared = new Set(allSourceCredentials().flatMap((s) => s.required))
      const ignorable = new Set([
        'DATABASE_URL',
        'AI_API_KEY',
        'AI_BASE_URL',
        'AI_MODEL',
        'ADMIN_TOKEN',
        'GITHUB_TOKEN',
        'SENTRY_DSN',
      ])
      const offenders: string[] = []

      for (const { slug } of allSourceCredentials()) {
        const workflow = readSourceWorkflow(slug)
        for (const m of workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)) {
          const name = m[1]
          if (declared.has(name) || ignorable.has(name)) continue
          offenders.push(`${slug}: ${name}`)
        }
      }
      expect(
        offenders,
        `以下 secret 被注入但源码未声明使用，可能是重构残留: ${offenders.join(', ')}`,
      ).toEqual([])
    })
  })
})

/**
 * 覆盖率门禁的接线契约
 *
 * 为什么也要锁（真实风险）：
 * 覆盖率门禁的代码在 scripts/merge-coverage.ts，而**执行它的是 CI 配置**。
 * 契约的两半分处两个文件，review 同一个 diff 看不出矛盾 ——
 * 和上面「凭据注入被剪断」是同一类事故：门禁被静默摘掉时，
 * 仓库看起来一切正常，实际上再也没有东西拦得住覆盖率下滑。
 *
 * 本测试把「CI 必须真的执行门禁、门禁必须是 90%」变成断言。
 */
describe('CI 接线契约：覆盖率门禁不能被静默摘掉', () => {
  const testWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'test.yml'), 'utf-8')
  const mergeScript = fs.readFileSync(path.join(ROOT, 'scripts/merge-coverage.ts'), 'utf-8')

  it('CI 必须执行 merge-coverage（真正的那道门禁）', () => {
    expect(testWorkflow).toContain('test:coverage:merge')
  })

  it('门禁必须是四项全 >= 90%（不是旧的 80）', () => {
    const thresholds = mergeScript.match(/const thresholds = \{([^}]*)\}/)
    expect(thresholds).not.toBeNull()
    const body = thresholds![1]
    for (const metric of ['lines', 'statements', 'functions', 'branches']) {
      expect(body).toMatch(new RegExp(`${metric}: 90`))
    }
  })

  it('覆盖率门禁必须是独立 job（失败要能被分支保护单独拦下）', () => {
    expect(testWorkflow).toMatch(/^  coverage:\s*$/m)
  })

  it('unit 与 integration 的覆盖率报告都要传给门禁 job', () => {
    expect(testWorkflow).toContain('coverage-unit')
    expect(testWorkflow).toContain('coverage-integration')
    expect(testWorkflow).toContain('download-artifact')
  })

  it('unit 配置不再设本地覆盖率阈值（避免两处数字打架）', () => {
    const vitestConfig = fs.readFileSync(path.join(ROOT, 'vitest.config.mjs'), 'utf-8')
    const thresholds = vitestConfig.match(/thresholds: \{([\s\S]*?)\}/)
    expect(thresholds).not.toBeNull()
    // 阈值一律为 0（关闭），真实门禁只在 merge-coverage
    expect(thresholds![1]).not.toMatch(/(lines|branches|functions|statements):\s*[1-9]/)
  })
})
