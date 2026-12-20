'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, FlaskConical, Lock, Play, RotateCcw, Save, TriangleAlert } from 'lucide-react'
import { getAdminToken, adminFetch } from '@/lib/admin-token'

/**
 * AI 提示词编辑岛（Client Island）
 *
 * - 访客：只读提示 + 管理员登录入口（token 存 localStorage，复用全站约定）
 * - 管理员：按页签切换 GitHub 单条摘要 / X 过滤+摘要 / Product Hunt 批量，
 *   各自可查看、编辑、保存、恢复默认，并用草稿跑一次真实效果测试
 * - 无 token 时不发任何请求（公开页别给后端添噪音）
 *
 * 为什么用页签而不是三块并排：本页是移动端优先设计，三个 14 行 textarea
 * 堆叠会把页面拉长到两屏以上；页签让「当前在改哪一套」也一目了然。
 * 切换页签不会丢失未保存的草稿（drafts 按 key 分开存）。
 */

interface PromptPayload {
  key: string
  template: string
  isCustom: boolean
  maxLength: number
  variables: Array<{ name: string; desc: string }>
}

/**
 * 页签定义。测试入口分两类：
 * - url：GitHub 单条摘要，需要用户给一个仓库链接（要现拉 README）
 * - batch：X / PH 一次抓 N 条，数据直接从库里取最近 N 条，点按钮即可
 */
const TABS = [
  { key: 'github-single-summary', label: 'GitHub 单条', test: 'url' as const },
  { key: 'twitter-filter-summary', label: 'X 过滤+摘要', test: 'batch' as const },
  { key: 'producthunt-batch-summary', label: 'PH 批量', test: 'batch' as const },
]
const KEY_LABELS: Record<string, string> = Object.fromEntries(TABS.map((t) => [t.key, t.label]))

/** 批量测试一次取多少条：对齐 X 抓取上限（20），也是真实一次富化的量级 */
const BATCH_TEST_SIZE = 20

interface SingleTestResult {
  summary: string
  details: string
  raw: string
  renderedPrompt: string
  repo: { fullName: string; url: string; description: string; language: string; stars: number }
  durationMs: number
}

interface BatchTestResult {
  sourceName: string
  itemCount: number
  results: Array<{ id: string; title: string | null; summary: string; details: string }>
  missing: Array<{ id: string; title: string | null }>
  raw: string
  renderedPrompt: string
  durationMs: number
  /** 数据来源：X 为最近一次抓取快照（含被过滤的原文），其余源为库内最近 N 条 */
  dataSource?: 'snapshot' | 'db'
  snapshotAt?: number | null
  /** 客户端生成的运行标识：每次测试递增，用作结果面板的 key（换结果即重置选中项） */
  runId: number
}

export default function PromptEditor() {
  const [token, setToken] = useState<string | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [loginError, setLoginError] = useState(false)
  const [activeKey, setActiveKey] = useState(TABS[0].key)
  const [payload, setPayload] = useState<PromptPayload | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  /**
   * 每个 key 上一次从服务端拿到的模板：用来判断草稿是否被改过。
   * 用 ref 而非 state——它只在 load 里被读，改动它不该触发重渲染，
   * 也就不会让 load 的依赖数组随每次保存而变。
   */
  const loadedRef = useRef<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [testUrl, setTestUrl] = useState('')
  const [testing, setTesting] = useState(false)
  const [singleResult, setSingleResult] = useState<SingleTestResult | null>(null)
  const [batchResult, setBatchResult] = useState<BatchTestResult | null>(null)
  const [testError, setTestError] = useState<string | null>(null)

  const activeTab = TABS.find((t) => t.key === activeKey) ?? TABS[0]
  const draft = drafts[activeKey] ?? ''

  useEffect(() => {
    setToken(getAdminToken())
  }, [])

  const load = useCallback(async (key: string) => {
    setLoading(true)
    setMessage(null)
    try {
      const res = await adminFetch(`/api/admin/prompts?key=${encodeURIComponent(key)}`)
      if (res.status === 403) {
        setToken(null)
        setPayload(null)
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as PromptPayload
      setPayload(data)
      // 只在「没有草稿」或「草稿未被改过」时才用服务端版本覆盖：
      // 切页签会重新拉取，若无条件覆盖，用户在别的页签的未保存改动会被悄悄冲掉
      setDrafts((prev) => {
        const current = prev[key]
        const untouched = current === undefined || current === loadedRef.current[key]
        return untouched ? { ...prev, [key]: data.template } : prev
      })
      loadedRef.current = { ...loadedRef.current, [key]: data.template }
    } catch {
      setMessage({ kind: 'err', text: '模板加载失败，请稍后重试' })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (token) void load(activeKey)
  }, [token, activeKey, load])

  /** 切页签时清掉上一个页签的测试结果，避免串台 */
  const switchTab = (key: string) => {
    if (key === activeKey) return
    setActiveKey(key)
    setMessage(null)
    setTestError(null)
    setSingleResult(null)
    setBatchResult(null)
  }

  /** 用输入的 token 试读一次：读得出来才是真管理员（与 Header 登录语义一致） */
  const handleLogin = async () => {
    const t = tokenInput.trim()
    if (!t) return
    setLoginError(false)
    setMessage(null)
    try {
      const res = await fetch(`/api/admin/prompts?key=${encodeURIComponent(activeKey)}`, {
        headers: { 'Content-Type': 'application/json', 'x-admin-token': t },
      })
      if (!res.ok) {
        setLoginError(true)
        return
      }
      const { setAdminToken } = await import('@/lib/admin-token')
      setAdminToken(t)
      setToken(t)
      setTokenInput('')
    } catch {
      setLoginError(true)
    }
  }

  const handleSave = async () => {
    if (!payload || saving) return
    setSaving(true)
    setMessage(null)
    try {
      const res = await adminFetch('/api/admin/prompts', {
        method: 'PUT',
        body: JSON.stringify({ key: payload.key, template: draft }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setMessage({
          kind: 'err',
          text: (data as { error?: string }).error || `保存失败（HTTP ${res.status}）`,
        })
        return
      }
      setPayload({ ...payload, template: draft.trim(), isCustom: true })
      setDrafts((prev) => ({ ...prev, [payload.key]: draft.trim() }))
      loadedRef.current = { ...loadedRef.current, [payload.key]: draft.trim() }
      setMessage({ kind: 'ok', text: '已保存，下次 AI 富化运行时生效（60 秒内）' })
    } catch {
      setMessage({ kind: 'err', text: '保存失败，请检查网络后重试' })
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (!payload || saving) return
    setSaving(true)
    setMessage(null)
    try {
      const res = await adminFetch(`/api/admin/prompts?key=${payload.key}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      await load(payload.key)
      setMessage({ kind: 'ok', text: '已恢复默认模板' })
    } catch {
      setMessage({ kind: 'err', text: '恢复失败，请稍后重试' })
    } finally {
      setSaving(false)
    }
  }

  /** 网关层的兜底文案：拿不到服务端 JSON 时，别给用户秃状态码 */
  const fallbackFor = (status: number, isBatch: boolean) =>
    status === 504
      ? '请求超时：AI 调用超过网关时限，可减少条数或简化模板后重试'
      : status === 503
        ? '服务暂不可用，请稍后重试'
        : status === 409
          ? '库里还没有该源的数据，先跑一次抓取再回来测模板'
          : isBatch
            ? '网关无响应（函数可能超时），请重试；多次出现可减少条数后重试'
            : '网关无响应（函数可能超时），请重试；多次出现可简化模板后重试'

  /** 效果测试（GitHub 单条）：用草稿模板对真实仓库跑一次 AI */
  const handleSingleTest = async () => {
    if (!payload || testing || !testUrl.trim()) return
    setTesting(true)
    setTestError(null)
    setSingleResult(null)
    try {
      const res = await adminFetch('/api/admin/prompts/test', {
        method: 'POST',
        body: JSON.stringify({ key: payload.key, template: draft, url: testUrl.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setTestError(
          (data as { error?: string }).error ||
            `${fallbackFor(res.status, false)}（HTTP ${res.status}）`,
        )
        return
      }
      setSingleResult(data as SingleTestResult)
    } catch {
      setTestError('测试失败，请检查网络后重试')
    } finally {
      setTesting(false)
    }
  }

  /** 效果测试（X / PH 批量）：数据从库里取最近 N 条，不用粘任何链接 */
  const handleBatchTest = async () => {
    if (!payload || testing) return
    setTesting(true)
    setTestError(null)
    setBatchResult(null)
    try {
      const res = await adminFetch('/api/admin/prompts/batch-test', {
        method: 'POST',
        body: JSON.stringify({ key: payload.key, template: draft, limit: BATCH_TEST_SIZE }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setTestError(
          (data as { error?: string }).error ||
            `${fallbackFor(res.status, true)}（HTTP ${res.status}）`,
        )
        return
      }
      setBatchResult({ ...(data as Omit<BatchTestResult, 'runId'>), runId: Date.now() })
    } catch {
      setTestError('测试失败，请检查网络后重试')
    } finally {
      setTesting(false)
    }
  }

  const dirty = payload !== null && draft !== payload.template

  return (
    <section
      aria-label="AI 提示词配置"
      className="mt-6 rounded-xl border border-stone-200 bg-white p-4 sm:p-6"
    >
      <div className="flex min-w-0 items-start gap-3 sm:gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-stone-100">
          <FlaskConical className="h-5 w-5 text-stone-600" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-stone-900 sm:text-lg">AI 提示词</h2>
          <p className="mt-1 text-sm text-stone-500">
            {payload
              ? (KEY_LABELS[payload.key] ?? payload.key)
              : (KEY_LABELS[activeKey] ?? activeKey)}
            {payload && (
              <span
                className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${
                  payload.isCustom ? 'bg-amber-50 text-amber-700' : 'bg-stone-100 text-stone-500'
                }`}
              >
                {payload.isCustom ? '已定制' : '默认模板'}
              </span>
            )}
          </p>
        </div>
      </div>

      {!token ? (
        <div className="mt-4">
          <p className="flex items-center gap-2 text-sm text-stone-500">
            <Lock className="h-4 w-4 shrink-0" aria-hidden />
            提示词修改需要管理员权限，查看当前模板请先登录
          </p>
          <div className="mt-3 flex gap-2">
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => {
                setTokenInput(e.target.value)
                setLoginError(false)
              }}
              onKeyDown={(e) => e.key === 'Enter' && void handleLogin()}
              placeholder="输入管理员 Token"
              aria-label="管理员 Token"
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-stone-300 px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-red-500 sm:text-sm"
            />
            <button
              onClick={() => void handleLogin()}
              className="min-h-11 shrink-0 rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-stone-700"
            >
              解锁
            </button>
          </div>
          {loginError && <p className="mt-2 text-xs text-red-600">Token 错误，请重试</p>}
        </div>
      ) : (
        <>
          {/* 页签：登一次管三套模板 */}
          <div
            role="tablist"
            aria-label="提示词类型"
            className="mt-4 flex flex-wrap gap-1 rounded-lg bg-stone-100 p-1"
          >
            {TABS.map((tab) => (
              <button
                key={tab.key}
                role="tab"
                aria-selected={tab.key === activeKey}
                onClick={() => switchTab(tab.key)}
                className={`min-h-11 flex-1 whitespace-nowrap rounded-md px-2 py-2 text-xs font-medium transition-colors sm:px-3 sm:text-sm ${
                  tab.key === activeKey
                    ? 'bg-white text-stone-900 shadow-sm'
                    : 'text-stone-500 hover:text-stone-700'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {loading || !payload ? (
            <p className="mt-4 text-sm text-stone-400">
              {message?.kind === 'err' ? message.text : '模板加载中…'}
            </p>
          ) : (
            <div className="mt-4">
              <label htmlFor="prompt-template" className="mb-2 block text-xs text-stone-500">
                模板正文（可用变量见下方说明；`{'{{变量}}'}` 会被替换为实际内容）
              </label>
              <textarea
                id="prompt-template"
                value={draft}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [activeKey]: e.target.value }))}
                rows={14}
                spellCheck={false}
                className="w-full rounded-lg border border-stone-300 px-3 py-2 font-mono text-xs leading-relaxed text-stone-800 focus:outline-none focus:ring-2 focus:ring-red-500 sm:text-sm"
              />
              <p className="mt-1 text-right text-xs tabular-nums text-stone-400">
                {draft.length} / {payload.maxLength} 字符
              </p>

              <div className="mt-2 rounded-lg bg-stone-50 px-3 py-2">
                <p className="text-xs font-medium text-stone-600">可用变量</p>
                <ul className="mt-1 space-y-0.5">
                  {payload.variables.map((v) => (
                    <li key={v.name} className="font-mono text-xs text-stone-500">
                      <code className="text-stone-700">{`{{${v.name}}}`}</code>
                      <span className="font-sans"> — {v.desc}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {message && (
                <p
                  className={`mt-3 text-sm ${message.kind === 'ok' ? 'text-emerald-600' : 'text-red-600'}`}
                  role="status"
                >
                  {message.text}
                </p>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button
                  onClick={() => void handleSave()}
                  disabled={!dirty || saving}
                  className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-stone-700 disabled:opacity-40"
                >
                  <Save className="h-4 w-4" aria-hidden />
                  {saving ? '保存中…' : '保存模板'}
                </button>
                {payload.isCustom && (
                  <button
                    onClick={() => void handleReset()}
                    disabled={saving}
                    className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-stone-100 px-4 py-2 text-sm font-medium text-stone-600 transition-colors hover:bg-stone-200 disabled:opacity-40"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden />
                    恢复默认
                  </button>
                )}
                {!dirty && (
                  <span className="text-xs text-stone-400">未改动时保存按钮不可点，避免空写库</span>
                )}
              </div>

              <div className="mt-6 border-t border-stone-100 pt-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-stone-900">
                  <Play className="h-4 w-4" aria-hidden />
                  效果测试
                </h3>

                {activeTab.test === 'url' ? (
                  <>
                    <p className="mt-1 text-xs text-stone-500">
                      用上方文本框里的模板（未保存也可测）对一个真实仓库跑一次 AI。 每次测试消耗一次
                      AI 调用，tokens 计入运维仪表盘的单条摘要测试项。
                    </p>
                    <div className="mt-3 flex gap-2">
                      <input
                        type="url"
                        value={testUrl}
                        onChange={(e) => setTestUrl(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleSingleTest()}
                        placeholder="粘贴 GitHub 仓库链接，如 https://github.com/owner/repo"
                        aria-label="测试用 GitHub 仓库链接"
                        className="min-h-11 min-w-0 flex-1 rounded-lg border border-stone-300 px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-red-500 sm:text-sm"
                      />
                      <button
                        onClick={() => void handleSingleTest()}
                        disabled={!testUrl.trim() || testing}
                        className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-stone-700 disabled:opacity-40"
                      >
                        <Play className="h-4 w-4" aria-hidden />
                        {testing ? '测试中…' : '测试'}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    {activeKey === 'twitter-filter-summary' && (
                      <p className="mt-1 text-xs text-amber-700">
                        X
                        的模板同时承担筛选：模型没有返回的条目会被判定为「不收录」，抓取时直接不写库。
                      </p>
                    )}
                    <p className="mt-1 text-xs text-stone-500">
                      {activeKey === 'twitter-filter-summary'
                        ? `直接用上方文本框里的模板（未保存也可测）跑一次真实 AI：数据取最近一次抓取的原始快照（含被过滤掉的推文，取前 ${BATCH_TEST_SIZE} 条），不用粘链接。`
                        : `直接用上方文本框里的模板（未保存也可测）跑一次真实 AI：数据取库里该源最近的 ${BATCH_TEST_SIZE} 条，不用粘链接。`}{' '}
                      每次测试消耗一次 AI 调用（约等于一次真实富化的 token 量），tokens
                      计入运维仪表盘的批量摘要测试项。
                    </p>
                    <div className="mt-3">
                      <button
                        onClick={() => void handleBatchTest()}
                        disabled={testing}
                        className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-stone-700 disabled:opacity-40"
                      >
                        <Play className="h-4 w-4" aria-hidden />
                        {testing ? '测试中…' : `跑一次（${BATCH_TEST_SIZE} 条）`}
                      </button>
                    </div>
                  </>
                )}

                {testing && (
                  <p className="mt-3 text-sm text-stone-500" role="status">
                    {activeTab.test === 'url'
                      ? '正在拉取仓库并调用 AI，约需十几秒…'
                      : `正在取库内最近 ${BATCH_TEST_SIZE} 条并调用 AI，约需十几秒…`}
                  </p>
                )}
                {testError && (
                  <p className="mt-3 text-sm text-red-600" role="alert">
                    {testError}
                  </p>
                )}

                {singleResult && (
                  <div className="mt-3 rounded-lg border border-stone-200 bg-stone-50 p-3 sm:p-4">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <a
                        href={singleResult.repo.url}
                        target="_blank"
                        rel="noreferrer"
                        className="break-all text-sm font-semibold text-stone-900 underline decoration-stone-300 underline-offset-2 hover:decoration-stone-500"
                      >
                        {singleResult.repo.fullName}
                      </a>
                      <span className="text-xs tabular-nums text-stone-400">
                        {(singleResult.durationMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                    {singleResult.repo.description && (
                      <p className="mt-1 text-xs text-stone-500">{singleResult.repo.description}</p>
                    )}
                    <p className="mt-3 text-sm font-medium text-stone-900">摘要</p>
                    <p className="mt-1 whitespace-pre-wrap text-sm text-stone-700">
                      {singleResult.summary}
                    </p>
                    {singleResult.details && (
                      <>
                        <p className="mt-3 text-sm font-medium text-stone-900">详情</p>
                        <p className="mt-1 whitespace-pre-wrap text-sm text-stone-700">
                          {singleResult.details}
                        </p>
                      </>
                    )}
                    {singleResult.raw && (
                      <details className="mt-3">
                        <summary className="cursor-pointer text-xs text-stone-500 hover:text-stone-700">
                          查看模型返回的原始内容
                        </summary>
                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-3 font-mono text-xs leading-relaxed text-stone-100">
                          {singleResult.raw}
                        </pre>
                      </details>
                    )}
                    <details className="mt-3">
                      <summary className="cursor-pointer text-xs text-stone-500 hover:text-stone-700">
                        查看实际发给 AI 的完整 prompt
                      </summary>
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-3 font-mono text-xs leading-relaxed text-stone-100">
                        {singleResult.renderedPrompt}
                      </pre>
                    </details>
                  </div>
                )}

                {batchResult && <BatchResultPanel key={batchResult.runId} result={batchResult} />}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}

/**
 * 批量效果测试的结果面板 —— 「左列表 + 右详情」。
 *
 * 为什么不是平铺：一次测 20 条，每条三段文字，平铺要滚 5 屏，
 * 而且没有任何「哪条有问题」的信号。左栏列出全部条目（含模型漏掉的，
 * 单独标黄），右栏只渲染当前选中那条的全文 —— 首屏即可看全 20 个标题，
 * 逐条核对时也不用来回滚动。
 *
 * 移动端退化为上下两块：窄屏左右分栏会把两边都压到没法读。
 * 上栏是一条横向滑动的「条目条」（不是竖向内滚动）——竖向内滚动
 * 会把某一项正好切成两半，看着像渲染坏了。
 */
/** 快照时间展示：月-日 时:分（本地时区，够用且不引入依赖） */
function formatSnapshotTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function BatchResultPanel({ result }: { result: BatchTestResult }) {
  // 漏条也进列表：它是调模板时最该看见的东西，单独排在末尾并标黄
  const rows: Array<{
    id: string
    title: string | null
    summary: string
    details: string
    missing: boolean
  }> = [
    ...result.results.map((r) => ({ ...r, missing: false })),
    ...result.missing.map((m) => ({ ...m, summary: '', details: '', missing: true })),
  ]
  const [activeId, setActiveId] = useState<string | null>(rows[0]?.id ?? null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const active = rows.find((r) => r.id === activeId) ?? rows[0]
  const allReturned = result.missing.length === 0
  /** X 源的「没返回」= 判定不收录（会被丢弃），不是模型漏条 */
  const isFiltering = result.sourceName === 'X / Twitter'

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
      setTimeout(() => setCopiedId(null), 1200)
    } catch {
      // 剪贴板被拒（非 https / 用户拒绝）时不报错打断调模板，静默即可
    }
  }

  return (
    <div className="mt-3 overflow-hidden rounded-lg border border-stone-200 bg-white">
      {/* 头部：源 + 元信息 + 统计 */}
      <div className="border-b border-stone-100 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="font-serif text-base font-semibold text-stone-900">
            {result.sourceName}
          </span>
          <span className="text-xs text-stone-500">
            取 {result.itemCount} 条 · 模型返回 {result.results.length} 条
          </span>
          <span className="ml-auto text-xs tabular-nums text-stone-400">
            {(result.durationMs / 1000).toFixed(1)}s
          </span>
        </div>
        {result.dataSource === 'snapshot' && result.snapshotAt && (
          <p className="mt-1 text-xs text-stone-500">
            数据来自最近一次抓取快照（{formatSnapshotTime(result.snapshotAt)}
            ，含被过滤的原始推文）
          </p>
        )}
        <div className="mt-2 flex flex-wrap gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${
              allReturned ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${allReturned ? 'bg-emerald-500' : 'bg-amber-500'}`}
              aria-hidden
            />
            {allReturned
              ? '全部返回'
              : `${isFiltering ? '过滤' : '漏'} ${result.missing.length} 条`}
          </span>
          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs tabular-nums text-stone-600">
            共 {rows.length} 条
          </span>
        </div>
      </div>

      {/* 主体：左列表 + 右详情 */}
      <div className="grid grid-cols-1 sm:grid-cols-[220px_minmax(0,1fr)]">
        {/*
          移动端：横向滚动的一行「条目条」，避免竖向内滚动把某一项切成两半
          （实测 max-height 会正好切断第 4 条，看起来像渲染坏了）。
          桌面端：竖向列表 + 右侧详情，符合 C 方案。
        */}
        <nav
          aria-label="测试结果条目列表"
          className="flex gap-1 overflow-x-auto border-b border-stone-100 p-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:block sm:max-h-[380px] sm:overflow-y-auto sm:border-b-0 sm:border-r"
        >
          {rows.map((r, i) => {
            const isActive = r.id === active?.id
            return (
              <button
                key={r.id}
                onClick={() => setActiveId(r.id)}
                aria-current={isActive}
                className={`flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-left transition-colors sm:mt-0 sm:block sm:h-auto sm:w-full sm:whitespace-normal sm:px-2.5 sm:py-2 ${
                  isActive ? 'bg-stone-100' : 'hover:bg-stone-50'
                }`}
              >
                <span className="flex items-baseline gap-1.5">
                  <span className="font-mono text-[10px] tabular-nums text-stone-400">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <span
                    className={`max-w-[9rem] truncate text-[13px] font-medium sm:max-w-none ${
                      r.missing ? 'text-amber-700' : 'text-stone-900'
                    }`}
                  >
                    {r.title || r.id}
                  </span>
                </span>
                {/* 摘要行只在桌面端显示：手机上它是第二个信息层，塞进横向条会挤成一团 */}
                <span className="mt-0.5 hidden truncate text-[11.5px] text-stone-400 sm:block">
                  {r.missing ? '模型未返回' : r.summary || '（空摘要）'}
                </span>
              </button>
            )
          })}
        </nav>

        <div className="p-3 sm:p-4">
          {active ? (
            <>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <h4 className="break-all font-serif text-lg font-semibold leading-snug text-stone-900">
                  {active.title || active.id}
                </h4>
                <code className="font-mono text-[11px] text-stone-400">{active.id}</code>
                <button
                  onClick={() => void copyId(active.id)}
                  className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-700"
                >
                  {copiedId === active.id ? (
                    <>
                      <Check className="h-3 w-3" aria-hidden /> 已复制
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden /> 复制 ID
                    </>
                  )}
                </button>
              </div>

              {active.missing ? (
                <p className="mt-3 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-[13px] text-amber-800">
                  <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  {isFiltering
                    ? '模型没有返回这一条，说明它被判定为「不收录」（X 源会在抓取时直接丢弃，不写库）。'
                    : '模型没有返回这一条的结果。调模板时常见原因是「要求按顺序返回」不够明确，或分批时该条被截断。'}
                </p>
              ) : (
                <>
                  <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-stone-400">
                    摘要
                  </p>
                  <p className="mt-0.5 whitespace-pre-wrap text-sm leading-relaxed text-stone-700">
                    {active.summary || '（模型给出空摘要）'}
                  </p>
                  <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-stone-400">
                    详情
                  </p>
                  <p className="mt-0.5 whitespace-pre-wrap text-[13px] leading-relaxed text-stone-600">
                    {active.details || '（模型未给出详情）'}
                  </p>
                </>
              )}
            </>
          ) : (
            <p className="text-sm text-stone-400">没有可展示的条目</p>
          )}
        </div>
      </div>

      {/* 原始返回 / 渲染后的 prompt：默认折叠 */}
      <div className="border-t border-stone-100 px-3 py-2 sm:px-4">
        {result.raw && (
          <details>
            <summary className="cursor-pointer py-1 text-xs text-stone-500 hover:text-stone-700">
              查看模型返回的原始内容
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-3 font-mono text-xs leading-relaxed text-stone-100">
              {result.raw}
            </pre>
          </details>
        )}
        <details>
          <summary className="cursor-pointer py-1 text-xs text-stone-500 hover:text-stone-700">
            查看实际发给 AI 的完整 prompt
          </summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-3 font-mono text-xs leading-relaxed text-stone-100">
            {result.renderedPrompt}
          </pre>
        </details>
      </div>
    </div>
  )
}
