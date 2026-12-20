import { describe, it, expect } from 'vitest'
import {
  GITHUB_SINGLE_SUMMARY_KEY,
  DEFAULT_GITHUB_SINGLE_SUMMARY_TEMPLATE,
  PROMPT_TEMPLATE_MAX_LENGTH,
  PROMPT_README_MAX_CHARS,
  validatePromptTemplate,
  renderTemplate,
  buildGithubSingleSummaryVars,
  TWITTER_FILTER_SUMMARY_KEY,
  PRODUCTHUNT_BATCH_SUMMARY_KEY,
  DEFAULT_BATCH_SUMMARY_TEMPLATE,
  DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE,
  getBatchTemplateConfig,
  getSourceForBatchKey,
  allBatchTemplateConfigs,
  formatBatchItems,
  buildBatchSummaryVars,
} from '../prompts'

describe('validatePromptTemplate', () => {
  it('正常模板通过', () => {
    expect(validatePromptTemplate('分析 {{title}}')).toBeNull()
  })
  it('空 / 空白 / 非字符串模板被拒绝', () => {
    expect(validatePromptTemplate('')).toBe('模板不能为空')
    expect(validatePromptTemplate('   \n  ')).toBe('模板不能为空')
    expect(validatePromptTemplate(undefined)).toBe('模板不能为空')
    expect(validatePromptTemplate({} as unknown as string)).toBe('模板不能为空')
  })
  it('超长模板被拒绝，边界值通过', () => {
    expect(validatePromptTemplate('x'.repeat(PROMPT_TEMPLATE_MAX_LENGTH + 1))).toContain('模板过长')
    expect(validatePromptTemplate('x'.repeat(PROMPT_TEMPLATE_MAX_LENGTH))).toBeNull()
  })
})

describe('renderTemplate', () => {
  it('替换已知变量', () => {
    expect(renderTemplate('ID: {{id}}，标题: {{title}}', { id: 'a', title: 'b' })).toBe(
      'ID: a，标题: b',
    )
  })
  it('变量名两侧空格被容忍', () => {
    expect(renderTemplate('[{{ id }}]', { id: 'x' })).toBe('[x]')
  })
  it('缺失值与未知变量置空，不把 {{typo}} 喂给模型', () => {
    expect(renderTemplate('a{{missing}}b{{typo}}c', {})).toBe('abc')
    expect(renderTemplate('a{{v}}b', { v: null })).toBe('ab')
    expect(renderTemplate('a{{v}}b', { v: undefined })).toBe('ab')
  })
  it('数字变量转字符串', () => {
    expect(renderTemplate('Stars: {{stars}}', { stars: 100 })).toBe('Stars: 100')
  })
})

describe('buildGithubSingleSummaryVars', () => {
  const base = {
    id: 'github:owner/repo',
    title: 'owner/repo',
    rawData: {
      description: 'test desc',
      language: 'TypeScript',
      stars: 100,
      starsToday: 5,
      readme: '# Full README',
    },
  }

  it('全字段组装 key_info 与 readme_block', () => {
    const vars = buildGithubSingleSummaryVars(base)
    expect(vars.id).toBe('github:owner/repo')
    expect(vars.title).toBe('owner/repo')
    expect(vars.key_info).toContain('描述: test desc')
    expect(vars.key_info).toContain('语言: TypeScript')
    expect(vars.key_info).toContain('Stars: 100')
    expect(vars.key_info).toContain('今日新增 Stars: 5')
    expect(vars.readme_block).toContain('README 全文')
    expect(vars.readme_block).toContain('# Full README')
    expect(vars.readme_block).not.toContain('已截断')
  })

  it('缺失项自动省略（无标题/无描述/无 README）', () => {
    const vars = buildGithubSingleSummaryVars({ id: 'x', title: null, rawData: {} })
    expect(vars.title).toBe('无')
    expect(vars.key_info).toBe('')
    expect(vars.readme_block).toBe('')
  })

  it('stars=0 时省略 Stars 行（与历史硬编码一致）', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'x',
      title: 't',
      rawData: { stars: 0 },
    })
    expect(vars.key_info).not.toContain('Stars')
  })

  it('非字符串 README 被视为空', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'x',
      title: 't',
      rawData: { readme: { not: 'a string' } },
    })
    expect(vars.readme_block).toBe('')
    expect(vars.readme).toBe('')
  })

  it('超长 README 截断至上限并带截断注记', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'x',
      title: 't',
      rawData: { readme: 'r'.repeat(PROMPT_README_MAX_CHARS + 100) },
    })
    expect(vars.readme).toHaveLength(PROMPT_README_MAX_CHARS)
    expect(vars.readme_block).toContain('已截断')
  })
})

describe('默认模板', () => {
  it('键名稳定（存量数据与 API 共用）', () => {
    expect(GITHUB_SINGLE_SUMMARY_KEY).toBe('github-single-summary')
  })
  it('渲染后与新模板关键内容一致', () => {
    const rendered = renderTemplate(
      DEFAULT_GITHUB_SINGLE_SUMMARY_TEMPLATE,
      buildGithubSingleSummaryVars({
        id: 'github:owner/repo',
        title: 'owner/repo',
        rawData: { description: 'd', stars: 100, readme: '# readme' },
      }),
    )
    expect(rendered).toContain('请用中文详细分析以下 GitHub 仓库内容。')
    expect(rendered).toContain('仓库: owner/repo')
    expect(rendered).toContain('Stars: 100')
    expect(rendered).toContain('README 全文')
    expect(rendered).toContain('# readme')
    expect(rendered).toContain('{"summary"')
    // 无残留占位符
    expect(rendered).not.toMatch(/\{\{\s*[A-Za-z0-9_]+\s*\}\}/)
  })
})

describe('buildGithubSingleSummaryVars —— url 回退分支', () => {
  it('rawData.url 缺失时用 title 拼 GitHub 链接', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'github:owner/repo',
      title: 'owner/repo',
      rawData: { description: 'd', language: 'TypeScript' },
    })
    expect(vars.url).toBe('https://github.com/owner/repo')
  })

  it('rawData.url 不是字符串时同样回退 title', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'github:owner/repo',
      title: 'owner/repo',
      rawData: { url: 123 as unknown as string },
    })
    expect(vars.url).toBe('https://github.com/owner/repo')
  })

  it('url 与 title 都缺失时为空串（不拼出坏链接）', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'github:unknown',
      title: null,
      rawData: {},
    })
    expect(vars.url).toBe('')
  })
})

describe('buildGithubSingleSummaryVars —— url 为空串', () => {
  it('url 是空字符串时同样回退 title（空串不算有效链接）', () => {
    const vars = buildGithubSingleSummaryVars({
      id: 'github:owner/repo',
      title: 'owner/repo',
      rawData: { url: '' },
    })
    expect(vars.url).toBe('https://github.com/owner/repo')
  })
})

// ─── 批量摘要模板（X / Product Hunt）──────────────────────

describe('批量摘要模板 —— 按源分 key', () => {
  it('两个源的 key 名稳定（存量 ai_prompts 行与 API 共用）', () => {
    expect(TWITTER_FILTER_SUMMARY_KEY).toBe('twitter-filter-summary')
    expect(PRODUCTHUNT_BATCH_SUMMARY_KEY).toBe('producthunt-batch-summary')
  })

  it('按源取配置：已登记源返回各自配置，未登记/空返回 null', () => {
    expect(getBatchTemplateConfig('twitter')?.key).toBe(TWITTER_FILTER_SUMMARY_KEY)
    expect(getBatchTemplateConfig('producthunt')?.key).toBe(PRODUCTHUNT_BATCH_SUMMARY_KEY)
    // 新源未登记 → null，调用方回落到通用默认模板（不会静默漏数据）
    expect(getBatchTemplateConfig('hackernews')).toBeNull()
    expect(getBatchTemplateConfig(undefined)).toBeNull()
  })

  it('key → 源反查：设置页/批量测试用它决定取哪个源的数据', () => {
    expect(getSourceForBatchKey(TWITTER_FILTER_SUMMARY_KEY)).toBe('twitter')
    expect(getSourceForBatchKey(PRODUCTHUNT_BATCH_SUMMARY_KEY)).toBe('producthunt')
    expect(getSourceForBatchKey('github-single-summary')).toBeNull()
    expect(getSourceForBatchKey('nope')).toBeNull()
  })

  it('X 默认模板内置「筛选 + 摘要」，PH 保持纯摘要（两源语义不同，不共用默认值）', () => {
    const configs = allBatchTemplateConfigs()
    expect(configs).toHaveLength(2)
    expect(getBatchTemplateConfig('twitter')?.defaultTemplate).toBe(
      DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE,
    )
    expect(getBatchTemplateConfig('producthunt')?.defaultTemplate).toBe(
      DEFAULT_BATCH_SUMMARY_TEMPLATE,
    )
    // X：必须明确「怎么筛」和「不收录的不返回」，否则模型会把噪声也摘要出来
    expect(DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE).toContain('筛选标准')
    expect(DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE).toContain('丢弃')
    expect(DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE).toContain('不要出现在结果里')
    // PH 不受 X 的筛选语义影响
    expect(DEFAULT_BATCH_SUMMARY_TEMPLATE).not.toContain('筛选标准')
  })
})

describe('formatBatchItems —— 条目排版', () => {
  it('X 推文：作者/内容/互动都在，ID 与标题行齐全', () => {
    const out = formatBatchItems([
      {
        id: 'x:1',
        title: '@someone',
        rawData: { username: 'someone', text: 'hello world', likes: 12, retweets: 3 },
      },
    ])
    expect(out).toContain('[1] ID: x:1')
    expect(out).toContain('标题: @someone')
    expect(out).toContain('作者: someone')
    expect(out).toContain('内容: hello world')
    expect(out).toContain('互动: 点赞 12 · 转发 3')
  })

  it('PH 产品：标语/描述/票数/评论都在', () => {
    const out = formatBatchItems([
      {
        id: 'ph:1',
        title: 'Cool',
        rawData: {
          tagline: 'tag',
          description: 'desc',
          votes: 88,
          comments: 5,
          author: 'maker',
        },
      },
    ])
    expect(out).toContain('标语: tag')
    expect(out).toContain('描述: desc')
    expect(out).toContain('互动: 票数 88 · 评论 5')
    expect(out).toContain('作者: maker')
  })

  it('缺失字段不产生空行；0 值也省略（与历史 if(data.x) 一致）', () => {
    const out = formatBatchItems([{ id: 'x:9', title: null, rawData: { likes: 0, retweets: 0 } }])
    expect(out).toContain('标题: 无')
    expect(out).not.toContain('内容:')
    expect(out).not.toContain('互动:')
    expect(out).not.toContain('字数:')
  })

  it('多条之间用 --- 分隔，序号递增', () => {
    const out = formatBatchItems([
      { id: 'x:1', title: 'A', rawData: {} },
      { id: 'x:2', title: 'B', rawData: {} },
    ])
    expect(out).toContain('[1] ID: x:1')
    expect(out).toContain('[2] ID: x:2')
    expect(out).toContain('---')
  })
})

describe('buildBatchSummaryVars —— 变量组装与渲染', () => {
  it('暴露 source_name / count / items 三个变量', () => {
    const vars = buildBatchSummaryVars(
      [
        { id: 'x:1', title: 'A', rawData: { text: 't' } },
        { id: 'x:2', title: 'B', rawData: { text: 'u' } },
      ],
      'X / Twitter',
    )
    expect(vars.source_name).toBe('X / Twitter')
    expect(vars.count).toBe('2')
    expect(vars.items).toContain('x:1')
  })

  it('默认模板渲染后无残留占位符，且保留历史关键约束', () => {
    const rendered = renderTemplate(
      DEFAULT_BATCH_SUMMARY_TEMPLATE,
      buildBatchSummaryVars([{ id: 'x:1', title: 'A', rawData: { text: 'hello' } }], 'X / Twitter'),
    )
    expect(rendered).toContain('请用中文详细分析以下 1 条内容。')
    expect(rendered).toContain('ID: x:1')
    expect(rendered).toContain('{"results"')
    expect(rendered).toContain('不要遗漏任何一条')
    expect(rendered).not.toMatch(/\{\{\s*[A-Za-z0-9_]+\s*\}\}/)
  })

  it('未登记源用「内容」作 source_name（模板里不出现空串）', () => {
    const vars = buildBatchSummaryVars([{ id: 'y:1', title: 'A', rawData: {} }], '内容')
    expect(vars.source_name).toBe('内容')
  })
})
