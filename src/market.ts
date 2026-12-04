import type { IntradayPoint, IntradaySeries, QuoteSource, StockQuote } from './types'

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
const gbkDecoder = new TextDecoder('gbk')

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
