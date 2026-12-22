import type {
  IntradayPoint,
  IntradaySeries,
  QuoteSource,
  SearchSource,
  StockMarket,
  StockSearchCandidate,
  StockQuote
} from './types'

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
  json(): Promise<unknown>
}>

const TENCENT_BATCH_SIZE = 60
const DEFAULT_SEARCH_TIMEOUT_MS = 4000
const gbkDecoder = new TextDecoder('gbk')
const utf8Decoder = new TextDecoder('utf-8')

function toNum(val: string | undefined, fallback = 0): number {
  if (!val) return fallback
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

function toNullableNum(val: string | undefined): number | null {
  if (!val || val.trim() === '') return null
  const n = Number(val)
  return Number.isFinite(n) ? n : null
}

/**
 * 判断当前是否处于 A 股交易时段（Asia/Shanghai，周一至周五 09:15-11:30、13:00-15:05）
 */
export function isTradingTime(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now)

  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? ''
  if (weekday === 'Sat' || weekday === 'Sun') return false

  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  const mins = (hour === 24 ? 0 : hour) * 60 + minute

  const inMorning = mins >= 9 * 60 + 15 && mins <= 11 * 60 + 30
  const inAfternoon = mins >= 13 * 60 && mins <= 15 * 60 + 5
  return inMorning || inAfternoon
}

/**
 * 解析腾讯批量行情响应文本
 * 示例：v_sh688183="1~生益电子~688183~82.80~89.03~91.00~16511313~...";
 */
export function parseTencentQuotes(text: string): StockQuote[] {
  const quotes: StockQuote[] = []
  const lines = text.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^v_([a-z]{2}\d{6})="([^"]*)"/i)
    if (!match) continue
    const code = match[1].toLowerCase()
    const payload = match[2]
    if (!payload) continue
    const f = payload.split('~')
    if (f.length < 38) continue

    const name = (f[1] ?? '').trim()
    if (!name) continue

    const prevClose = toNum(f[4])
    const rawPrice = toNum(f[3])
    const price = rawPrice > 0 ? rawPrice : prevClose
    const open = toNum(f[5], prevClose)
    const high = toNum(f[33], price)
    const low = toNum(f[34], price)
    const change = f[31] !== undefined && f[31] !== '' ? toNum(f[31]) : Number((price - prevClose).toFixed(4))
    const changePct =
      f[32] !== undefined && f[32] !== ''
        ? toNum(f[32])
        : prevClose > 0
          ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
          : 0

    // 科创板(sh688xxx)腾讯字段[6]为股数，其余多为手数，按合理量纲统一换算为手
    const rawVol = toNum(f[6])
    const volume = code.startsWith('sh688') ? Math.round(rawVol / 100) : rawVol
    // 字段[37]为成交额（万元）
    const amount = toNum(f[37])
    const turnover = toNum(f[38])
    const pe = toNullableNum(f[39])
    const marketCap = toNullableNum(f[45])
    const time = (f[30] ?? '').trim()

    quotes.push({
      code,
      name,
      price,
      prevClose,
      open,
      high,
      low,
      change,
      changePct,
      volume,
      amount,
      turnover,
      pe,
      marketCap,
      time
    })
  }
  return quotes
}

/**
 * 解析新浪批量行情响应文本
 * 示例：var hq_str_sh688183="生益电子,91.000,89.030,82.800,91.000,82.280,...,2026-12-04,15:34:58,00,...";
 */
export function parseSinaQuotes(text: string): StockQuote[] {
  const quotes: StockQuote[] = []
  const lines = text.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^var\s+hq_str_([a-z]{2}\d{6})="([^"]*)"/i)
    if (!match) continue
    const code = match[1].toLowerCase()
    const payload = match[2]
    if (!payload) continue
    const f = payload.split(',')
    if (f.length < 32) continue

    const name = (f[0] ?? '').trim()
    if (!name) continue

    const open = toNum(f[1])
    const prevClose = toNum(f[2])
    const rawPrice = toNum(f[3])
    const price = rawPrice > 0 ? rawPrice : prevClose
    const high = toNum(f[4], price)
    const low = toNum(f[5], price)
    const volume = Math.round(toNum(f[8]) / 100)
    // 新浪成交额为元，转为万元与腾讯对齐
    const amount = Number((toNum(f[9]) / 10000).toFixed(2))
    const change = Number((price - prevClose).toFixed(4))
    const changePct = prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0
    const time = `${(f[30] ?? '').replace(/-/g, '')}${(f[31] ?? '').replace(/:/g, '')}`

    quotes.push({
      code,
      name,
      price,
      prevClose,
      open: open > 0 ? open : prevClose,
      high,
      low,
      change,
      changePct,
      volume,
      amount,
      turnover: 0,
      pe: null,
      marketCap: null,
      time
    })
  }
  return quotes
}

function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size))
  }
  return out
}

export async function fetchTencentQuotes(
  codes: readonly string[],
  fetcher: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal
): Promise<StockQuote[]> {
  if (codes.length === 0) return []
  const batches = chunk(codes, TENCENT_BATCH_SIZE)
  const results = await Promise.all(
    batches.map(async (batch) => {
      const url = `https://qt.gtimg.cn/q=${batch.join(',')}`
      const res = await fetcher(url, { signal })
      if (!res.ok) throw new Error(`Tencent quote HTTP ${res.status}`)
      const buf = await res.arrayBuffer()
      const text = gbkDecoder.decode(buf)
      return parseTencentQuotes(text)
    })
  )
  return results.flat()
}

export async function fetchSinaQuotes(
  codes: readonly string[],
  fetcher: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal
): Promise<StockQuote[]> {
  if (codes.length === 0) return []
  const batches = chunk(codes, TENCENT_BATCH_SIZE)
  const results = await Promise.all(
    batches.map(async (batch) => {
      const url = `https://hq.sinajs.cn/list=${batch.join(',')}`
      const res = await fetcher(url, {
        headers: { Referer: 'https://finance.sina.com.cn/' },
        signal
      })
      if (!res.ok) throw new Error(`Sina quote HTTP ${res.status}`)
      const buf = await res.arrayBuffer()
      const text = gbkDecoder.decode(buf)
      return parseSinaQuotes(text)
    })
  )
  return results.flat()
}

export async function fetchQuotes(
  codes: readonly string[],
  fetcher: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal
): Promise<{ quotes: StockQuote[]; source: QuoteSource }> {
  if (codes.length === 0) return { quotes: [], source: 'none' }
  try {
    const quotes = await fetchTencentQuotes(codes, fetcher, signal)
    if (quotes.length > 0) {
      return { quotes, source: 'tencent' }
    }
    throw new Error('Tencent quote returned empty list')
  } catch {
    const quotes = await fetchSinaQuotes(codes, fetcher, signal)
    return { quotes, source: quotes.length > 0 ? 'sina' : 'none' }
  }
}

/**
 * 解析腾讯分时 JSON 响应
 */
export function parseTencentIntraday(code: string, payload: unknown): IntradaySeries | null {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as {
    code?: number
    data?: Record<
      string,
      {
        data?: { date?: string; data?: string[] }
        qt?: Record<string, string[]>
      }
    >
  }
  if (root.code !== 0 || !root.data) return null
  const entry = root.data[code]
  if (!entry?.data?.data || !Array.isArray(entry.data.data) || entry.data.data.length === 0) {
    return null
  }

  const qtArr = entry.qt?.[code] ?? []
  const name = (qtArr[1] ?? code).trim()
  const prevClose = toNum(qtArr[4])
  const date = entry.data.date ?? ''

  const points: IntradayPoint[] = []
  let prevCumVol = 0

  for (const row of entry.data.data) {
    const parts = row.trim().split(/\s+/)
    if (parts.length < 3) continue
    const rawTime = parts[0]
    const time = rawTime.length === 4 ? `${rawTime.slice(0, 2)}:${rawTime.slice(2)}` : rawTime
    const price = toNum(parts[1])
    const cumVol = toNum(parts[2])
    const cumAmount = toNum(parts[3])
    const minVol = Math.max(0, cumVol - prevCumVol)
    prevCumVol = cumVol

    let avgPrice = price
    if (cumAmount > 0 && cumVol > 0) {
      const vwap100 = cumAmount / (cumVol * 100)
      const vwap1 = cumAmount / cumVol
      // 自动兼容手/股量纲差异（例如科创板或 ETF）
      if (price > 0 && Math.abs(vwap100 - price) / price < 0.35) {
        avgPrice = Number(vwap100.toFixed(4))
      } else if (price > 0 && Math.abs(vwap1 - price) / price < 0.35) {
        avgPrice = Number(vwap1.toFixed(4))
      }
    }

    points.push({ time, price, avgPrice, volume: minVol })
  }

  if (points.length === 0) return null
  return {
    code,
    name,
    date,
    prevClose: prevClose > 0 ? prevClose : points[0].price,
    source: 'tencent',
    points
  }
}

/**
 * 解析东方财富分时 trends2 JSON 响应
 */
export function parseEastmoneyIntraday(code: string, payload: unknown): IntradaySeries | null {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as {
    data?: {
      name?: string
      preClose?: number
      trends?: string[]
    }
  }
  const d = root.data
  if (!d?.trends || !Array.isArray(d.trends) || d.trends.length === 0) return null

  const points: IntradayPoint[] = []
  let date = ''
  for (const row of d.trends) {
    const f = row.split(',')
    if (f.length < 8) continue
    const [dtPart, timePart] = f[0].split(' ')
    if (!date && dtPart) date = dtPart.replace(/-/g, '')
    const time = timePart ?? f[0]
    const price = toNum(f[2])
    const volume = toNum(f[5])
    const avgPrice = toNum(f[7], price)
    points.push({ time, price, avgPrice, volume })
  }

  if (points.length === 0) return null
  return {
    code,
    name: (d.name ?? code).trim(),
    date,
    prevClose: typeof d.preClose === 'number' && d.preClose > 0 ? d.preClose : points[0].price,
    source: 'eastmoney',
    points
  }
}

function toEastmoneySecId(code: string): string {
  const num = code.slice(2)
  const market = code.startsWith('sh') ? '1' : '0'
  return `${market}.${num}`
}

export async function fetchIntraday(
  code: string,
  fetcher: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal
): Promise<IntradaySeries> {
  try {
    const res = await fetcher(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(code)}`, {
      signal
    })
    if (res.ok) {
      const json = await res.json()
      const parsed = parseTencentIntraday(code, json)
      if (parsed && parsed.points.length > 0) return parsed
    }
  } catch {
    // 降级到东方财富
  }

  try {
    const secid = toEastmoneySecId(code)
    const url = `https://push2.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&secid=${encodeURIComponent(secid)}`
    const res = await fetcher(url, { signal })
    if (res.ok) {
      const json = await res.json()
      const parsed = parseEastmoneyIntraday(code, json)
      if (parsed && parsed.points.length > 0) return parsed
    }
  } catch {
    // 全部失败返回空序列
  }

  return {
    code,
    name: code,
    date: '',
    prevClose: 0,
    source: 'none',
    points: []
  }
}

function decodeUnicodeEscapes(raw: string): string {
  return raw.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function resolveTencentTypeLabel(typeTag: string, name: string): string | null {
  const tag = typeTag.trim().toUpperCase()
  if (tag.startsWith('KJ')) return null
  if (tag.includes('ETF') || /ETF/i.test(name)) return 'ETF'
  if (tag === 'LOF' || /LOF/i.test(name)) return 'LOF'
  if (tag === 'ZS') return '指数'
  if (tag.startsWith('ZQ')) return '债券'
  if (tag === 'FJ' || tag === 'JJ') return '基金'
  if (!tag || tag.startsWith('GP')) return 'A股'
  return 'A股'
}

/**
 * 解析腾讯 Smartbox 搜索建议响应
 * 示例：v_hint="sh~600519~\u8d35\u5dde\u8305\u53f0~gzmt~GP-A^sh~588170~..."
 */
export function parseTencentSearch(text: string): StockSearchCandidate[] {
  const match = text.match(/v_hint="([^"]*)"/)
  if (!match) return []
  const payload = match[1].trim()
  if (!payload || payload === 'N') return []

  const decoded = decodeUnicodeEscapes(payload)
  const items: StockSearchCandidate[] = []
  const seen = new Set<string>()

  for (const row of decoded.split('^')) {
    const parts = row.split('~')
    if (parts.length < 3) continue
    const rawMarket = (parts[0] ?? '').trim().toLowerCase()
    if (rawMarket !== 'sh' && rawMarket !== 'sz' && rawMarket !== 'bj') continue

    const numCode = (parts[1] ?? '').trim()
    if (!/^\d{6}$/.test(numCode)) continue

    const name = (parts[2] ?? '').trim()
    if (!name) continue

    const typeLabel = resolveTencentTypeLabel(parts[4] ?? '', name)
    if (!typeLabel) continue

    const market: StockMarket = rawMarket
    const code = `${market}${numCode}`
    if (seen.has(code)) continue
    seen.add(code)

    const pinyin = (parts[3] ?? '').trim().toLowerCase()
    items.push({
      code,
      name,
      market,
      typeLabel,
      ...(pinyin ? { pinyin } : {})
    })
  }

  return items
}

interface EastmoneySuggestRow {
  Code?: unknown
  Name?: unknown
  PinYin?: unknown
  Classify?: unknown
  MarketType?: unknown
  SecurityTypeName?: unknown
  MktNum?: unknown
}

/**
 * 解析东方财富搜索建议 JSON 响应
 */
export function parseEastmoneySearch(payload: unknown): StockSearchCandidate[] {
  if (!payload || typeof payload !== 'object') return []
  const root = payload as {
    QuotationCodeTable?: {
      Data?: unknown
    }
  }
  const rows = root.QuotationCodeTable?.Data
  if (!Array.isArray(rows)) return []

  const items: StockSearchCandidate[] = []
  const seen = new Set<string>()

  for (const rawRow of rows) {
    if (!rawRow || typeof rawRow !== 'object') continue
    const row = rawRow as EastmoneySuggestRow
    const numCode = typeof row.Code === 'string' ? row.Code.trim() : ''
    if (!/^\d{6}$/.test(numCode)) continue

    const name = typeof row.Name === 'string' ? row.Name.trim() : ''
    if (!name) continue

    const classify = typeof row.Classify === 'string' ? row.Classify.trim() : ''
    const marketType = typeof row.MarketType === 'string' ? row.MarketType.trim() : ''
    const secTypeName = typeof row.SecurityTypeName === 'string' ? row.SecurityTypeName.trim() : ''
    const mktNum = typeof row.MktNum === 'string' ? row.MktNum.trim() : ''

    // 排除场外基金、港股与中证指数（qt.gtimg.cn 不支持的非交易所标的）
    if (
      classify === 'OTCFUND' ||
      classify === 'HK' ||
      marketType === '6' ||
      marketType === '5' ||
      marketType === '-1' ||
      mktNum === '150' ||
      mktNum === '116' ||
      mktNum === '2'
    ) {
      continue
    }

    let market: StockMarket | null = null
    if (secTypeName === '京A' || classify === 'NEEQ' || marketType === '_TB') {
      market = 'bj'
    } else if (mktNum === '1' || marketType === '1' || secTypeName === '沪A' || secTypeName === '沪B') {
      market = 'sh'
    } else if (mktNum === '0' || marketType === '2' || secTypeName === '深A' || secTypeName === '深B') {
      market = 'sz'
    }
    if (!market) continue

    let typeLabel: string | null = null
    if (classify === 'Index' || secTypeName === '指数') {
      typeLabel = '指数'
    } else if (classify === 'Fund' || secTypeName === '基金') {
      if (/ETF/i.test(name)) typeLabel = 'ETF'
      else if (/LOF/i.test(name)) typeLabel = 'LOF'
      else typeLabel = '基金'
    } else if (classify === 'Bond' || secTypeName.includes('债')) {
      typeLabel = '债券'
    } else if (
      classify === 'AStock' ||
      classify === 'NEEQ' ||
      secTypeName === '沪A' ||
      secTypeName === '深A' ||
      secTypeName === '京A' ||
      secTypeName === '沪B' ||
      secTypeName === '深B'
    ) {
      typeLabel = 'A股'
    }
    if (!typeLabel) continue

    const code = `${market}${numCode}`
    if (seen.has(code)) continue
    seen.add(code)

    const pinyin = typeof row.PinYin === 'string' ? row.PinYin.trim().toLowerCase() : ''
    items.push({
      code,
      name,
      market,
      typeLabel,
      ...(pinyin ? { pinyin } : {})
    })
  }

  return items
}

async function fetchWithTimeout(
  fetcher: FetchLike,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal
): ReturnType<FetchLike> {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) {
      controller.abort()
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetcher(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
    if (signal) {
      signal.removeEventListener('abort', onParentAbort)
    }
  }
}

export async function searchStocks(
  rawQuery: string,
  limit = 10,
  fetcher: FetchLike = fetch as unknown as FetchLike,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS
): Promise<{
  query: string
  source: SearchSource
  items: StockSearchCandidate[]
  error?: string
}> {
  const trimmed = rawQuery.trim()
  const safeLimit = Math.max(1, Math.min(30, Number.isFinite(limit) ? Math.round(limit) : 10))
  if (!trimmed) {
    return { query: '', source: 'none', items: [] }
  }

  const prefixMatch = trimmed.match(/^(sh|sz|bj)(\d{1,6})$/i)
  const preferredMarket = prefixMatch ? (prefixMatch[1].toLowerCase() as StockMarket) : null
  const apiQuery = prefixMatch ? prefixMatch[2] : trimmed

  let lastError: string | undefined
  let anySucceeded = false

  // 主接口：腾讯 Smartbox 搜索建议
  try {
    const url = `https://smartbox.gtimg.cn/s3/?v=2&t=all&c=1&q=${encodeURIComponent(apiQuery)}`
    const res = await fetchWithTimeout(fetcher, url, timeoutMs, signal)
    if (!res.ok) {
      throw new Error(`Tencent search HTTP ${res.status}`)
    }
    anySucceeded = true
    const buf = await res.arrayBuffer()
    const text = utf8Decoder.decode(buf)
    let items = parseTencentSearch(text)
    if (preferredMarket) {
      items = items.filter((item) => item.market === preferredMarket)
    }
    if (items.length > 0) {
      return {
        query: trimmed,
        source: 'tencent',
        items: items.slice(0, safeLimit)
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      return { query: trimmed, source: 'none', items: [] }
    }
    lastError = err instanceof Error ? err.message : '腾讯搜索接口请求失败'
  }

  // 兜底接口：东方财富搜索建议（补充北交所标的及主接口故障降级）
  try {
    const count = Math.max(safeLimit * 2, 15)
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(apiQuery)}&type=14&count=${count}`
    const res = await fetchWithTimeout(fetcher, url, timeoutMs, signal)
    if (!res.ok) {
      throw new Error(`Eastmoney search HTTP ${res.status}`)
    }
    anySucceeded = true
    const json = await res.json()
    let items = parseEastmoneySearch(json)
    if (preferredMarket) {
      items = items.filter((item) => item.market === preferredMarket)
    }
    if (items.length > 0) {
      return {
        query: trimmed,
        source: 'eastmoney',
        items: items.slice(0, safeLimit)
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      return { query: trimmed, source: 'none', items: [] }
    }
    lastError = err instanceof Error ? err.message : '东方财富搜索接口请求失败'
  }

  if (anySucceeded) {
    return {
      query: trimmed,
      source: 'tencent',
      items: []
    }
  }

  return {
    query: trimmed,
    source: 'none',
    items: [],
    error: lastError ?? '搜索服务暂不可用'
  }
}
