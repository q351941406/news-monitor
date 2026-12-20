// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import PromptEditor from '../PromptEditor'

const payload = {
  key: 'github-single-summary',
  template: '默认模板正文 {{title}}',
  isCustom: false,
  maxLength: 20000,
  variables: [{ name: 'title', desc: '仓库标题' }],
}

function mockFetchOnce(status: number, body: unknown) {
  const fn = vi.fn().mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

beforeEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('PromptEditor', () => {
  it('访客态：只展示登录入口，不发任何请求', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    render(<PromptEditor />)
    expect(screen.getByLabelText('管理员 Token')).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('管理员态：加载模板并展示变量说明', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    mockFetchOnce(200, payload)
    render(<PromptEditor />)
    const textarea = (await screen.findByLabelText(/模板正文/)) as HTMLTextAreaElement
    expect(textarea.value).toBe('默认模板正文 {{title}}')
    expect(screen.getByText('默认模板')).toBeInTheDocument()
    expect(screen.getByText('{{title}}')).toBeInTheDocument()
  })

  it('token 失效（403）时退回登录态', async () => {
    localStorage.setItem('news_monitor_admin_token', 'bad')
    mockFetchOnce(403, { error: 'Forbidden' })
    render(<PromptEditor />)
    await waitFor(() => {
      expect(screen.getByLabelText('管理员 Token')).toBeInTheDocument()
    })
  })

  it('加载失败展示错误提示', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('network down')))
    render(<PromptEditor />)
    await waitFor(() => {
      expect(screen.getByText('模板加载失败，请稍后重试')).toBeInTheDocument()
    })
  })

  it('登录流程：token 有效则解锁并记住', async () => {
    // 登录试读一次 + 解锁后加载一次，共两次 GET，都返回模板
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(payload) }),
    )
    render(<PromptEditor />)
    fireEvent.change(screen.getByLabelText('管理员 Token'), { target: { value: 't' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    await screen.findByLabelText(/模板正文/)
    expect(localStorage.getItem('news_monitor_admin_token')).toBe('t')
  })

  it('登录失败展示错误', async () => {
    mockFetchOnce(403, { error: 'Forbidden' })
    render(<PromptEditor />)
    fireEvent.change(screen.getByLabelText('管理员 Token'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    await waitFor(() => {
      expect(screen.getByText('Token 错误，请重试')).toBeInTheDocument()
    })
  })

  it('编辑后保存：PUT 成功并提示生效说明', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    const textarea = await screen.findByLabelText(/模板正文/)
    // 未改动时保存按钮不可点
    expect(screen.getByRole('button', { name: '保存模板' })).toBeDisabled()
    fireEvent.change(textarea, { target: { value: '定制 {{title}}' } })
    fireEvent.click(screen.getByRole('button', { name: '保存模板' }))
    await waitFor(() => {
      expect(screen.getByText(/已保存，下次 AI 富化运行时生效/)).toBeInTheDocument()
    })
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/admin/prompts',
      expect.objectContaining({ method: 'PUT' }),
    )
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body as string)
    expect(sent).toMatchObject({ key: 'github-single-summary', template: '定制 {{title}}' })
  })

  it('保存被服务端拒绝时展示错误信息', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: '模板不能为空' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    const textarea = await screen.findByLabelText(/模板正文/)
    fireEvent.change(textarea, { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: '保存模板' }))
    await waitFor(() => {
      expect(screen.getByText('模板不能为空')).toBeInTheDocument()
    })
  })

  it('效果测试：用草稿模板对仓库跑一次并展示结果', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            summary: '这是摘要',
            details: '这是详情',
            raw: '{"summary":"这是摘要","details":"这是详情"}',
            renderedPrompt: '完整 prompt…',
            repo: {
              fullName: 'owner/repo',
              url: 'https://github.com/owner/repo',
              description: 'desc',
              language: 'TypeScript',
              stars: 10,
            },
            durationMs: 1234,
          }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    // 链接为空时测试按钮不可点
    expect(screen.getByRole('button', { name: '测试' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/repo' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    // 结果展示：摘要 + 详情 + 仓库链接 + 耗时 + 可展开的 prompt
    await waitFor(() => {
      expect(screen.getByText('这是摘要')).toBeInTheDocument()
    })
    expect(screen.getByText('这是详情')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'owner/repo' })).toHaveAttribute(
      'href',
      'https://github.com/owner/repo',
    )
    expect(screen.getByText('1.2s')).toBeInTheDocument()
    expect(screen.getByText('完整 prompt…')).toBeInTheDocument()
    expect(screen.getByText('{"summary":"这是摘要","details":"这是详情"}')).toBeInTheDocument()
    // 请求体里带的是当前草稿模板（未保存也可测）
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body as string)
    expect(sent).toMatchObject({
      key: 'github-single-summary',
      template: '默认模板正文 {{title}}',
      url: 'https://github.com/owner/repo',
    })
  })

  it('效果测试：改过的草稿会被送去测试（而非已保存版）', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            summary: 's',
            details: '',
            renderedPrompt: 'p',
            repo: {
              fullName: 'o/r',
              url: 'https://github.com/o/r',
              description: '',
              language: '',
              stars: 0,
            },
            durationMs: 100,
          }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    const textarea = await screen.findByLabelText(/模板正文/)
    fireEvent.change(textarea, { target: { value: '草稿版 {{title}}' } })
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/repo' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(screen.getByText('s')).toBeInTheDocument()
    })
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body as string)
    expect(sent.template).toBe('草稿版 {{title}}')
  })

  it('效果测试：服务端错误展示可读信息', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.resolve({ error: '仓库不存在或为私有仓库，请检查链接' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/nope' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(screen.getByText('仓库不存在或为私有仓库，请检查链接')).toBeInTheDocument()
    })
  })

  it('效果测试：网关无响应体时给重试建议而非秃状态码', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.reject(new Error('not json')),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/repo' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(screen.getByText(/网关无响应.*HTTP 502/)).toBeInTheDocument()
    })
  })

  it('已定制时可恢复默认', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const custom = { ...payload, isCustom: true, template: '定制' }
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(custom) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    fireEvent.click(await screen.findByRole('button', { name: '恢复默认' }))
    await waitFor(() => {
      expect(screen.getByText('已恢复默认模板')).toBeInTheDocument()
    })
    expect(fetchMock.mock.calls[1][0]).toContain('/api/admin/prompts?key=github-single-summary')
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'DELETE' })
  })
})

/**
 * 分支覆盖：把「错误怎么呈现」「哪些操作会被拦下」钉死
 *
 * 这些分支的共同点是**静默失败风险**：比如 token 为空时若不拦下，
 * 就会发出一个必然 403 的请求；效果测试拿不到可读错误时若直接显示状态码，
 * 用户会看到「502」这种没法行动的裸数字。
 */
describe('PromptEditor —— 分支覆盖', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('加载返回 500（��� 403）时提示加载失败', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    mockFetchOnce(500, { error: 'boom' })
    render(<PromptEditor />)
    await waitFor(() => {
      expect(screen.getByText('模板加载失败，请稍后重试')).toBeInTheDocument()
    })
  })

  it('token 为空时点登录不发出任何请求', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    render(<PromptEditor />)
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('在 token 输入框按回车可触发登录', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(payload),
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    const input = screen.getByLabelText('管理员 Token')
    fireEvent.change(input, { target: { value: 't' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
  })

  it('在非回车键上不触发登录', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    render(<PromptEditor />)
    const input = screen.getByLabelText('管理员 Token')
    fireEvent.change(input, { target: { value: 't' } })
    fireEvent.keyDown(input, { key: 'a' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('保存失败时优先展示服务端给出的错误文案', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: '模板超过长度上限' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText(/模板正文/), { target: { value: '改过的模板' } })
    fireEvent.click(screen.getByRole('button', { name: '保存模板' }))
    await waitFor(() => {
      expect(screen.getByText('模板超过长度上限')).toBeInTheDocument()
    })
  })

  it('保存失败且服务端没给错误文案时，给出带状态码的兜底提示', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: () => Promise.resolve({}) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText(/模板正文/), { target: { value: '改过的模板' } })
    fireEvent.click(screen.getByRole('button', { name: '保存模板' }))
    await waitFor(() => {
      expect(screen.getByText(/保存失败（HTTP 500）/)).toBeInTheDocument()
    })
  })

  it('恢复默认失败时提示错误', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const custom = { ...payload, isCustom: true, template: '定制' }
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(custom) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: () => Promise.resolve({}) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.click(screen.getByRole('button', { name: /恢复默认/ }))
    await waitFor(() => {
      expect(screen.getByText('恢复失败，请稍后重试')).toBeInTheDocument()
    })
  })

  it('测试链接为空时「测试」按钮不可用（不会发出无意义请求）', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    expect(screen.getByRole('button', { name: '测试' })).toBeDisabled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('效果测试 504 时给出超时建议', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: false,
        status: 504,
        json: () => Promise.resolve({}),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/repo' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(screen.getByText(/请求超时/)).toBeInTheDocument()
    })
  })

  it('效果测试 503 时给出服务不可用提示', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: () => Promise.resolve({}) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.change(screen.getByLabelText('测试用 GitHub 仓库链接'), {
      target: { value: 'https://github.com/owner/repo' },
    })
    fireEvent.click(screen.getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(screen.getByText(/服务暂不可用/)).toBeInTheDocument()
    })
  })

  it('效果测试请求在链接框按回车可触发', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ repo: { url: 'https://github.com/owner/repo' }, summary: 's' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    const input = screen.getByLabelText('测试用 GitHub 仓库链接')
    fireEvent.change(input, { target: { value: 'https://github.com/owner/repo' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it('未登记的提示词 key 直接显示 key 本身', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    mockFetchOnce(200, { ...payload, key: 'unknown-key' })
    render(<PromptEditor />)
    await waitFor(() => {
      expect(screen.getByText('unknown-key')).toBeInTheDocument()
    })
  })
})

/**
 * 多页签（GitHub 单条 / X 过滤+摘要 / PH 批量）
 *
 * 关键不变量：
 * - 三套模板各存各的草稿，切页签不丢未保存内容
 * - 批量页签**没有**链接输入框（一次抓 N 条，数据来自库里）——只有一个按钮
 * - 批量测试的请求体带的是当前草稿 + 固定 20 条
 */
describe('PromptEditor —— 批量页签', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('页签齐全，默认停在 GitHub 单条', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    mockFetchOnce(200, payload)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    expect(screen.getByRole('tab', { name: 'GitHub 单条' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('tab', { name: 'X 过滤+摘要' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'PH 批量' })).toBeInTheDocument()
  })

  it('切到 X 过滤+摘要：按 key 取模板，且没有链接输入框、只有按钮', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ...payload,
            key: 'twitter-filter-summary',
            template: '批量模板 {{count}}',
            variables: [{ name: 'items', desc: '条目块' }],
          }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    await waitFor(() => {
      expect((screen.getByLabelText(/模板正文/) as HTMLTextAreaElement).value).toBe(
        '批量模板 {{count}}',
      )
    })
    expect(fetchMock.mock.calls[1][0]).toContain('key=twitter-filter-summary')
    // 批量不需要粘链接
    expect(screen.queryByLabelText('测试用 GitHub 仓库链接')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '跑一次（20 条）' })).toBeInTheDocument()
  })

  it('切页签不丢各页签的未保存草稿', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ ...payload, key: 'twitter-filter-summary', template: '批量默认' }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    const githubArea = await screen.findByLabelText(/模板正文/)
    fireEvent.change(githubArea, { target: { value: 'GitHub 草稿' } })

    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    await waitFor(() => {
      expect((screen.getByLabelText(/模板正文/) as HTMLTextAreaElement).value).toBe('批量默认')
    })
    fireEvent.change(screen.getByLabelText(/模板正文/), { target: { value: 'X 草稿' } })
    fireEvent.click(screen.getByRole('tab', { name: 'GitHub 单条' }))
    await waitFor(() => {
      expect((screen.getByLabelText(/模板正文/) as HTMLTextAreaElement).value).toBe('GitHub 草稿')
    })
    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    await waitFor(() => {
      expect((screen.getByLabelText(/模板正文/) as HTMLTextAreaElement).value).toBe('X 草稿')
    })
  })

  it('批量测试：一次点击发请求，逐条展示摘要并标出漏条', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ ...payload, key: 'twitter-filter-summary', template: '批 {{items}}' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            sourceName: 'X / Twitter',
            itemCount: 2,
            dataSource: 'snapshot',
            snapshotAt: 1_700_000_000_000,
            results: [{ id: 'x:1', title: '@a', summary: '摘要一', details: '详情一' }],
            missing: [{ id: 'x:2', title: '@b' }],
            raw: '{"results":[]}',
            renderedPrompt: '完整批量 prompt',
            durationMs: 2500,
          }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    const runBtn = await screen.findByRole('button', { name: '跑一次（20 条）' })
    fireEvent.click(runBtn)

    // 左列表 + 右详情：右栏默认渲染第一条的全文，列表里同时也显示摘要（截断）
    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: '测试结果条目列表' })).toBeInTheDocument()
    })
    expect(screen.getAllByText('摘要一').length).toBeGreaterThan(0)
    expect(screen.getByText('详情一')).toBeInTheDocument()
    // 元信息与漏条信号在头部，不再是一段长提示
    expect(screen.getByText(/取 2 条 · 模型返回 1 条/)).toBeInTheDocument()
    // X 源的「没返回」= 判定不收录，文案是「过滤」而不是「漏」
    expect(screen.getByText('过滤 1 条')).toBeInTheDocument()
    // X 的测试数据来自最近一次抓取快照（含被过滤的原文）
    expect(screen.getByText(/数据来自最近一次抓取快照/)).toBeInTheDocument()
    expect(screen.getByText('完整批量 prompt')).toBeInTheDocument()
    const sent = JSON.parse(fetchMock.mock.calls[2][1].body as string)
    expect(sent).toMatchObject({ key: 'twitter-filter-summary', limit: 20 })
  })

  it('批量结果：点列表切条目，右栏换成对应全文；漏条也能点开看说明', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ ...payload, key: 'twitter-filter-summary', template: '批 {{items}}' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            sourceName: 'X / Twitter',
            itemCount: 3,
            results: [
              { id: 'x:1', title: '第一条', summary: '摘要一', details: '详情一' },
              { id: 'x:3', title: '第三条', summary: '摘要三', details: '详情三' },
            ],
            missing: [{ id: 'x:2', title: '第二条' }],
            raw: '{}',
            renderedPrompt: 'p',
            durationMs: 1000,
          }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    fireEvent.click(await screen.findByRole('button', { name: '跑一次（20 条）' }))

    const nav = await screen.findByRole('navigation', { name: '测试结果条目列表' })
    // 切换到第三条：右栏详情随之改变
    fireEvent.click(within(nav).getByText('第三条'))
    await waitFor(() => {
      expect(screen.getByText('详情三')).toBeInTheDocument()
    })
    expect(screen.queryByText('详情一')).not.toBeInTheDocument()

    // 漏条在列表里标出，点开有明确解释（而不是空白页）
    fireEvent.click(within(nav).getByText('模型未返回'))
    await waitFor(() => {
      expect(screen.getByText(/说明它被判定为「不收录」/)).toBeInTheDocument()
    })
  })

  it('批量测试 409（库内无数据）直接展示服务端人话', async () => {
    localStorage.setItem('news_monitor_admin_token', 't')
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(payload) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ...payload, key: 'twitter-filter-summary' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: () => Promise.resolve({ error: '库里还没有 X / Twitter 的原始数据，先跑一次抓取' }),
      })
    vi.stubGlobal('fetch', fetchMock)
    render(<PromptEditor />)
    await screen.findByLabelText(/模板正文/)
    fireEvent.click(screen.getByRole('tab', { name: 'X 过滤+摘要' }))
    fireEvent.click(await screen.findByRole('button', { name: '跑一次（20 条）' }))
    await waitFor(() => {
      expect(
        screen.getByText('库里还没有 X / Twitter 的原始数据，先跑一次抓取'),
      ).toBeInTheDocument()
    })
  })
})
