#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const DEFAULT_PROTOCOL_VERSION = '2025-03-26'
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])

function readPluginVersion() {
  try {
    const manifestPath = resolve(__dirname, '..', 'orca-plugin.json')
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // fallback below
  }
  return '0.1.2'
}

const SERVER_INFO = {
  name: 'dolly-stock',
  version: readPluginVersion()
}

export function resolveBridgeDir(env = process.env, home = homedir()) {
  const override = typeof env.DOLLY_STOCK_BRIDGE_DIR === 'string' ? env.DOLLY_STOCK_BRIDGE_DIR.trim() : ''
  if (override) return override
  return join(home, '.orca', 'dolly-stock')
}

export function normalizeStockCode(raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().toLowerCase()
  if (!cleaned) return null
  if (/^(sh|sz|bj)\d{6}$/.test(cleaned)) {
    return cleaned
  }
  if (/^\d{6}$/.test(cleaned)) {
    const first = cleaned[0]
    if (cleaned.startsWith('92')) return `bj${cleaned}`
    if (first === '6' || first === '5' || first === '9') return `sh${cleaned}`
    if (first === '0' || first === '1' || first === '2' || first === '3') return `sz${cleaned}`
    if (first === '4' || first === '8') return `bj${cleaned}`
  }
  return null
}

function readBridgeInfo(bridgeDir) {
  const bridgePath = join(bridgeDir, 'bridge.json')
  if (!existsSync(bridgePath)) {
    return null
  }
  try {
    const raw = readFileSync(bridgePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.port === 'number' &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      parsed.port <= 65535 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

function readSnapshotFile(bridgeDir) {
  const snapshotPath = join(bridgeDir, 'snapshot.json')
  if (!existsSync(snapshotPath)) {
    return null
  }
  const raw = readFileSync(snapshotPath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('snapshot.json 格式无效')
  }
  return parsed
}

export function callBridge(action, input, options = {}) {
  const bridgeDir = options.bridgeDir ?? resolveBridgeDir()
  const timeoutMs = options.timeoutMs ?? 15000
  const info = readBridgeInfo(bridgeDir)
  if (!info) {
    return Promise.reject(
      Object.assign(new Error('多莉看盘插件当前未运行（未找到有效 bridge.json）'), {
        code: 'BRIDGE_UNAVAILABLE'
      })
    )
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const body = JSON.stringify({
      action,
      ...(input !== undefined ? { input } : {})
    })

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: info.port,
        path: '/rpc',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${info.token}`,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body, 'utf8')
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch {
            rejectPromise(
              Object.assign(new Error(`桥接返回非 JSON 响应 (HTTP ${res.statusCode})`), {
                code: 'BRIDGE_BAD_RESPONSE',
                statusCode: res.statusCode
              })
            )
            return
          }

          if (res.statusCode === 200 && parsed && parsed.ok === true) {
            resolvePromise(parsed.result)
            return
          }

          const errMsg =
            (parsed && typeof parsed.error === 'string' && parsed.error) ||
            `桥接请求失败 (HTTP ${res.statusCode})`
          const errCode = res.statusCode === 401 ? 'BRIDGE_UNAUTHORIZED' : 'BRIDGE_RPC_ERROR'
          rejectPromise(Object.assign(new Error(errMsg), { code: errCode, statusCode: res.statusCode }))
        })
      }
    )

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('连接多莉看盘本地桥接超时'), { code: 'BRIDGE_TIMEOUT' }))
    })

    req.on('error', (err) => {
      const code = err && err.code ? err.code : 'BRIDGE_UNAVAILABLE'
      rejectPromise(
        Object.assign(new Error(`无法连接多莉看盘本地桥接: ${err.message}`), {
          code:
            code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT'
              ? 'BRIDGE_UNAVAILABLE'
              : code
        })
      )
    })

    req.write(body)
    req.end()
  })
}

export function formatSnapshotPayload(snapshot, sourceTag, options = {}) {
  const includeQuotes = options.includeQuotes !== false
  const onlyStatusBar = options.onlyStatusBar === true

  const statusBarCodes = Array.isArray(snapshot.statusBarCodes) ? [...snapshot.statusBarCodes] : []
  const statusBarSet = new Set(statusBarCodes)
  const fullWatchlist = Array.isArray(snapshot.watchlist) ? [...snapshot.watchlist] : []
  const fullQuotes = Array.isArray(snapshot.quotes) ? snapshot.quotes : []
  const fullStockThemes =
    snapshot.stockThemes && typeof snapshot.stockThemes === 'object' ? snapshot.stockThemes : {}

  const watchlist = onlyStatusBar ? statusBarCodes.filter((c) => fullWatchlist.includes(c) || statusBarSet.has(c)) : fullWatchlist
  const filteredQuotes = onlyStatusBar ? fullQuotes.filter((q) => statusBarSet.has(q.code)) : fullQuotes
  const stockThemes = onlyStatusBar
    ? Object.fromEntries(
        Object.entries(fullStockThemes).filter(([code]) => statusBarSet.has(code))
      )
    : fullStockThemes

  const result = {
    source: sourceTag,
    quoteSource: snapshot.source ?? 'none',
    ...(snapshot.schemaVersion !== undefined ? { schemaVersion: snapshot.schemaVersion } : {}),
    ...(snapshot.exportedAt !== undefined ? { exportedAt: snapshot.exportedAt } : {}),
    isTradingHours: Boolean(snapshot.isTradingHours),
    lastUpdatedAt: snapshot.lastUpdatedAt ?? null,
    lastError: snapshot.lastError ?? null,
    statusBarCodes,
    watchlist,
    totalWatchlistCount: fullWatchlist.length,
    quoteCount: filteredQuotes.length,
    ...(includeQuotes ? { quotes: filteredQuotes } : {}),
    themes: Array.isArray(snapshot.themes) ? snapshot.themes : [],
    themeStats: Array.isArray(snapshot.themeStats) ? snapshot.themeStats : [],
    stockThemes,
    settings: snapshot.settings ?? null
  }

  return result
}

export function resolveThemeIdsFromArgs(themes, currentIds, args) {
  const mode = args.mode ?? 'replace'
  if (mode !== 'replace' && mode !== 'add' && mode !== 'remove') {
    return { ok: false, error: `不支持的 mode: ${String(mode)}，可选值为 replace / add / remove` }
  }

  const themeList = Array.isArray(themes) ? themes : []
  const byId = new Map(themeList.map((t) => [t.id, t]))

  const requestedIds = Array.isArray(args.themeIds) ? args.themeIds : []
  const requestedNames = Array.isArray(args.themeNames) ? args.themeNames : []

  const resolvedIds = []
  const resolvedSet = new Set()
  const unknownIds = []
  const unresolvedNames = []
  const ambiguousNames = []

  const addResolved = (id) => {
    if (!resolvedSet.has(id)) {
      resolvedSet.add(id)
      resolvedIds.push(id)
    }
  }

  for (const rawId of requestedIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue
    const id = rawId.trim()
    if (byId.has(id)) {
      addResolved(id)
    } else {
      unknownIds.push(id)
    }
  }

  for (const rawName of requestedNames) {
    if (typeof rawName !== 'string' || !rawName.trim()) continue
    const query = rawName.trim()
    const queryLower = query.toLowerCase()

    const exact = themeList.find(
      (t) => t.name.trim().toLowerCase() === queryLower || t.id.toLowerCase() === queryLower
    )
    if (exact) {
      addResolved(exact.id)
      continue
    }

    const partial = themeList.filter((t) => t.name.toLowerCase().includes(queryLower))
    if (partial.length === 1) {
      addResolved(partial[0].id)
    } else if (partial.length > 1) {
      ambiguousNames.push(`${query}（匹配多个：${partial.map((t) => t.name).join('、')}）`)
    } else {
      unresolvedNames.push(query)
    }
  }

  const availableSummary = themeList.map((t) => `${t.name}(${t.id})`).join('、')
  if (unknownIds.length > 0 || unresolvedNames.length > 0 || ambiguousNames.length > 0) {
    const parts = []
    if (unknownIds.length > 0) parts.push(`未知 themeIds: ${unknownIds.join(', ')}`)
    if (unresolvedNames.length > 0) parts.push(`未找到题材名称: ${unresolvedNames.join(', ')}`)
    if (ambiguousNames.length > 0) parts.push(`题材名称不唯一: ${ambiguousNames.join('; ')}`)
    parts.push(`当前可选题材: ${availableSummary || '无'}`)
    return { ok: false, error: parts.join('；') }
  }

  if (mode !== 'replace' && resolvedIds.length === 0) {
    return { ok: false, error: `mode=${mode} 时请至少提供一个有效的 themeIds 或 themeNames` }
  }

  const existingValid = (Array.isArray(currentIds) ? currentIds : []).filter((id) => byId.has(id))
  let nextIds
  if (mode === 'replace') {
    nextIds = resolvedIds
  } else if (mode === 'add') {
    nextIds = Array.from(new Set([...existingValid, ...resolvedIds]))
  } else {
    nextIds = existingValid.filter((id) => !resolvedSet.has(id))
  }

  return {
    ok: true,
    mode,
    themeIds: nextIds,
    themeNames: nextIds.map((id) => byId.get(id)?.name ?? id)
  }
}

export const TOOLS = [
  {
    name: 'get_snapshot',
    description:
      '获取「多莉看盘」当前持仓状态栏标的（statusBarCodes）、自选股列表（watchlist）、题材分组及强弱统计（themes/themeStats/stockThemes）、实时行情（quotes）和插件设置。优先连接运行中的本地桥接获取实时数据；若插件未运行则自动回退读取本地 snapshot.json（返回 source: "snapshot_file_fallback"）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeQuotes: {
          type: 'boolean',
          description: '是否包含完整行情数组 quotes（默认 true；设为 false 可精简输出）'
        },
        onlyStatusBar: {
          type: 'boolean',
          description: '是否仅返回状态栏固定标的（即当前持仓股）的列表、行情与题材映射（默认 false）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'refresh_quotes',
    description: '触发「多莉看盘」立即拉取最新 A 股/ETF 实时行情并返回最新快照摘要（含状态栏持仓行情与题材强弱统计）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeQuotes: {
          type: 'boolean',
          description: '是否在返回摘要中包含全量 quotes 数组（默认 false，仅返回状态栏持仓行情与题材统计以节省上下文）'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'search_stock',
    description: '按股票名称、6 位代码或拼音首字母模糊搜索 A 股/ETF/指数候选标的，并标注是否已在自选中。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词：股票名称、代码或拼音首字母（如 "瑞芯微"、"603893"、"rxw"）'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: '最多返回条数（1–30，默认 10）'
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'add_stock',
    description: '向「多莉看盘」添加自选股并自动刷新行情（支持标准代码如 sh603893、6 位数字如 603893 或股票名称如 瑞芯微）。',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '股票代码或名称（如 "sh603893"、"603893"、"瑞芯微"）'
        }
      },
      required: ['code'],
      additionalProperties: false
    }
  },
  {
    name: 'remove_stock',
    description: '从「多莉看盘」移出指定自选股（同时清理其状态栏固定、题材归属与预警规则）。',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '股票代码（如 "sh603893" 或 "603893"）'
        }
      },
      required: ['code'],
      additionalProperties: false
    }
  },
  {
    name: 'assign_theme',
    description:
      '为指定股票分配或调整题材分组。支持直接传题材 ID（themeIds）或题材中文名/关键词（themeNames），并支持 replace（覆盖，默认）、add（追加）、remove（移除）三种模式。',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '股票代码（如 "sh603893" 或 "603893"）'
        },
        themeIds: {
          type: 'array',
          items: { type: 'string' },
          description: '题材分组 ID 列表（如 ["semiconductor", "ai-compute"]）'
        },
        themeNames: {
          type: 'array',
          items: { type: 'string' },
          description: '题材分组中文名或唯一关键词列表（如 ["半导体/芯片/存储"] 或 ["半导体"]）'
        },
        mode: {
          type: 'string',
          enum: ['replace', 'add', 'remove'],
          description: '分配模式：replace 覆盖该股题材（默认），add 追加题材，remove 移除指定题材'
        }
      },
      required: ['code'],
      additionalProperties: false
    }
  },
  {
    name: 'save_theme',
    description: '新建自定义题材分组，或传入已有分组 id 对其重命名。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '题材分组名称（如 "端侧AI"）'
        },
        id: {
          type: 'string',
          description: '可选；若提供则重命名该 ID 对应的分组，省略则新建分组'
        }
      },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_theme',
    description: '删除指定的题材分组，并自动从所有股票的归属中移除该分组。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '要删除的题材分组 ID'
        }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'toggle_status_bar',
    description: '将指定股票置顶至底部状态栏持仓槽位（最多 5 只），或若已在状态栏则将其移出。',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '股票代码（如 "sh603893" 或 "603893"）'
        }
      },
      required: ['code'],
      additionalProperties: false
    }
  },
  {
    name: 'reorder_status_bar',
    description: '按指定顺序重排底部状态栏持仓股（最多保留 5 只有效自选/状态栏标的；传空数组可清空状态栏固定）。',
    inputSchema: {
      type: 'object',
      properties: {
        codes: {
          type: 'array',
          items: { type: 'string' },
          description: '新的状态栏股票代码顺序数组（最多 5 只，如 ["sh688183", "sz300454"]）'
        }
      },
      required: ['codes'],
      additionalProperties: false
    }
  }
]

function makeToolResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {})
  }
}

export async function executeTool(name, rawArgs, options = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  const bridgeDir = options.bridgeDir ?? resolveBridgeDir()
  const rpc = (action, input) => callBridge(action, input, { bridgeDir, timeoutMs: options.timeoutMs })

  try {
    switch (name) {
      case 'get_snapshot': {
        try {
          const liveSnap = await rpc('stock.getSnapshot', undefined)
          return makeToolResult(
            formatSnapshotPayload(liveSnap, 'live_bridge', {
              includeQuotes: args.includeQuotes,
              onlyStatusBar: args.onlyStatusBar
            })
          )
        } catch (bridgeErr) {
          try {
            const fileSnap = readSnapshotFile(bridgeDir)
            if (fileSnap) {
              return makeToolResult(
                formatSnapshotPayload(fileSnap, 'snapshot_file_fallback', {
                  includeQuotes: args.includeQuotes,
                  onlyStatusBar: args.onlyStatusBar
                })
              )
            }
          } catch (fileErr) {
            return makeToolResult(
              {
                ok: false,
                error: `本地桥接不可用（${bridgeErr.message}），且读取快照文件失败（${fileErr.message}）`
              },
              true
            )
          }
          return makeToolResult(
            {
              ok: false,
              error: `多莉看盘插件未运行且未找到本地快照文件（${join(bridgeDir, 'snapshot.json')}）。请先在 Orca 中启动「多莉看盘」插件。`
            },
            true
          )
        }
      }

      case 'refresh_quotes': {
        const snap = await rpc('stock.refresh', undefined)
        const statusBarSet = new Set(snap.statusBarCodes ?? [])
        const statusBarQuotes = (snap.quotes ?? []).filter((q) => statusBarSet.has(q.code))
        return makeToolResult({
          ok: true,
          source: 'live_bridge',
          quoteSource: snap.source ?? 'none',
          isTradingHours: Boolean(snap.isTradingHours),
          lastUpdatedAt: snap.lastUpdatedAt ?? null,
          lastError: snap.lastError ?? null,
          watchlistCount: Array.isArray(snap.watchlist) ? snap.watchlist.length : 0,
          statusBarCodes: snap.statusBarCodes ?? [],
          statusBarQuotes,
          themeStats: snap.themeStats ?? [],
          ...(args.includeQuotes === true ? { quotes: snap.quotes ?? [] } : {})
        })
      }

      case 'search_stock': {
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        if (!query) {
          return makeToolResult({ ok: false, error: '参数 query 不能为空' }, true)
        }
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.round(args.limit) : 10
        const res = await rpc('stock.search', { query, limit })
        return makeToolResult({ ok: true, ...res })
      }

      case 'add_stock': {
        const code = typeof args.code === 'string' ? args.code.trim() : ''
        if (!code) {
          return makeToolResult({ ok: false, error: '参数 code 不能为空' }, true)
        }
        const res = await rpc('stock.add', { code })
        const addedCode = res.code ?? normalizeStockCode(code)
        const quote = (res.snapshot?.quotes ?? []).find((q) => q.code === addedCode) ?? null
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            ...(res.code ? { code: res.code } : {}),
            ...(res.matchedName ? { matchedName: res.matchedName } : {}),
            ...(res.error ? { error: res.error } : {}),
            quote,
            watchlistCount: res.snapshot?.watchlist?.length ?? 0,
            statusBarCodes: res.snapshot?.statusBarCodes ?? []
          },
          !res.ok
        )
      }

      case 'remove_stock': {
        const rawCode = typeof args.code === 'string' ? args.code.trim() : ''
        if (!rawCode) {
          return makeToolResult({ ok: false, error: '参数 code 不能为空' }, true)
        }
        const normalized = normalizeStockCode(rawCode)
        const res = await rpc('stock.remove', { code: rawCode })
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            code: normalized ?? rawCode,
            ...(!res.ok ? { error: '无效股票代码' } : {}),
            watchlistCount: res.snapshot?.watchlist?.length ?? 0,
            statusBarCodes: res.snapshot?.statusBarCodes ?? []
          },
          !res.ok
        )
      }

      case 'assign_theme': {
        const rawCode = typeof args.code === 'string' ? args.code.trim() : ''
        const normalized = normalizeStockCode(rawCode)
        if (!normalized) {
          return makeToolResult({ ok: false, error: `无效股票代码: ${rawCode}` }, true)
        }

        const currentSnap = await rpc('stock.getSnapshot', undefined)
        const currentThemeIds = currentSnap.stockThemes?.[normalized] ?? []
        const resolved = resolveThemeIdsFromArgs(currentSnap.themes, currentThemeIds, args)
        if (!resolved.ok) {
          return makeToolResult({ ok: false, code: normalized, error: resolved.error }, true)
        }

        const res = await rpc('theme.assign', {
          code: normalized,
          themeIds: resolved.themeIds
        })
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            code: normalized,
            mode: resolved.mode,
            themeIds: resolved.themeIds,
            themeNames: resolved.themeNames,
            stockThemes: res.snapshot?.stockThemes?.[normalized] ?? []
          },
          !res.ok
        )
      }

      case 'save_theme': {
        const themeName = typeof args.name === 'string' ? args.name.trim() : ''
        if (!themeName) {
          return makeToolResult({ ok: false, error: '参数 name 不能为空' }, true)
        }
        const input = typeof args.id === 'string' && args.id.trim() ? { id: args.id.trim(), name: themeName } : { name: themeName }
        const res = await rpc('theme.save', input)
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            ...(res.id ? { id: res.id } : {}),
            name: themeName,
            ...(res.error ? { error: res.error } : {}),
            themes: res.snapshot?.themes ?? []
          },
          !res.ok
        )
      }

      case 'delete_theme': {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!id) {
          return makeToolResult({ ok: false, error: '参数 id 不能为空' }, true)
        }
        const res = await rpc('theme.delete', { id })
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            id,
            ...(res.error ? { error: res.error } : {}),
            themes: res.snapshot?.themes ?? []
          },
          !res.ok
        )
      }

      case 'toggle_status_bar': {
        const rawCode = typeof args.code === 'string' ? args.code.trim() : ''
        if (!rawCode) {
          return makeToolResult({ ok: false, error: '参数 code 不能为空' }, true)
        }
        const normalized = normalizeStockCode(rawCode)
        const res = await rpc('stock.toggleStatusBar', { code: rawCode })
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            code: normalized ?? rawCode,
            pinned: Boolean(res.pinned),
            ...(res.error ? { error: res.error } : {}),
            statusBarCodes: res.snapshot?.statusBarCodes ?? []
          },
          !res.ok
        )
      }

      case 'reorder_status_bar': {
        if (!Array.isArray(args.codes)) {
          return makeToolResult({ ok: false, error: '参数 codes 必须为股票代码数组' }, true)
        }
        const res = await rpc('statusBar.reorder', { codes: args.codes })
        return makeToolResult(
          {
            ok: Boolean(res.ok),
            statusBarCodes: res.statusBarCodes ?? res.snapshot?.statusBarCodes ?? [],
            ...(res.error ? { error: res.error } : {})
          },
          !res.ok
        )
      }

      default:
        return makeToolResult({ ok: false, error: `未知工具: ${name}` }, true)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return makeToolResult(
      {
        ok: false,
        error: message,
        ...(err && err.code === 'BRIDGE_UNAVAILABLE'
          ? { hint: '请确认 Orca 中的「多莉看盘」插件处于运行状态。只读查看历史状态可使用 get_snapshot 工具。' }
          : {})
      },
      true
    )
  }
}

export async function handleJsonRpcMessage(msg, options = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' }
    }
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  const id = hasId ? msg.id : null
  const method = msg.method

  // JSON-RPC 通知（无 id）不返回响应
  if (!hasId) {
    return null
  }

  if (typeof method !== 'string') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request: missing method' }
    }
  }

  if (method === 'initialize') {
    const clientVersion =
      msg.params && typeof msg.params.protocolVersion === 'string'
        ? msg.params.protocolVersion.trim()
        : ''
    const protocolVersion =
      SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) || /^202\d-\d{2}-\d{2}$/.test(clientVersion)
        ? clientVersion
        : DEFAULT_PROTOCOL_VERSION

    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: false
          }
        },
        serverInfo: SERVER_INFO
      }
    }
  }

  if (method === 'ping') {
    return {
      jsonrpc: '2.0',
      id,
      result: {}
    }
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS
      }
    }
  }

  if (method === 'tools/call') {
    const toolName = msg.params && typeof msg.params.name === 'string' ? msg.params.name : ''
    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: missing tool name' }
      }
    }
    const toolResult = await executeTool(toolName, msg.params?.arguments, options)
    return {
      jsonrpc: '2.0',
      id,
      result: toolResult
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  }
}

export function createStdioFramingParser(onFrame) {
  let buffer = Buffer.alloc(0)

  const skipLeadingEmptyLines = () => {
    let offset = 0
    while (offset < buffer.length && (buffer[offset] === 0x0a || buffer[offset] === 0x0d)) {
      offset++
    }
    if (offset > 0) {
      buffer = buffer.subarray(offset)
    }
  }

  const drain = () => {
    while (buffer.length > 0) {
      skipLeadingEmptyLines()
      if (buffer.length === 0) break

      // 检测 LSP / Content-Length framing（兼容大小写）
      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii')
      if (/^content-length\s*:/i.test(preview) || /^content-type\s*:/i.test(preview)) {
        let headerEnd = buffer.indexOf('\r\n\r\n')
        let sepLen = 4
        if (headerEnd === -1) {
          headerEnd = buffer.indexOf('\n\n')
          sepLen = 2
        }
        if (headerEnd === -1) {
          break
        }
        const headerText = buffer.subarray(0, headerEnd).toString('ascii')
        const match = headerText.match(/content-length\s*:\s*(\d+)/i)
        if (!match) {
          // 异常 header，丢弃至分隔符避免死循环
          buffer = buffer.subarray(headerEnd + sepLen)
          continue
        }
        const contentLength = Number.parseInt(match[1], 10)
        const bodyStart = headerEnd + sepLen
        if (buffer.length < bodyStart + contentLength) {
          break
        }
        const rawJson = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8')
        buffer = buffer.subarray(bodyStart + contentLength)
        onFrame({ raw: rawJson, framing: 'content-length' })
        continue
      }

      // 默认按 MCP 标准 NDJSON（换行分隔 JSON）解析
      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) {
        break
      }
      const line = buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (line.length > 0) {
        onFrame({ raw: line, framing: 'ndjson' })
      }
    }
  }

  return {
    push(chunk) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf])
      drain()
    },
    flush() {
      skipLeadingEmptyLines()
      if (buffer.length === 0) return
      const rest = buffer.toString('utf8').trim()
      buffer = Buffer.alloc(0)
      if (rest && !/^content-length\s*:/i.test(rest)) {
        onFrame({ raw: rest, framing: 'ndjson' })
      }
    }
  }
}

export function encodeFrame(payload, framing = 'ndjson') {
  const json = JSON.stringify(payload)
  if (framing === 'content-length') {
    const byteLen = Buffer.byteLength(json, 'utf8')
    return `Content-Length: ${byteLen}\r\n\r\n${json}`
  }
  return `${json}\n`
}

function runStdioServer() {
  const pending = new Set()
  let stdinEnded = false

  const maybeExit = () => {
    if (stdinEnded && pending.size === 0) {
      process.exit(0)
    }
  }

  const writeResponse = (response, framing) => {
    if (!response) return
    process.stdout.write(encodeFrame(response, framing))
  }

  const parser = createStdioFramingParser(({ raw, framing }) => {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      writeResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        },
        framing
      )
      return
    }

    const task = handleJsonRpcMessage(parsed)
      .then((response) => {
        if (response) {
          writeResponse(response, framing)
        }
      })
      .catch((err) => {
        process.stderr.write(`[dolly-stock-mcp] unexpected error: ${err instanceof Error ? err.message : String(err)}\n`)
        if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'id')) {
          writeResponse(
            {
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32603, message: 'Internal error' }
            },
            framing
          )
        }
      })
      .finally(() => {
        pending.delete(task)
        maybeExit()
      })

    pending.add(task)
  })

  process.stdin.on('data', (chunk) => {
    parser.push(chunk)
  })

  process.stdin.on('end', () => {
    parser.flush()
    stdinEnded = true
    maybeExit()
  })

  process.stdin.on('error', () => {
    stdinEnded = true
    maybeExit()
  })

  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      process.exit(0)
    }
  })

  process.stdin.resume()
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && resolve(process.argv[1]) === __filename

if (isEntrypoint) {
  runStdioServer()
}
