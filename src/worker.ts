import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { AlertEngine, type PersistedCooldownState } from './alerts'
import {
  resolveDefaultBridgeDir,
  startLocalBridgeServer,
  writeSnapshotFile,
  type BridgeInfo,
  type LocalBridgeController
} from './bridge'
import { DEFAULT_LEEKFUND_SETTINGS_PATH, loadLeekFundConfig, normalizeStockCode } from './leekfund'
import { fetchIntraday, fetchQuotes, isTradingTime, searchStocks, type FetchLike } from './market'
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

export const DEFAULT_STARTER_WATCHLIST = [
  'sh000001', // 上证指数
  'sz399001', // 深证成指
  'sz399006', // 创业板指
  'sh000688', // 科创50
  'sh510300', // 沪深300ETF
  'sh588000', // 科创50ETF
  'sz159915', // 创业板ETF
  'sh512480', // 半导体ETF
  'sh515880', // 通信ETF
  'sz159530' // 机器人ETF
] as const

export const DEFAULT_STARTER_STATUS_BAR_CODES = [
  'sh000001', // 上证指数
  'sz399006', // 创业板指
  'sh000688' // 科创50
] as const

const MAX_ALERT_LOGS = 200
const STATUS_BAR_SLOTS = ['sb-0', 'sb-1', 'sb-2', 'sb-3', 'sb-4'] as const

const DEFAULT_SETTINGS: PluginSettings = {
  showStatusBar: true,
  showAlerts: true,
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
  /** 覆盖快照与桥接目录（传 null 可显式禁用本地快照与桥接服务） */
  bridgeDir?: string | null
  /** 禁用本地 HTTP 桥接服务（仍可按 bridgeDir 写入 snapshot.json） */
  disableBridgeServer?: boolean
  /** 本地桥接监听就绪回调，便于测试同步等待 */
  onBridgeReady?: (info: BridgeInfo) => void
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
  const showStatusBar =
    typeof s.showStatusBar === 'boolean' ? s.showStatusBar : DEFAULT_SETTINGS.showStatusBar
  const showAlerts =
    typeof s.showAlerts === 'boolean' ? s.showAlerts : DEFAULT_SETTINGS.showAlerts
  const onlyTradingHours =
    typeof s.onlyTradingHours === 'boolean' ? s.onlyTradingHours : DEFAULT_SETTINGS.onlyTradingHours

  return {
    showStatusBar,
    showAlerts,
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

  const effectiveBridgeDir: string | null = (() => {
    if (testHooks.bridgeDir !== undefined) {
      return testHooks.bridgeDir
    }
    const envDir = process.env.DOLLY_STOCK_BRIDGE_DIR?.trim()
    if (envDir) {
      return envDir
    }
    if (Object.keys(testHooks).length > 0 || Boolean(process.env.NODE_TEST_CONTEXT)) {
      return null
    }
    return resolveDefaultBridgeDir()
  })()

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

  function syncSnapshotFile(): void {
    if (disposed || !effectiveBridgeDir) return
    writeSnapshotFile(effectiveBridgeDir, buildSnapshot(), getNow(), (msg) => orca.log(msg))
  }

  function postStateChanged(): void {
    if (disposed) return
    const snapshot = buildSnapshot()
    orca.panels.post('state.changed', { snapshot })
    if (effectiveBridgeDir) {
      writeSnapshotFile(effectiveBridgeDir, snapshot, getNow(), (msg) => orca.log(msg))
    }
  }

  async function saveStorage(key: string, value: unknown): Promise<void> {
    await orca.storage.set(key, value as JsonValue)
  }

  function postStatusBarPopover(open: boolean, sourceSlot: number | null): void {
    if (disposed) return
    const sourceCode = open && sourceSlot !== null ? (statusBarCodes[sourceSlot] ?? null) : null
    orca.panels.post('statusbar.popover', {
      open,
      sourceSlot: open ? sourceSlot : null,
      sourceCode
    })
  }

  async function setShowStatusBar(visible: boolean, closePopover = false): Promise<void> {
    if (!visible && closePopover) {
      postStatusBarPopover(false, null)
    }
    settings = { ...settings, showStatusBar: visible }
    await orca.settings.set('showStatusBar', visible)
    await updateStatusBar()
    postStateChanged()
  }

  async function setShowAlerts(visible: boolean): Promise<void> {
    settings = { ...settings, showAlerts: visible }
    await orca.settings.set('showAlerts', visible)
    await updateStatusBar()
    postStateChanged()
  }

  async function cycleColorMode(): Promise<ColorMode> {
    const cycle: ColorMode[] = ['stealth', 'standard', 'minimal']
    const idx = cycle.indexOf(settings.colorMode)
    const nextMode = cycle[(idx + 1) % cycle.length]
    settings = { ...settings, colorMode: nextMode }
    await orca.settings.set('colorMode', nextMode)
    await updateStatusBar()
    postStateChanged()
    return nextMode
  }

  async function switchStatusBarSlot(
    slotIndex?: number | null,
    targetCode?: string
  ): Promise<{ ok: boolean; statusBarCodes: string[]; switchedTo?: string; error?: string }> {
    if (watchlist.length === 0) {
      return { ok: false, statusBarCodes: [...statusBarCodes], error: '当前自选列表为空' }
    }

    let switchedTo: string | undefined

    if (typeof targetCode === 'string' && targetCode.trim()) {
      const code = normalizeStockCode(targetCode)
      if (!code) {
        return { ok: false, statusBarCodes: [...statusBarCodes], error: '无效股票代码' }
      }
      if (!watchlist.includes(code)) {
        return { ok: false, statusBarCodes: [...statusBarCodes], error: '该标的未在自选列表中' }
      }

      const next = [...statusBarCodes]
      const existingIdx = next.indexOf(code)
      if (slotIndex != null && slotIndex >= 0 && slotIndex < 5) {
        if (slotIndex < next.length) {
          if (existingIdx === slotIndex) {
            switchedTo = code
          } else if (existingIdx !== -1) {
            const tmp = next[slotIndex]
            next[slotIndex] = next[existingIdx]
            next[existingIdx] = tmp
            switchedTo = code
          } else {
            next[slotIndex] = code
            switchedTo = code
          }
        } else {
          if (existingIdx === -1 && next.length < 5) {
            next.push(code)
          }
          switchedTo = code
        }
      } else {
        if (existingIdx === -1) {
          if (next.length < 5) {
            next.push(code)
          } else {
            next[0] = code
          }
        } else if (existingIdx > 0) {
          next.splice(existingIdx, 1)
          next.unshift(code)
        }
        switchedTo = code
      }
      statusBarCodes = next.slice(0, 5)
    } else if (slotIndex != null && slotIndex >= 0 && slotIndex < statusBarCodes.length) {
      const currentCode = statusBarCodes[slotIndex]
      const inBar = new Set(statusBarCodes)
      const curWatchIdx = watchlist.indexOf(currentCode)
      const startIdx = curWatchIdx >= 0 ? curWatchIdx + 1 : 0
      let candidate: string | null = null
      for (let offset = 0; offset < watchlist.length; offset++) {
        const c = watchlist[(startIdx + offset) % watchlist.length]
        if (!inBar.has(c)) {
          candidate = c
          break
        }
      }
      if (candidate) {
        const next = [...statusBarCodes]
        next[slotIndex] = candidate
        statusBarCodes = next
        switchedTo = candidate
      } else if (statusBarCodes.length > 1) {
        statusBarCodes = [...statusBarCodes.slice(1), statusBarCodes[0]]
        switchedTo = statusBarCodes[slotIndex]
      } else {
        return { ok: false, statusBarCodes: [...statusBarCodes], error: '自选列表没有其他可切换的标的' }
      }
    } else {
      const batchSize = Math.max(1, Math.min(5, statusBarCodes.length || 5))
      if (watchlist.length <= batchSize) {
        if (statusBarCodes.length > 1) {
          statusBarCodes = [...statusBarCodes.slice(1), statusBarCodes[0]]
          switchedTo = statusBarCodes[0]
        } else if (statusBarCodes.length === 0) {
          statusBarCodes = watchlist.slice(0, batchSize)
          switchedTo = statusBarCodes[0]
        } else {
          return { ok: false, statusBarCodes: [...statusBarCodes], error: '自选列表没有其他可切换的标的' }
        }
      } else {
        const lastCode = statusBarCodes[statusBarCodes.length - 1]
        const lastIdx = lastCode ? watchlist.indexOf(lastCode) : -1
        const startIdx = lastIdx >= 0 ? (lastIdx + 1) % watchlist.length : 0
        const nextBatch: string[] = []
        for (let i = 0; i < batchSize; i++) {
          nextBatch.push(watchlist[(startIdx + i) % watchlist.length])
        }
        statusBarCodes = nextBatch
        switchedTo = nextBatch[0]
      }
    }

    await saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes)
    await updateStatusBar()
    postStateChanged()
    return { ok: true, statusBarCodes: [...statusBarCodes], switchedTo }
  }

  async function reorderStatusBar(
    rawCodes: unknown
  ): Promise<{ ok: boolean; statusBarCodes: string[]; error?: string }> {
    if (!Array.isArray(rawCodes)) {
      return { ok: false, statusBarCodes: [...statusBarCodes], error: '无效的状态栏排序参数' }
    }

    const allowed = new Set([...watchlist, ...statusBarCodes])
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const item of rawCodes) {
      if (typeof item !== 'string') continue
      const normalized = normalizeStockCode(item)
      if (!normalized || seen.has(normalized) || !allowed.has(normalized)) continue
      seen.add(normalized)
      cleaned.push(normalized)
      if (cleaned.length >= 5) break
    }

    if (rawCodes.length > 0 && cleaned.length === 0) {
      return { ok: false, statusBarCodes: [...statusBarCodes], error: '未包含有效的自选股代码' }
    }

    statusBarCodes = cleaned
    await saveStorage(STORAGE_KEYS.statusBarCodes, statusBarCodes)
    await updateStatusBar()
    postStateChanged()
    return { ok: true, statusBarCodes: [...statusBarCodes] }
  }

  async function updateStatusBar(): Promise<void> {
    if (disposed) return
    const calls: Promise<unknown>[] = []

    if (!settings.showStatusBar) {
      for (const id of STATUS_BAR_SLOTS) {
        calls.push(orca.host.call('statusBar.update', { id, visible: false }))
      }
      calls.push(orca.host.call('statusBar.update', { id: 'sb-status', visible: false }))
      await Promise.allSettled(calls)
      return
    }

    const mode = settings.colorMode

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
            tooltip: `${code} 等待行情加载...（点击在侧边栏打开快捷操作悬浮窗）`,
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
        `点击在「多莉看盘」侧边栏打开快捷操作悬浮窗`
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
    const alertBadge = settings.showAlerts && alerts.length > 0 ? `·${alerts.length}` : ''
    const statusTooltip = settings.showAlerts
      ? `多莉看盘（${modeLabel}模式）\n自选 ${watchlist.length} 只 | 今日异动 ${alerts.length} 条\n点击在侧边栏打开快捷操作悬浮窗`
      : `多莉看盘（${modeLabel}模式）\n自选 ${watchlist.length} 只\n点击在侧边栏打开快捷操作悬浮窗`
    calls.push(
      orca.host.call('statusBar.update', {
        id: 'sb-status',
        icon: 'activity',
        text: `${modeLabel}${alertBadge}`,
        tone: 'neutral',
        tooltip: statusTooltip,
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
        syncSnapshotFile()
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

        // 评估盘中异动记录（仅面板内静默记录，不弹系统通知；冷启动、非交易时段或关闭异动时不触发）
        if (settings.showAlerts) {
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
            orca.panels.post('alerts.triggered', { alerts: triggered })
          }
        }

        const latestQuotes = orderedQuotes()
        orca.panels.post('quotes.updated', {
          quotes: latestQuotes,
          themeStats: computeThemeStats(themes, stockThemes, watchlist, latestQuotes),
          ...(changedSeed ? { stockThemes: { ...stockThemes } } : {}),
          lastUpdatedAt,
          isTradingHours: trading,
          source: lastSource,
          lastError: null
        })
        await updateStatusBar()
        syncSnapshotFile()
      } catch (err) {
        lastError = err instanceof Error ? err.message : '拉取行情失败'
        orca.log(`行情刷新失败: ${lastError}`)
        const latestQuotes = orderedQuotes()
        orca.panels.post('quotes.updated', {
          quotes: latestQuotes,
          themeStats: computeThemeStats(themes, stockThemes, watchlist, latestQuotes),
          lastUpdatedAt: lastUpdatedAt ?? now.getTime(),
          isTradingHours: trading,
          source: lastSource,
          lastError
        })
        syncSnapshotFile()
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
    if (!cfg.sourceFound) {
      return {
        ok: false,
        importedCount: 0,
        statusBarCount: 0,
        error: '未检测到 VS Code LeekFund 配置，可直接使用预设自选或点击「+自选」手动添加'
      }
    }
    if (cfg.stocks.length === 0) {
      return {
        ok: false,
        importedCount: 0,
        statusBarCount: 0,
        error: cfg.error
          ? `LeekFund 配置解析失败（${cfg.error}），当前自选已保留`
          : 'LeekFund 配置中未找到有效自选股，可直接使用预设自选或点击「+自选」手动添加'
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
      // 首次空存储：自动尝试安全导入 LeekFund，若无配置或为空则兜底初始化通用新手自选池
      const imported = loadLeekFundConfig(testHooks.leekFundPath ?? DEFAULT_LEEKFUND_SETTINGS_PATH)
      if (imported.sourceFound && imported.stocks.length > 0) {
        watchlist = imported.stocks
        statusBarCodes =
          imported.statusBarStock.length > 0 ? imported.statusBarStock.slice(0, 5) : watchlist.slice(0, 5)
      } else {
        watchlist = [...DEFAULT_STARTER_WATCHLIST]
        statusBarCodes = [...DEFAULT_STARTER_STATUS_BAR_CODES]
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
    syncSnapshotFile()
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
      if (!settings.showStatusBar) {
        postStatusBarPopover(false, null)
      }
      await updateStatusBar()
      scheduleNextPoll()
      postStateChanged()
    })
  )

  // 复用业务处理函数，确保面板 RPC 与本地桥接接口完全一致
  async function handleGetSnapshot(): Promise<BoardSnapshot> {
    await readyPromise
    if (quotesMap.size === 0 && watchlist.length > 0) {
      await refreshQuotes(false)
    }
    return buildSnapshot()
  }

  async function handleRefresh(): Promise<BoardSnapshot> {
    await readyPromise
    await refreshQuotes(false)
    return buildSnapshot()
  }

  async function handleSearch(
    input: { query?: string; limit?: number } | undefined,
    signal?: AbortSignal
  ) {
    await readyPromise
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    const rawLimit = typeof input?.limit === 'number' && Number.isFinite(input.limit) ? Math.round(input.limit) : 10
    const limit = Math.max(1, Math.min(30, rawLimit))
    if (!query) {
      return { query: '', source: 'none' as const, items: [] }
    }
    const res = await searchStocks(query, limit, getFetcher(), signal)
    const watchlistSet = new Set(watchlist)
    return {
      query: res.query,
      source: res.source,
      items: res.items.map((item) => ({
        ...item,
        inWatchlist: watchlistSet.has(item.code)
      })),
      ...(res.error ? { error: res.error } : {})
    }
  }

  async function handleAddStock(
    input: { code?: string } | undefined,
    signal?: AbortSignal
  ) {
    await readyPromise
    const raw = typeof input?.code === 'string' ? input.code.trim() : ''
    if (!raw) {
      return { ok: false, error: '请输入股票代码或名称（如 600519、茅台）', snapshot: buildSnapshot() }
    }
    let code = normalizeStockCode(raw)
    let matchedName: string | undefined
    if (!code) {
      const searchRes = await searchStocks(raw, 8, getFetcher(), signal)
      if (searchRes.items.length > 0) {
        const exact = searchRes.items.find((item) => item.name.toLowerCase() === raw.toLowerCase())
        const picked = exact ?? searchRes.items[0]
        code = picked.code
        matchedName = picked.name
      }
    }
    if (!code) {
      return {
        ok: false,
        error: '未找到匹配的股票，请输入代码（如 sh688183、300454）或名称',
        snapshot: buildSnapshot()
      }
    }
    if (!watchlist.includes(code)) {
      watchlist = [code, ...watchlist]
      await saveStorage(STORAGE_KEYS.watchlist, watchlist)
      await refreshQuotes(false)
      postStateChanged()
    }
    const quoteName = quotesMap.get(code)?.name
    const finalName = matchedName ?? quoteName
    return {
      ok: true,
      code,
      ...(finalName ? { matchedName: finalName } : {}),
      snapshot: buildSnapshot()
    }
  }

  async function handleRemoveStock(input: { code?: string } | undefined) {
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
  }

  async function handleToggleStatusBar(input: { code?: string } | undefined) {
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
  }

  async function handleSaveTheme(input: { id?: string; name?: string } | undefined) {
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
  }

  async function handleDeleteTheme(input: { id?: string } | undefined) {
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
  }

  async function handleAssignTheme(input: { code?: string; themeIds?: string[] } | undefined) {
    await readyPromise
    const code = normalizeStockCode(input?.code ?? '')
    if (!code) return { ok: false, snapshot: buildSnapshot() }
    const validIds = new Set(themes.map((t) => t.id))
    const rawIds = Array.isArray(input?.themeIds) ? input.themeIds : []
    const cleaned = Array.from(new Set(rawIds.filter((id): id is string => typeof id === 'string' && validIds.has(id))))
    if (cleaned.length > 0) {
      stockThemes[code] = cleaned
    } else {
      delete stockThemes[code]
    }
    await saveStorage(STORAGE_KEYS.stockThemes, stockThemes)
    postStateChanged()
    return { ok: true, snapshot: buildSnapshot() }
  }

  async function handleSwitchStatusBarSlot(input: { slotIndex?: number | null; code?: string } | undefined) {
    await readyPromise
    const res = await switchStatusBarSlot(input?.slotIndex, input?.code)
    return { ...res, snapshot: buildSnapshot() }
  }

  async function handleReorderStatusBar(input: { codes?: unknown } | undefined) {
    await readyPromise
    const res = await reorderStatusBar(input?.codes)
    return { ...res, snapshot: buildSnapshot() }
  }

  // 启动本地安全桥接服务（仅监听 127.0.0.1 随机空闲端口 + Bearer Token 鉴权）
  const localBridge: LocalBridgeController | null =
    effectiveBridgeDir && !testHooks.disableBridgeServer
      ? startLocalBridgeServer({
          bridgeDir: effectiveBridgeDir,
          now: getNow,
          log: (msg) => orca.log(msg),
          onReady: testHooks.onBridgeReady,
          dispatch: async (action, input, signal) => {
            switch (action) {
              case 'stock.getSnapshot':
                return handleGetSnapshot()
              case 'stock.refresh':
                return handleRefresh()
              case 'stock.search':
                return handleSearch(input as { query?: string; limit?: number } | undefined, signal)
              case 'stock.add':
                return handleAddStock(input as { code?: string } | undefined, signal)
              case 'stock.remove':
                return handleRemoveStock(input as { code?: string } | undefined)
              case 'stock.toggleStatusBar':
                return handleToggleStatusBar(input as { code?: string } | undefined)
              case 'statusBar.reorder':
                return handleReorderStatusBar(input as { codes?: unknown } | undefined)
              case 'statusBar.switchSlot':
                return handleSwitchStatusBarSlot(
                  input as { slotIndex?: number | null; code?: string } | undefined
                )
              case 'theme.save':
                return handleSaveTheme(input as { id?: string; name?: string } | undefined)
              case 'theme.delete':
                return handleDeleteTheme(input as { id?: string } | undefined)
              case 'theme.assign':
                return handleAssignTheme(input as { code?: string; themeIds?: string[] } | undefined)
            }
          }
        })
      : null

  // 注册 Panel RPC Handlers
  disposables.push(
    orca.panels.handle('stock.getSnapshot', async () => handleGetSnapshot())
  )

  disposables.push(
    orca.panels.handle('stock.refresh', async () => handleRefresh())
  )

  disposables.push(
    orca.panels.handle('stock.search', async (input, { signal }) => handleSearch(input, signal))
  )

  disposables.push(
    orca.panels.handle('stock.add', async (input, { signal }) => handleAddStock(input, signal))
  )

  disposables.push(
    orca.panels.handle('stock.remove', async (input) => handleRemoveStock(input))
  )

  disposables.push(
    orca.panels.handle('stock.toggleStatusBar', async (input) => handleToggleStatusBar(input))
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
    orca.panels.handle('theme.save', async (input) => handleSaveTheme(input))
  )

  disposables.push(
    orca.panels.handle('theme.delete', async (input) => handleDeleteTheme(input))
  )

  disposables.push(
    orca.panels.handle('theme.assign', async (input) => handleAssignTheme(input))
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
    orca.panels.handle('settings.setShowStatusBar', async (input) => {
      await readyPromise
      const showStatusBar = Boolean(input?.showStatusBar)
      await setShowStatusBar(showStatusBar)
      return { ok: true, showStatusBar, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('settings.setShowAlerts', async (input) => {
      await readyPromise
      const showAlerts = Boolean(input?.showAlerts)
      await setShowAlerts(showAlerts)
      return { ok: true, showAlerts, snapshot: buildSnapshot() }
    })
  )

  disposables.push(
    orca.panels.handle('statusBar.switchSlot', async (input) => handleSwitchStatusBarSlot(input))
  )

  disposables.push(
    orca.panels.handle('statusBar.reorder', async (input) => handleReorderStatusBar(input))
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
      const nextMode = await cycleColorMode()
      const label = nextMode === 'stealth' ? '摸鱼深灰' : nextMode === 'standard' ? '标准红绿' : '极简隐蔽'
      return `已切换配色模式：${label}`
    })
  )

  disposables.push(
    orca.commands.register('dolly-stock.toggleStatusBar', async () => {
      await readyPromise
      const nextVisible = !settings.showStatusBar
      await setShowStatusBar(nextVisible, true)
      return nextVisible
        ? '已开启状态栏盯盘展示'
        : '已取消状态栏展示，可在多莉看盘侧边栏、插件设置或命令面板重新开启'
    })
  )

  disposables.push(
    orca.commands.register('dolly-stock.cycleStatusBar', async () => {
      await readyPromise
      const res = await switchStatusBarSlot(null)
      if (!res.ok) return res.error ?? '切换失败'
      const switchedName = res.switchedTo ? (quotesMap.get(res.switchedTo)?.name ?? res.switchedTo) : ''
      return switchedName ? `已快速切换状态栏标的（首项：${switchedName}）` : '已快速切换状态栏标的'
    })
  )

  async function handleStatusBarClick(slot: number | 'status'): Promise<string | undefined> {
    await readyPromise
    if (!settings.showStatusBar) {
      return '状态栏盯盘已隐藏，可通过「显示/隐藏状态栏盯盘」重新开启'
    }

    postStatusBarPopover(true, slot === 'status' ? null : slot)
    return undefined
  }

  for (let i = 0; i < STATUS_BAR_SLOTS.length; i++) {
    const slotIndex = i
    disposables.push(
      orca.commands.register(`dolly-stock.statusBarSlot${slotIndex}`, async () => {
        return handleStatusBarClick(slotIndex)
      })
    )
  }

  disposables.push(
    orca.commands.register('dolly-stock.statusBarStatus', async () => {
      return handleStatusBarClick('status')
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
    if (localBridge) {
      localBridge.closeSync()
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
