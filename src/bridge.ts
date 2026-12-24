import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BoardSnapshot, PluginSettings, QuoteSource, StockQuote, ThemeGroup, ThemeGroupStats } from './types'

export const SNAPSHOT_SCHEMA_VERSION = 1
export const BRIDGE_FILENAME = 'bridge.json'
export const SNAPSHOT_FILENAME = 'snapshot.json'

const MAX_BODY_BYTES = 256 * 1024

export const BRIDGE_ACTIONS = [
  'stock.getSnapshot',
  'stock.refresh',
  'stock.search',
  'stock.add',
  'stock.remove',
  'stock.toggleStatusBar',
  'statusBar.reorder',
  'statusBar.switchSlot',
  'theme.save',
  'theme.delete',
  'theme.assign'
] as const

export type BridgeActionName = (typeof BRIDGE_ACTIONS)[number]

const BRIDGE_ACTION_SET = new Set<string>(BRIDGE_ACTIONS)

export interface BridgeInfo {
  port: number
  token: string
  pid: number
  startedAt: string
}

export interface SnapshotFileData {
  schemaVersion: number
  exportedAt: string
  statusBarCodes: string[]
  watchlist: string[]
  themes: ThemeGroup[]
  themeStats: ThemeGroupStats[]
  stockThemes: Record<string, string[]>
  quotes: StockQuote[]
  settings: PluginSettings
  isTradingHours: boolean
  lastUpdatedAt: number | null
  source: QuoteSource
  lastError: string | null
}

export type BridgeActionDispatcher = (
  action: BridgeActionName,
  input: unknown,
  signal: AbortSignal
) => Promise<unknown>

export interface LocalBridgeOptions {
  bridgeDir: string
  dispatch: BridgeActionDispatcher
  now?: () => Date
  log?: (message: string) => void
  onReady?: (info: BridgeInfo) => void
}

export interface LocalBridgeController {
  readonly ready: Promise<BridgeInfo | null>
  getInfo(): BridgeInfo | null
  closeSync(): void
  close(): Promise<void>
}

export function resolveDefaultBridgeDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  const override = env.DOLLY_STOCK_BRIDGE_DIR?.trim()
  if (override) {
    return override
  }
  return join(home, '.orca', 'dolly-stock')
}

function bestEffortChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode)
  } catch {
    // Windows 或受限文件系统可能不支持 POSIX chmod，忽略即可
  }
}

export function atomicWriteJsonFile(filePath: string, data: unknown, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  bestEffortChmod(dir, 0o700)

  const suffix = `${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const tmpPath = `${filePath}.${suffix}`
  const serialized = `${JSON.stringify(data, null, 2)}\n`

  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode })
    bestEffortChmod(tmpPath, mode)
    renameSync(tmpPath, filePath)
    bestEffortChmod(filePath, mode)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath)
      }
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function buildSnapshotFileData(snapshot: BoardSnapshot, now: Date = new Date()): SnapshotFileData {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    statusBarCodes: [...snapshot.statusBarCodes],
    watchlist: [...snapshot.watchlist],
    themes: snapshot.themes.map((t) => ({ ...t })),
    themeStats: snapshot.themeStats.map((s) => ({
      ...s,
      leader: s.leader ? { ...s.leader } : null,
      codes: [...s.codes]
    })),
    stockThemes: Object.fromEntries(
      Object.entries(snapshot.stockThemes).map(([code, ids]) => [code, [...ids]])
    ),
    quotes: snapshot.quotes.map((q) => ({ ...q })),
    settings: { ...snapshot.settings },
    isTradingHours: snapshot.isTradingHours,
    lastUpdatedAt: snapshot.lastUpdatedAt,
    source: snapshot.source,
    lastError: snapshot.lastError
  }
}

export function writeSnapshotFile(
  bridgeDir: string,
  snapshot: BoardSnapshot,
  now: Date = new Date(),
  log?: (message: string) => void
): boolean {
  try {
    const filePath = join(bridgeDir, SNAPSHOT_FILENAME)
    const payload = buildSnapshotFileData(snapshot, now)
    atomicWriteJsonFile(filePath, payload, 0o600)
    return true
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log?.(`写入本地快照失败: ${message}`)
    return false
  }
}

export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string
): boolean {
  if (typeof authHeader !== 'string' || !expectedToken) {
    return false
  }
  const prefix = 'Bearer '
  if (!authHeader.startsWith(prefix)) {
    return false
  }
  const provided = authHeader.slice(prefix.length)
  if (!provided) {
    return false
  }
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) {
    return false
  }
  return timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        done = true
        reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }))
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export function cleanupBridgeFileIfOwned(bridgeDir: string, pid: number, token: string): boolean {
  const filePath = join(bridgeDir, BRIDGE_FILENAME)
  try {
    if (!existsSync(filePath)) return false
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<BridgeInfo> | null
    if (parsed && parsed.pid === pid && parsed.token === token) {
      unlinkSync(filePath)
      return true
    }
    return false
  } catch {
    return false
  }
}

export function startLocalBridgeServer(options: LocalBridgeOptions): LocalBridgeController {
  const { bridgeDir, dispatch, log, onReady } = options
  const getNow = options.now ?? (() => new Date())
  const token = randomBytes(32).toString('hex')
  const pid = process.pid

  let closed = false
  let bridgeInfo: BridgeInfo | null = null
  let closePromise: Promise<void> | null = null
  let exitListenerAttached = false

  const cleanupOwnFile = (): void => {
    cleanupBridgeFileIfOwned(bridgeDir, pid, token)
  }

  const server: Server = createServer(async (req, res) => {
    // 严格鉴权：无论路径与方法如何，缺失或错误 token 一律返回 401
    if (!verifyBearerToken(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      return
    }

    const reqUrl = (req.url ?? '/').split('?')[0]
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      return
    }
    if (reqUrl !== '/rpc') {
      sendJson(res, 404, { ok: false, error: 'Not Found' })
      return
    }

    let rawBody: string
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES)
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { ok: false, error: 'Request body too large' })
      } else {
        sendJson(res, 400, { ok: false, error: 'Failed to read request body' })
      }
      return
    }

    let parsed: { action?: unknown; input?: unknown }
    try {
      const json = JSON.parse(rawBody || '{}')
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        sendJson(res, 400, { ok: false, error: 'JSON body must be an object' })
        return
      }
      parsed = json as { action?: unknown; input?: unknown }
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' })
      return
    }

    if (typeof parsed.action !== 'string' || !BRIDGE_ACTION_SET.has(parsed.action)) {
      sendJson(res, 404, { ok: false, error: `Unknown action: ${String(parsed.action ?? '')}` })
      return
    }

    const ac = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) {
        ac.abort()
      }
    }
    req.on('close', onClose)

    try {
      const result = await dispatch(parsed.action as BridgeActionName, parsed.input, ac.signal)
      sendJson(res, 200, { ok: true, result })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log?.(`本地桥接动作 ${parsed.action} 执行失败: ${message}`)
      sendJson(res, 500, { ok: false, error: message })
    } finally {
      req.off('close', onClose)
    }
  })

  const ready = new Promise<BridgeInfo | null>((resolve) => {
    const onError = (err: Error): void => {
      log?.(`本地桥接服务启动失败: ${err.message}`)
      resolve(null)
    }

    server.once('error', onError)

    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      server.unref()

      if (closed) {
        try {
          server.closeAllConnections?.()
          server.close()
        } catch {
          // ignore
        }
        resolve(null)
        return
      }

      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        log?.('本地桥接服务未获得有效端口')
        try {
          server.close()
        } catch {
          // ignore
        }
        resolve(null)
        return
      }

      const info: BridgeInfo = {
        port: addr.port,
        token,
        pid,
        startedAt: getNow().toISOString()
      }

      try {
        atomicWriteJsonFile(join(bridgeDir, BRIDGE_FILENAME), info, 0o600)
        bridgeInfo = info
        process.once('exit', cleanupOwnFile)
        exitListenerAttached = true
        onReady?.(info)
        resolve(info)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        log?.(`写入 bridge.json 失败: ${message}`)
        try {
          server.closeAllConnections?.()
          server.close()
        } catch {
          // ignore
        }
        resolve(null)
      }
    })
  })

  function detachExitListener(): void {
    if (exitListenerAttached) {
      process.off('exit', cleanupOwnFile)
      exitListenerAttached = false
    }
  }

  function closeSync(): void {
    if (closed) return
    closed = true
    detachExitListener()
    cleanupOwnFile()
    bridgeInfo = null
    try {
      server.closeAllConnections?.()
    } catch {
      // ignore
    }
    try {
      server.close()
    } catch {
      // ignore
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise
    closed = true
    detachExitListener()
    cleanupOwnFile()
    bridgeInfo = null

    closePromise = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      try {
        server.closeAllConnections?.()
      } catch {
        // ignore
      }
      server.close(() => {
        resolve()
      })
    })

    return closePromise
  }

  return {
    ready,
    getInfo: () => (bridgeInfo ? { ...bridgeInfo } : null),
    closeSync,
    close
  }
}
