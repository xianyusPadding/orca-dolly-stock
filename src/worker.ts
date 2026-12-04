import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { AlertEngine, type PersistedCooldownState } from './alerts'
import { DEFAULT_LEEKFUND_SETTINGS_PATH, loadLeekFundConfig, normalizeStockCode } from './leekfund'
import { fetchIntraday, fetchQuotes, isTradingTime, type FetchLike } from './market'
import { BUILTIN_THEMES, buildSeedThemeAssignments, computeThemeStats } from './themes'
import type {
  AlertRecord,
  BoardSnapshot,
  ColorMode,
  PluginSettings,
  QuoteSource,
  StockAlertRule,
  StockQuote,
  ThemeGroup
} from './types'

const STORAGE_KEYS = {
  watchlist: 'watchlist',
  statusBarCodes: 'statusBarCodes',
  themes: 'themes',
  stockThemes: 'stockThemes',
  alertRules: 'alertRules',
  alerts: 'alerts',
  alertCooldowns: 'alertCooldowns',
  initialized: 'initialized'
} as const

const FALLBACK_CODES = ['sz003021', 'sz300604', 'sh588170', 'sz300454', 'sz399006']
const MAX_ALERT_LOGS = 200
const STATUS_BAR_SLOTS = ['sb-0', 'sb-1', 'sb-2', 'sb-3', 'sb-4'] as const

const DEFAULT_SETTINGS: PluginSettings = {
  refreshIntervalMs: 3000,
  colorMode: 'stealth',
  stealthColor: '#464646',
  alertChangePct: 5,
  alertSpikePct: 3,
  alertCooldownMin: 30,
  onlyTradingHours: true
}

export interface WorkerTestHooks {
  fetcher?: FetchLike
  leekFundPath?: string
  now?: () => Date
  disablePolling?: boolean
}

let testHooks: WorkerTestHooks = {}

export function __setTestHooks(hooks: WorkerTestHooks): void {
  testHooks = hooks
}

export function __resetTestHooks(): void {
  testHooks = {}
}

let activeCleanup: (() => void) | null = null

function parseSettings(raw: Record<string, JsonValue> | undefined): PluginSettings {
  const s = raw ?? {}
  const colorModeRaw = s.colorMode
  const colorMode: ColorMode =
    colorModeRaw === 'standard' || colorModeRaw === 'minimal' || colorModeRaw === 'stealth'
      ? colorModeRaw
      : DEFAULT_SETTINGS.colorMode
  const refreshIntervalMs =
    typeof s.refreshIntervalMs === 'number' && Number.isFinite(s.refreshIntervalMs)
      ? Math.max(2000, Math.min(60000, Math.round(s.refreshIntervalMs)))
      : DEFAULT_SETTINGS.refreshIntervalMs
  const stealthColor =
    typeof s.stealthColor === 'string' && s.stealthColor.trim() ? s.stealthColor.trim() : DEFAULT_SETTINGS.stealthColor
  const alertChangePct =
    typeof s.alertChangePct === 'number' && Number.isFinite(s.alertChangePct)
      ? Math.max(0.5, Math.min(30, s.alertChangePct))
      : DEFAULT_SETTINGS.alertChangePct
  const alertSpikePct =
    typeof s.alertSpikePct === 'number' && Number.isFinite(s.alertSpikePct)
      ? Math.max(0.5, Math.min(20, s.alertSpikePct))
      : DEFAULT_SETTINGS.alertSpikePct
  const alertCooldownMin =
    typeof s.alertCooldownMin === 'number' && Number.isFinite(s.alertCooldownMin)
      ? Math.max(1, Math.min(480, Math.round(s.alertCooldownMin)))
      : DEFAULT_SETTINGS.alertCooldownMin
  const onlyTradingHours =
    typeof s.onlyTradingHours === 'boolean' ? s.onlyTradingHours : DEFAULT_SETTINGS.onlyTradingHours

  return {
    refreshIntervalMs,
    colorMode,
    stealthColor,
    alertChangePct,
    alertSpikePct,
    alertCooldownMin,
    onlyTradingHours
  }
}

function formatAmountWan(amountWan: number): string {
  if (!Number.isFinite(amountWan) || amountWan <= 0) return '--'
  if (amountWan >= 10000) return `${(amountWan / 10000).toFixed(2)}亿`
  return `${amountWan.toFixed(0)}万`
}

function formatPrice(price: number, code: string): string {
  if (!Number.isFinite(price)) return '--'
  const isEtf =
    code.startsWith('sh51') ||
    code.startsWith('sh56') ||
    code.startsWith('sh588') ||
    code.startsWith('sh589') ||
    code.startsWith('sz159')
  return isEtf ? price.toFixed(3) : price.toFixed(2)
}

function shortLabelForStatusBar(quote: StockQuote, mode: ColorMode): string {
  const pct = `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`
  if (mode === 'minimal') {
    return `${quote.code.slice(2)} ${pct}`
  }
  const shortName = quote.name.length > 4 ? quote.name.slice(0, 4) : quote.name
  if (mode === 'stealth') {
    return `${shortName} ${pct}`
  }
  return `${shortName} ${formatPrice(quote.price, quote.code)} ${pct}`
}

export default function activate(orca: OrcaWorkerApi): void {
  // 清理可能残留的上一次状态
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let refreshPromise: Promise<void> | null = null
  const disposables: Disposable[] = []

  let settings: PluginSettings = { ...DEFAULT_SETTINGS }
  let watchlist: string[] = []
  let statusBarCodes: string[] = []
  let themes: ThemeGroup[] = [...BUILTIN_THEMES]
  let stockThemes: Record<string, string[]> = {}
  let alertRules: Record<string, StockAlertRule> = {}
  let alerts: AlertRecord[] = []
  let quotesMap = new Map<string, StockQuote>()
  let lastUpdatedAt: number | null = null
  let lastSource: QuoteSource = 'none'
  let lastError: string | null = null
  let alertEngine = new AlertEngine()

  const getNow = (): Date => (testHooks.now ? testHooks.now() : new Date())
  const getFetcher = (): FetchLike => testHooks.fetcher ?? (fetch as unknown as FetchLike)

  function orderedQuotes(): StockQuote[] {
    const list: StockQuote[] = []
    for (const code of watchlist) {
      const q = quotesMap.get(code)
      if (q) list.push(q)
    }
    return list
  }

  function buildSnapshot(): BoardSnapshot {
    const quotes = orderedQuotes()
    return {
      quotes,
      watchlist: [...watchlist],
      statusBarCodes: [...statusBarCodes],
      themes: [...themes],
      themeStats: computeThemeStats(themes, stockThemes, watchlist, quotes),
      stockThemes: { ...stockThemes },
      alertRules: { ...alertRules },
      alerts: [...alerts],
      settings: { ...settings },
      isTradingHours: isTradingTime(getNow()),
      lastUpdatedAt,
      source: lastSource,
      lastError
    }
  }

  function postStateChanged(): void {
    if (disposed) return
    orca.panels.post('state.changed', { snapshot: buildSnapshot() })
  }

  async function saveStorage(key: string, value: unknown): Promise<void> {
    await orca.storage.set(key, value as JsonValue)
  }

  async function updateStatusBar(): Promise<void> {
    if (disposed) return
    const mode = settings.colorMode
    const calls: Promise<unknown>[] = []

    for (let i = 0; i < STATUS_BAR_SLOTS.length; i++) {
      const id = STATUS_BAR_SLOTS[i]
      const code = statusBarCodes[i]
      if (!code) {
        calls.push(
          orca.host.call('statusBar.update', {
            id,
            visible: false
          })
        )
        continue
      }

      const q = quotesMap.get(code)
      if (!q) {
        calls.push(
          orca.host.call('statusBar.update', {
            id,
            text: mode === 'minimal' ? code.slice(2) : code,
            tone: 'neutral',
            tooltip: `${code} 等待行情加载...（点击刷新）`,
            visible: true
          })
        )
        continue
      }

      let tone: 'neutral' | 'danger' | 'success' = 'neutral'
      if (mode === 'standard') {
        tone = q.changePct > 0 ? 'danger' : q.changePct < 0 ? 'success' : 'neutral'
      }

      const pct = `${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}%`
      const tooltip = [
        `${q.name} (${q.code})`,
        `现价: ${formatPrice(q.price, q.code)} (${pct})`,
        `今开: ${formatPrice(q.open, q.code)}  昨收: ${formatPrice(q.prevClose, q.code)}`,
        `最高: ${formatPrice(q.high, q.code)}  最低: ${formatPrice(q.low, q.code)}`,
        `成交额: ${formatAmountWan(q.amount)}  换手: ${q.turnover.toFixed(2)}%`,
        `点击立即刷新`
      ].join('\n')

      calls.push(
        orca.host.call('statusBar.update', {
          id,
          text: shortLabelForStatusBar(q, mode),
          tone,
          tooltip,
          visible: true
        })
      )
    }

    const modeLabel = mode === 'stealth' ? '摸鱼' : mode === 'standard' ? '红绿' : '极简'
    const alertBadge = alerts.length > 0 ? `·${alerts.length}` : ''
    calls.push(
      orca.host.call('statusBar.update', {
        id: 'sb-status',
        icon: 'activity',
        text: `${modeLabel}${alertBadge}`,
        tone: 'neutral',
        tooltip: `多莉看盘（${modeLabel}模式）\n自选 ${watchlist.length} 只 | 今日异动 ${alerts.length} 条\n点击切换摸鱼配色模式`,
        visible: true
      })
    )

    await Promise.allSettled(calls)
  }

  async function refreshQuotes(forceAlertCheck = false): Promise<void> {
    if (disposed) return
    if (refreshPromise) return refreshPromise

    refreshPromise = (async () => {
      const now = getNow()
      const trading = isTradingTime(now)
      if (watchlist.length === 0) {
        lastUpdatedAt = now.getTime()
        lastSource = 'none'
        await updateStatusBar()
        return
      }

      try {
        const { quotes, source } = await fetchQuotes(watchlist, getFetcher())
        if (disposed) return

        const nextMap = new Map<string, StockQuote>(quotesMap)
        for (const q of quotes) {
          nextMap.set(q.code, q)
        }
        quotesMap = nextMap
        lastSource = source
        lastUpdatedAt = now.getTime()
        lastError = null

        // 为未分组的股票补充智能预分组种子（仅填补空缺，不覆盖用户修改）
        const seededThemes = buildSeedThemeAssignments(watchlist, quotesMap, stockThemes)
        const changedSeed = Object.keys(seededThemes).length !== Object.keys(stockThemes).length
        if (changedSeed) {
          stockThemes = seededThemes
          await saveStorage(STORAGE_KEYS.stockThemes, stockThemes)
        }

        // 评估盘中异动提醒（冷启动或非交易时段不误报）
        const allowAlerts = forceAlertCheck || !settings.onlyTradingHours || trading
        const triggered = alertEngine.evaluate(quotes, settings, alertRules, {
          nowMs: now.getTime(),
          allowAlerts
        })

        if (triggered.length > 0) {
          alerts = [...triggered, ...alerts].slice(0, MAX_ALERT_LOGS)
          await Promise.all([
            saveStorage(STORAGE_KEYS.alerts, alerts),
            saveStorage(STORAGE_KEYS.alertCooldowns, alertEngine.exportCooldownState(now.getTime()))
          ])
          for (const item of triggered) {
            void orca.host.call('notifications.show', {
              title: item.title,
              body: item.body
            })
          }
          orca.panels.post('alerts.triggered', { alerts: triggered })
        }

        orca.panels.post('quotes.updated', {
          quotes: orderedQuotes(),
          lastUpdatedAt,
          isTradingHours: trading,
          source: lastSource,
          lastError: null
        })
        await updateStatusBar()
      } catch (err) {
        lastError = err instanceof Error ? err.message : '拉取行情失败'
        orca.log(`行情刷新失败: ${lastError}`)
        orca.panels.post('quotes.updated', {
          quotes: orderedQuotes(),
          lastUpdatedAt: lastUpdatedAt ?? now.getTime(),
          isTradingHours: trading,
          source: lastSource,
          lastError
        })
      }
    })().finally(() => {
      refreshPromise = null
    })

    return refreshPromise
  }

  function scheduleNextPoll(): void {
    if (disposed || testHooks.disablePolling) return
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }

    const trading = isTradingTime(getNow())
    // 非交易时段若开启 onlyTradingHours，则降频为每 60 秒检查一次是否进入交易时段（不发行情请求）
    const delay = !settings.onlyTradingHours || trading ? settings.refreshIntervalMs : 60_000

    pollTimer = setTimeout(async () => {
      if (disposed) return
      const nowTrading = isTradingTime(getNow())
      if (!settings.onlyTradingHours || nowTrading) {
        await refreshQuotes(false)
      }
      scheduleNextPoll()
    }, delay)
  }

  async function importFromLeekFund(customPath?: string): Promise<{
    ok: boolean
    importedCount: number
    statusBarCount: number
    error?: string
  }> {
    const path = customPath ?? testHooks.leekFundPath ?? DEFAULT_LEEKFUND_SETTINGS_PATH
    const cfg = loadLeekFundConfig(path)
    if (!cfg.sourceFound || cfg.stocks.length === 0) {
      return {
        ok: false,
        importedCount: 0,
        statusBarCount: 0,
        error: cfg.error ?? 'LeekFund 配置中未找到有效自选股'
      }
    }

    watchlist = [...cfg.stocks]
    statusBarCodes = cfg.statusBarStock.length > 0 ? cfg.statusBarStock.slice(0, 5) : watchlist.slice(0, 5)
    // 为导入的股票初始化智能预分组
    stockThemes = buildSeedThemeAssignments(watchlist, quotesMap, stockThemes)

    await Promise.all([
      saveStorage(STORAGE_KEYS.watchlist, watchlist),
      saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes),
      saveStorage(STORAGE_KEYS.stockThemes, stockThemes),
      saveStorage(STORAGE_KEYS.initialized, true)
    ])

    await refreshQuotes(false)
    postStateChanged()

    return {
      ok: true,
      importedCount: watchlist.length,
      statusBarCount: statusBarCodes.length
    }
  }

  async function initState(): Promise<void> {
    const [
      rawSettings,
      storedInitialized,
      storedWatchlist,
      storedStatusBar,
      storedThemes,
      storedStockThemes,
      storedAlertRules,
      storedAlerts,
      storedCooldowns
    ] = await Promise.all([
      orca.settings.get(),
      orca.storage.get(STORAGE_KEYS.initialized),
      orca.storage.get(STORAGE_KEYS.watchlist),
      orca.storage.get(STORAGE_KEYS.statusBarCodes),
      orca.storage.get(STORAGE_KEYS.themes),
      orca.storage.get(STORAGE_KEYS.stockThemes),
      orca.storage.get(STORAGE_KEYS.alertRules),
      orca.storage.get(STORAGE_KEYS.alerts),
      orca.storage.get(STORAGE_KEYS.alertCooldowns)
    ])

    settings = parseSettings(rawSettings)

    if (Array.isArray(storedThemes) && storedThemes.length > 0) {
      themes = storedThemes as unknown as ThemeGroup[]
    } else {
      themes = [...BUILTIN_THEMES]
    }

    if (storedStockThemes && typeof storedStockThemes === 'object' && !Array.isArray(storedStockThemes)) {
      stockThemes = storedStockThemes as unknown as Record<string, string[]>
    }

    if (storedAlertRules && typeof storedAlertRules === 'object' && !Array.isArray(storedAlertRules)) {
      alertRules = storedAlertRules as unknown as Record<string, StockAlertRule>
    }

    if (Array.isArray(storedAlerts)) {
      alerts = (storedAlerts as unknown as AlertRecord[]).slice(0, MAX_ALERT_LOGS)
    }

    if (storedCooldowns && typeof storedCooldowns === 'object' && !Array.isArray(storedCooldowns)) {
      alertEngine = new AlertEngine(storedCooldowns as unknown as PersistedCooldownState, getNow().getTime())
    } else {
      alertEngine = new AlertEngine(null, getNow().getTime())
    }

    if (Array.isArray(storedWatchlist) && storedWatchlist.length > 0) {
      watchlist = (storedWatchlist as unknown[]).filter((x): x is string => typeof x === 'string')
      statusBarCodes = Array.isArray(storedStatusBar)
        ? (storedStatusBar as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 5)
        : watchlist.slice(0, 5)
    } else if (!storedInitialized) {
      // 首次空存储：自动尝试安全导入 LeekFund
      const imported = loadLeekFundConfig(testHooks.leekFundPath ?? DEFAULT_LEEKFUND_SETTINGS_PATH)
      if (imported.sourceFound && imported.stocks.length > 0) {
        watchlist = imported.stocks
        statusBarCodes =
          imported.statusBarStock.length > 0 ? imported.statusBarStock.slice(0, 5) : watchlist.slice(0, 5)
      } else {
        watchlist = [...FALLBACK_CODES]
        statusBarCodes = [...FALLBACK_CODES]
      }
      stockThemes = buildSeedThemeAssignments(watchlist, quotesMap, stockThemes)
      await Promise.all([
        saveStorage(STORAGE_KEYS.watchlist, watchlist),
        saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes),
        saveStorage(STORAGE_KEYS.themes, themes),
        saveStorage(STORAGE_KEYS.stockThemes, stockThemes),
        saveStorage(STORAGE_KEYS.initialized, true)
      ])
    }

    await refreshQuotes(false)
    scheduleNextPoll()
  }

  const readyPromise = initState().catch((err) => {
    orca.log(`初始化失败: ${err instanceof Error ? err.message : String(err)}`)
  })

  // 监听 Settings 变更
  disposables.push(
    orca.settings.onDidChange(async () => {
      if (disposed) return
      const raw = await orca.settings.get()
      settings = parseSettings(raw)
      await updateStatusBar()
      scheduleNextPoll()
      postStateChanged()
    })
  )

  // 注册 Panel RPC Handlers
  disposables.push(
    orca.panels.handle('stock.getSnapshot', async () => {
      await readyPromise
      if (quotesMap.size === 0 && watchlist.length > 0) {
        await refreshQuotes(false)
      }
      return buildSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('stock.refresh', async () => {
      await readyPromise
      await refreshQuotes(false)
      return buildSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('stock.add', async (input) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) {
        return { ok: false, error: '无效代码，请输入如 sh688183、sz300454 或 6 位代码', snapshot: buildSnapshot() }
      }
      if (!watchlist.includes(code)) {
        watchlist = [code, ...watchlist]
        await saveStorage(STORAGE_KEYS.watchlist, watchlist)
        await refreshQuotes(false)
        postStateChanged()
      }
      return { ok: true, code, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('stock.remove', async (input) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) return { ok: false, snapshot: buildSnapshot() }
      watchlist = watchlist.filter((c) => c !== code)
      statusBarCodes = statusBarCodes.filter((c) => c !== code)
      quotesMap.delete(code)
      delete stockThemes[code]
      delete alertRules[code]
      await Promise.all([
        saveStorage(STORAGE_KEYS.watchlist, watchlist),
        saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes),
        saveStorage(STORAGE_KEYS.stockThemes, stockThemes),
        saveStorage(STORAGE_KEYS.alertRules, alertRules)
      ])
      await updateStatusBar()
      postStateChanged()
      return { ok: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('stock.toggleStatusBar', async (input) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) return { ok: false, pinned: false, error: '无效股票代码', snapshot: buildSnapshot() }
      if (statusBarCodes.includes(code)) {
        statusBarCodes = statusBarCodes.filter((c) => c !== code)
        await saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes)
        await updateStatusBar()
        postStateChanged()
        return { ok: true, pinned: false, snapshot: buildSnapshot() }
      }
      if (statusBarCodes.length >= 5) {
        return {
          ok: false,
          pinned: false,
          error: '状态栏最多固定 5 只股票，请先取消一只后再添加',
          snapshot: buildSnapshot()
        }
      }
      statusBarCodes = [...statusBarCodes, code]
      await saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes)
      await updateStatusBar()
      postStateChanged()
      return { ok: true, pinned: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('stock.intraday', async (input, { signal }) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) {
        return { code: '', name: '', date: '', prevClose: 0, source: 'none', points: [] }
      }
      const series = await fetchIntraday(code, getFetcher(), signal)
      if (!series.name || series.name === code) {
        const q = quotesMap.get(code)
        if (q) series.name = q.name
      }
      return series
    })
  )

  disposables.push(
    orca.panels.handle('theme.save', async (input) => {
      await readyPromise
      const name = (input?.name ?? '').trim()
      if (!name) return { ok: false, error: '题材名称不能为空', snapshot: buildSnapshot() }
      if (input?.id) {
        const target = themes.find((t) => t.id === input.id)
        if (!target) return { ok: false, error: '未找到指定题材分组', snapshot: buildSnapshot() }
        target.name = name
        await saveStorage(STORAGE_KEYS.themes, themes)
        postStateChanged()
        return { ok: true, id: target.id, snapshot: buildSnapshot() }
      }
      const id = `custom-${Date.now().toString(36)}`
      themes = [...themes, { id, name, builtin: false }]
      await saveStorage(STORAGE_KEYS.themes, themes)
      postStateChanged()
      return { ok: true, id, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('theme.delete', async (input) => {
      await readyPromise
      const id = input?.id
      if (!id) return { ok: false, error: '缺少分组 ID', snapshot: buildSnapshot() }
      themes = themes.filter((t) => t.id !== id)
      for (const code of Object.keys(stockThemes)) {
        stockThemes[code] = stockThemes[code].filter((tid) => tid !== id)
        if (stockThemes[code].length === 0) delete stockThemes[code]
      }
      await Promise.all([
        saveStorage(STORAGE_KEYS.themes, themes),
        saveStorage(STORAGE_KEYS.stockThemes, stockThemes)
      ])
      postStateChanged()
      return { ok: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('theme.assign', async (input) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) return { ok: false, snapshot: buildSnapshot() }
      const validIds = new Set(themes.map((t) => t.id))
      const cleaned = Array.from(new Set((input?.themeIds ?? []).filter((id) => validIds.has(id))))
      if (cleaned.length > 0) {
        stockThemes[code] = cleaned
      } else {
        delete stockThemes[code]
      }
      await saveStorage(STORAGE_KEYS.stockThemes, stockThemes)
      postStateChanged()
      return { ok: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('alert.setRule', async (input) => {
      await readyPromise
      const code = normalizeStockCode(input?.code ?? '')
      if (!code) return { ok: false, snapshot: buildSnapshot() }
      const r = input?.rule
      if (
        !r ||
        (r.targetHigh == null && r.targetLow == null && r.customChangePct == null)
      ) {
        delete alertRules[code]
      } else {
        alertRules[code] = {
          targetHigh: r.targetHigh ?? null,
          targetLow: r.targetLow ?? null,
          customChangePct: r.customChangePct ?? null
        }
      }
      await saveStorage(STORAGE_KEYS.alertRules, alertRules)
      postStateChanged()
      return { ok: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('alert.clearLogs', async () => {
      await readyPromise
      alerts = []
      await saveStorage(STORAGE_KEYS.alerts, alerts)
      await updateStatusBar()
      postStateChanged()
      return { ok: true, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('settings.setColorMode', async (input) => {
      await readyPromise
      const nextMode: ColorMode =
        input?.colorMode === 'standard' || input?.colorMode === 'minimal' ? input.colorMode : 'stealth'
      settings = { ...settings, colorMode: nextMode }
      await orca.settings.set('colorMode', nextMode)
      await updateStatusBar()
      postStateChanged()
      return { ok: true, colorMode: nextMode, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('leekfund.import', async (input) => {
      await readyPromise
      const res = await importFromLeekFund(input?.path)
      return { ...res, snapshot: buildSnapshot() }
    })
  )

  // 注册 Commands
  disposables.push(
    orca.commands.register('dolly-stock.refresh', async () => {
      await readyPromise
      await refreshQuotes(false)
      return `已刷新 ${quotesMap.size} 只行情（源：${lastSource}）`
    })
  )

  disposables.push(
    orca.commands.register('dolly-stock.toggleStealth', async () => {
      await readyPromise
      const cycle: ColorMode[] = ['stealth', 'standard', 'minimal']
      const idx = cycle.indexOf(settings.colorMode)
      const nextMode = cycle[(idx + 1) % cycle.length]
      settings = { ...settings, colorMode: nextMode }
      await orca.settings.set('colorMode', nextMode)
      await updateStatusBar()
      postStateChanged()
      const label = nextMode === 'stealth' ? '摸鱼深灰' : nextMode === 'standard' ? '标准红绿' : '极简隐蔽'
      return `已切换配色模式：${label}`
    })
  )

  disposables.push(
    orca.commands.register('dolly-stock.importLeekFund', async () => {
      await readyPromise
      const res = await importFromLeekFund()
      if (!res.ok) return `导入失败：${res.error ?? '未知错误'}`
      return `已导入 ${res.importedCount} 只自选股，状态栏固定 ${res.statusBarCount} 只`
    })
  )

  activeCleanup = () => {
    disposed = true
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
  }
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
