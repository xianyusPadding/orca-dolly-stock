export type ColorMode = 'stealth' | 'standard' | 'minimal'

export type QuoteSource = 'tencent' | 'sina' | 'none'

export type IntradaySource = 'tencent' | 'eastmoney' | 'none'

export type SearchSource = 'tencent' | 'eastmoney' | 'none'

export type StockMarket = 'sh' | 'sz' | 'bj'

export interface StockSearchCandidate {
  code: string
  name: string
  market: StockMarket
  typeLabel: string
  pinyin?: string
}

export interface StockSearchItem extends StockSearchCandidate {
  inWatchlist: boolean
}

export interface StockSearchResult {
  query: string
  source: SearchSource
  items: StockSearchItem[]
  error?: string
}

export interface StockQuote {
  code: string
  name: string
  price: number
  prevClose: number
  open: number
  high: number
  low: number
  change: number
  changePct: number
  /** 成交量（手） */
  volume: number
  /** 成交额（万元） */
  amount: number
  /** 换手率（%） */
  turnover: number
  /** 市盈率 */
  pe: number | null
  /** 总市值（亿元） */
  marketCap: number | null
  /** 行情时间戳字符串 */
  time: string
}

export interface IntradayPoint {
  time: string
  price: number
  avgPrice: number
  /** 单分钟成交量（手） */
  volume: number
}

export interface IntradaySeries {
  code: string
  name: string
  date: string
  prevClose: number
  source: IntradaySource
  points: IntradayPoint[]
}

export interface ThemeGroup {
  id: string
  name: string
  builtin?: boolean
}

export interface ThemeGroupStats {
  id: string
  name: string
  builtin: boolean
  count: number
  avgChangePct: number
  upCount: number
  downCount: number
  flatCount: number
  leader: {
    code: string
    name: string
    changePct: number
  } | null
  codes: string[]
}

export interface StockAlertRule {
  targetHigh?: number | null
  targetLow?: number | null
  customChangePct?: number | null
}

export type AlertKind =
  | 'daily_change'
  | 'limit_move'
  | 'spike_5m'
  | 'target_high'
  | 'target_low'
  | 'custom_change'

export interface AlertRecord {
  id: string
  code: string
  name: string
  kind: AlertKind
  ruleKey: string
  title: string
  body: string
  price: number
  changePct: number
  triggeredAt: number
}

export interface PluginSettings {
  showStatusBar: boolean
  showAlerts: boolean
  refreshIntervalMs: number
  colorMode: ColorMode
  stealthColor: string
  alertChangePct: number
  alertSpikePct: number
  alertCooldownMin: number
  onlyTradingHours: boolean
}

export interface LeekFundConfig {
  stocks: string[]
  statusBarStock: string[]
  interval?: number
  stockSort?: number
  riseColor?: string
  fallColor?: string
  sourceFound: boolean
  error?: string
}

export interface BoardSnapshot {
  quotes: StockQuote[]
  watchlist: string[]
  statusBarCodes: string[]
  themes: ThemeGroup[]
  themeStats: ThemeGroupStats[]
  stockThemes: Record<string, string[]>
  alertRules: Record<string, StockAlertRule>
  alerts: AlertRecord[]
  settings: PluginSettings
  isTradingHours: boolean
  lastUpdatedAt: number | null
  source: QuoteSource
  lastError: string | null
}
