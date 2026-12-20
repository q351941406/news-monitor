/**
 * AI 提示词模板 —— 可配置化的提示词定义与渲染
 *
 * 背景：提示词曾硬编码在 `ai-service.ts` 的 buildXxxPrompt 里，
 * 改一句提示词就要走一次代码发布。本模块把「GitHub 单条摘要」
 * 提示词抽成带 `{{变量}}` 占位符的模板，存库后可在设置页手动改，
 * 生效无需重新部署。
 *
 * 分层：
 * - 本模块是纯函数（无 DB、无 IO）：模板常量 + 渲染，可被单测直接覆盖
 * - 存取走 `db/prompt-repo.ts`；实际调用方是 `ai-service.ts`
 */

/** 提示词键。预留命名空间，后续批量摘要/主题聚合可照此扩展 */
export const GITHUB_SINGLE_SUMMARY_KEY = 'github-single-summary'

/** 模板长度上限（字符）。保护 DB 字段与 LLM 上下文不被意外撑爆 */
export const PROMPT_TEMPLATE_MAX_LENGTH = 20_000

/** README 截断长度（字符）。与历史行为一致：开头保留核心信息 */
export const PROMPT_README_MAX_CHARS = 24_000

/**
 * GitHub 单条摘要的默认模板。
 *
 * 与历史硬编码 prompt 逐字等价（标题行 / keyInfo 行 / README 块 /
 * 要求 / JSON 结构说明），只是把数据点换成了 `{{变量}}`。
 * 因此「未定制」时的 AI 行为与过去完全一致，零回归。
 */
export const DEFAULT_GITHUB_SINGLE_SUMMARY_TEMPLATE = `请用中文详细分析以下 GitHub 仓库内容。
仓库: {{title}}
仓库地址: {{url}}
Stars: {{stars}}
{{readme_block}}
要求：
- 摘要：详细概括仓库核心内容，包含关键背景和上下文，突出技术要点、应用场景与特性
要求：同时输出摘要与详情
- 摘要：一句话概括仓库核心内容
- 详情：保留重要细节、技术要点、应用场景、特性
严格按以下 JSON 结构输出：
{"summary":"一句话概括","details":"补充信息"}
- 不要编造原文未提供的信息
- 保留原文中的具体数据、技术术语、关键信息`

/** 模板变量说明（设置页展示给用户看） */
export const GITHUB_SINGLE_SUMMARY_VARIABLES: Array<{ name: string; desc: string }> = [
  { name: 'id', desc: '新闻 ID（如 github:owner/repo），原样返回' },
  { name: 'title', desc: '仓库标题，无标题时为「无」' },
  { name: 'key_info', desc: '描述 / 语言 / Stars 等关键信息行（缺失项自动省略）' },
  { name: 'readme_block', desc: 'README 全文块（自动截断至前 24000 字符，无 README 时为空）' },
  { name: 'description', desc: '仓库描述（可能为空）' },
  { name: 'language', desc: '主要语言（可能为空）' },
  { name: 'stars', desc: 'Stars 数（可能为空）' },
  { name: 'stars_today', desc: '今日新增 Stars（可能为空）' },
  { name: 'readme', desc: 'README 原文（已截断，不含标题包装）' },
]

/** 校验模板。返回 null 表示通过，否则返回给用户看的错误信息 */
export function validatePromptTemplate(template: unknown): string | null {
  if (typeof template !== 'string' || template.trim().length === 0) {
    return '模板不能为空'
  }
  if (template.length > PROMPT_TEMPLATE_MAX_LENGTH) {
    return `模板过长（${template.length} 字符），上限为 ${PROMPT_TEMPLATE_MAX_LENGTH} 字符`
  }
  return null
}

/**
 * 渲染模板：把 `{{变量}}` 替换为实际值。
 *
 * - 未提供值的变量替换为空字符串（缺失字段不污染 prompt）
 * - 模板里写错的未知变量同样置空，避免 `{{typo}}` 原样喂给模型
 */
export function renderTemplate(
  template: string,
  vars: Record<string, string | number | null | undefined>,
): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, name: string) => {
    const value = vars[name]
    if (value === null || value === undefined) return ''
    return String(value)
  })
}

export interface GithubSingleSummaryVars {
  id: string
  title: string | null
  rawData: Record<string, unknown>
}

/** 从 RawItem 组装 GitHub 单条摘要模板的全部变量（含 README 截断） */
export function buildGithubSingleSummaryVars(
  item: GithubSingleSummaryVars,
): Record<string, string> {
  const data = item.rawData
  const asText = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' ? String(v) : ''

  const description = asText(data.description)
  const language = asText(data.language)
  const stars = asText(data.stars)
  const starsToday = asText(data.starsToday)
  const url =
    typeof data.url === 'string' && data.url
      ? data.url
      : item.title
        ? `https://github.com/${item.title}`
        : ''

  // 缺失项自动省略：判定用原始值（与历史硬编码一致，如 stars=0 时省略该行）
  let keyInfo = ''
  if (data.description) keyInfo += `描述: ${description}\n`
  if (data.language) keyInfo += `语言: ${language}\n`
  if (data.stars) keyInfo += `Stars: ${stars}\n`
  if (data.starsToday) keyInfo += `今日新增 Stars: ${starsToday}\n`

  const rawReadme = typeof data.readme === 'string' ? data.readme : ''
  const readme = rawReadme.slice(0, PROMPT_README_MAX_CHARS)
  // README 可能极大（数十万字符），超出多数模型的上下文上限会导致整条失败；
  // 故截取前 24000 字符，保留项目核心信息（开头通常含简介/特性/用法）。
  const readmeBlock = rawReadme
    ? `\nREADME 全文（可能含 HTML，忽略其中的图片/徽章/样式）：\n${readme}${rawReadme.length > PROMPT_README_MAX_CHARS ? `\n\n[README 过长，已截断至前 ${PROMPT_README_MAX_CHARS} 字符]` : ''}\n`
    : ''

  return {
    id: item.id,
    title: item.title || '无',
    url,
    description,
    language,
    stars,
    stars_today: starsToday,
    readme,
    key_info: keyInfo,
    readme_block: readmeBlock,
  }
}

// ─── 批量摘要模板（X / Product Hunt）──────────────────────
//
// 为什么按源分 key（而不是共用一套）：X 是推文（短文本 + 点赞转发），
// PH 是产品（标语 + 描述 + 票数），两类内容的「值得说什么」完全不同。
// 共用一个模板意味着为 X 调的措辞会同时改变 PH 的产出。
// 未登记的源回落到 DEFAULT_BATCH_SUMMARY_TEMPLATE（与历史硬编码逐字等价），
// 新增数据源时只需在 BATCH_SUMMARY_TEMPLATES_BY_SOURCE 里加一行。

/**
 * X 的提示词 key。
 *
 * 刻意不复用旧的 `twitter-batch-summary`：那个 key 的词义是「批量摘要」，
 * 生产库若存过定制模板（不含筛选指令），改默认值也压不过它 —— 筛选会静默失效。
 * 换新 key 让新语义从干净的默认模板开始；旧行留在库里不参与运行时（ADR-0015）。
 */
export const TWITTER_FILTER_SUMMARY_KEY = 'twitter-filter-summary'
export const PRODUCTHUNT_BATCH_SUMMARY_KEY = 'producthunt-batch-summary'

/**
 * 批量摘要的默认模板。
 *
 * 与历史硬编码（ai-service.ts 的 buildBatchPrompt 正文）逐字等价，
 * 只是把条数/条目块换成了 `{{变量}}` —— 未定制时 AI 行为零回归。
 */
export const DEFAULT_BATCH_SUMMARY_TEMPLATE = `请用中文详细分析以下 {{count}} 条内容。
{{items}}
要求：
- 每条返回 id、摘要、重点
- 摘要：详细概括核心内容，包含关键背景和上下文
- 重点：提取所有重要细节、技术要点、应用场景
严格按以下 JSON 结构输出（顶层 key 必须是 results，数组里每个对象三个字段）：
{"results":[{"id":"完整ID","summary":"一句话概括","details":"补充信息"}]}
- 保留原文中的具体数据、技术术语、关键信息
- 按顺序返回，不要遗漏任何一条`

/**
 * X / Twitter 的默认模板：**筛选 + 摘要一次完成**（ADR-0015）。
 *
 * 与 PH 的默认模板刻意不同：推文是时间线流，噪声比例高，
 * 而关键词白名单既漏收又误收（`includes('ai')` 会命中 said / wait / email）。
 * 所以把「要不要收录」交给模型，并在同一轮调用里给收录的条目生成摘要：
 * 模型没返回的条目 = 判定不收录，抓取管线不会把它写进 raw_items。
 */
export const DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE = `请从以下 {{count}} 条推文中，筛选出值得收录的内容，并为收录的每一条生成中文摘要。
{{items}}
筛选标准：
- 收录：AI / 编程 / 开源 / 互联网产品 / 创业 / 硬件 / 科技行业动态，且包含具体信息（工具、模型、论文、数据、经验、明确观点）
- 丢弃：日常生活、闲聊、情绪发泄、广告、抽奖、求关注、无信息量的短句、纯链接且无可读信息、重复内容
- 每条独立判断，不要为了凑数而保留；宁可少而准
只对收录的条目返回结果；判定不收录的条目不要出现在结果里。
要求：
- 摘要：一句话概括核心信息（含关键主体与结论）
- 重点：补充具体细节、数据、观点
严格按以下 JSON 结构输出（顶层 key 必须是 results）：
{"results":[{"id":"完整ID","summary":"一句话概括","details":"补充信息"}]}
- id 必须原样照抄条目中 ID: 后面的完整值
- 不要编造原文未提供的信息`
/** 批量摘要模板的变量说明（设置页展示） */
export const BATCH_SUMMARY_VARIABLES: Array<{ name: string; desc: string }> = [
  { name: 'source_name', desc: '数据源显示名，如「X / Twitter」「Product Hunt」' },
  { name: 'count', desc: '本次要分析的条数' },
  { name: 'items', desc: '已排版好的条目块（每条含 ID / 标题 / 可用的字段行，缺失项自动省略）' },
]

/** 一个批量源用哪套模板。新增数据源：加一行即可，别处无需改动 */
export interface BatchSummaryTemplateConfig {
  key: string
  sourceName: string
  defaultTemplate: string
  variables: Array<{ name: string; desc: string }>
}

export const BATCH_SUMMARY_TEMPLATES_BY_SOURCE: Record<string, BatchSummaryTemplateConfig> = {
  twitter: {
    key: TWITTER_FILTER_SUMMARY_KEY,
    sourceName: 'X / Twitter',
    defaultTemplate: DEFAULT_TWITTER_BATCH_SUMMARY_TEMPLATE,
    variables: BATCH_SUMMARY_VARIABLES,
  },
  producthunt: {
    key: PRODUCTHUNT_BATCH_SUMMARY_KEY,
    sourceName: 'Product Hunt',
    defaultTemplate: DEFAULT_BATCH_SUMMARY_TEMPLATE,
    variables: BATCH_SUMMARY_VARIABLES,
  },
}

/** 按源取模板配置；未登记的源返回 null（调用方回落到默认模板） */
export function getBatchTemplateConfig(
  source: string | undefined,
): BatchSummaryTemplateConfig | null {
  if (!source) return null
  return BATCH_SUMMARY_TEMPLATES_BY_SOURCE[source] ?? null
}

export interface BatchItemLike {
  id: string
  /** 可选：Source 层的 RawItem 把 title 定义为可选（有些源确实没有标题） */
  title?: string | null
  rawData: unknown
}

/**
 * 把 N 条内容排版成统一的条目块。
 *
 * 字段按「通用名 → 值」逐行输出，缺失项自动省略（与 GitHub 单条摘要的
 * key_info 同一套约定）。X 的 text / likes / retweets 与 PH 的 tagline /
 * votes / comments 都走这里，模板本身只关心 {{items}} 整块。
 */
export function formatBatchItems(items: BatchItemLike[]): string {
  const asText = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' ? String(v) : ''

  return items
    .map((item, i) => {
      const data = (item.rawData ?? {}) as Record<string, unknown>
      const lines: string[] = [`[${i + 1}] ID: ${item.id}`, `标题: ${item.title || '无'}`]

      // 判定用**原始值**而非字符串化后的值：数值 0 视为「没有」（与历史硬编码
      // `if (data.stars)` 及 GitHub 单条的省略惯例一致），避免多出「Stars: 0」这类噪音行
      const push = (label: string, raw: unknown) => {
        if (!raw) return
        const text = asText(raw)
        if (text) lines.push(`${label}: ${text}`)
      }

      push('作者', data.username ?? data.author)
      push('描述', data.description)
      push('标语', data.tagline)
      push('内容', data.text)
      push('语言', data.language)
      push('Stars', data.stars)

      const engagement: string[] = []
      const stat = (label: string, raw: unknown) => {
        if (!raw) return
        const text = asText(raw)
        if (text) engagement.push(`${label} ${text}`)
      }
      stat('点赞', data.likes)
      stat('转发', data.retweets)
      stat('票数', data.votes)
      stat('评论', data.comments)
      if (engagement.length > 0) lines.push(`互动: ${engagement.join(' · ')}`)

      // 每条以换行收尾：模板里 {{items}} 独占一行，收尾换行保证
      // 「最后一条」与「要求：」之间仍有空行（与历史硬编码逐字一致）
      return `${lines.join('\n')}\n`
    })
    .join('\n---\n')
}

/** 组装批量摘要模板的全部变量 */
export function buildBatchSummaryVars(
  items: BatchItemLike[],
  sourceName: string,
): Record<string, string> {
  return {
    source_name: sourceName,
    count: String(items.length),
    items: formatBatchItems(items),
  }
}

/** 反查：批量模板 key 对应哪个数据源（设置页按 key 取数用） */
export function getSourceForBatchKey(key: string): string | null {
  for (const [source, cfg] of Object.entries(BATCH_SUMMARY_TEMPLATES_BY_SOURCE)) {
    if (cfg.key === key) return source
  }
  return null
}

/** 全部批量模板配置（设置页渲染页签、API 校验 key 用） */
export function allBatchTemplateConfigs(): BatchSummaryTemplateConfig[] {
  return Object.values(BATCH_SUMMARY_TEMPLATES_BY_SOURCE)
}
