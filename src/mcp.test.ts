import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  BRIDGE_FILENAME,
  SNAPSHOT_FILENAME,
  SNAPSHOT_SCHEMA_VERSION,
  cleanupBridgeFileIfOwned,
  type BridgeInfo,
  type SnapshotFileData
} from './bridge'
import type { FetchLike } from './market'
import * as main from './worker'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MCP_SERVER_PATH = resolve(__dirname, 'mcp-server.mjs')

function encodeUtf8Buffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

const SAMPLE_QUOTES_BY_CODE: Record<string, string> = {
  sh688183:
    'v_sh688183="1~生益电子~688183~82.80~89.03~91.00~16511313~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261224141000~-6.23~-7.00~91.00~82.28~0~16511313~142690~1.97~31.38~~91.00~82.28~9.80~712.30~712.30";',
  sz300454:
    'v_sz300454="51~深信服~300454~146.50~138.02~139.00~191515~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261224141000~8.48~6.14~148.00~138.00~0~191515~259883~5.12~88.50~~148.00~138.00~7.24~612.00~612.00";',
  sh603893:
    'v_sh603893="1~瑞芯微~603893~168.50~160.00~161.20~98200~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261224141000~8.50~5.31~170.00~160.50~0~98200~162400~2.35~65.20~~170.00~160.50~5.94~704.10~704.10";',
  sz003021:
    'v_sz003021="51~兆威机电~003021~112.40~109.00~109.80~52000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261224141000~3.40~3.12~114.00~108.50~0~52000~58100~3.10~90.00~~114.00~108.50~5.05~270.00~270.00";'
}

function createMockFetcher(): FetchLike {
  return async (url: string) => {
    if (url.includes('smartbox.gtimg.cn')) {
      const body = 'v_hint="sh~603893~瑞芯微~rxw~GP-A^sz~003021~兆威机电~zwjd~GP-A"'
      return {
        ok: true,
        status: 200,
        text: async () => body,
        arrayBuffer: async () => encodeUtf8Buffer(body)
      }
    }
    if (url.includes('qt.gtimg.cn/q=')) {
      const queryPart = url.split('q=')[1] ?? ''
      const requested = queryPart.split(',').filter(Boolean)
      const lines = requested
        .map((c) => SAMPLE_QUOTES_BY_CODE[c])
        .filter((line): line is string => Boolean(line))
      const body = lines.join('\n')
      return {
        ok: true,
        status: 200,
        text: async () => body,
        arrayBuffer: async () => encodeUtf8Buffer(body)
      }
    }
    return {
      ok: false,
      status: 404,
      text: async () => '',
      arrayBuffer: async () => encodeUtf8Buffer('')
    }
  }
}

function httpPostJson(
  port: number,
  path: string,
  body: string,
  headers: Record<string, string> = {},
  method = 'POST'
): Promise<{ statusCode: number; body: string; json: Record<string, unknown> | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> | null = null
          try {
            json = JSON.parse(text) as Record<string, unknown>
          } catch {
            json = null
          }
          resolvePromise({ statusCode: res.statusCode ?? 0, body: text, json })
        })
      }
    )
    req.on('error', rejectPromise)
    if (body) req.write(body)
    req.end()
  })
}

class StdioMcpTestClient {
  private proc: ChildProcessWithoutNullStreams
  private mode: 'ndjson' | 'content-length'
  private buffer = Buffer.alloc(0)
  private pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >()
  private stderrChunks: string[] = []
  private nextId = 1
  private exitPromise: Promise<number | null>

  constructor(bridgeDir: string, mode: 'ndjson' | 'content-length' = 'ndjson') {
    this.mode = mode
    this.proc = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        DOLLY_STOCK_BRIDGE_DIR: bridgeDir
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    this.proc.stderr.on('data', (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString('utf8'))
    })

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })

    this.exitPromise = new Promise((resolvePromise) => {
      this.proc.once('exit', (code) => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error(`MCP server exited unexpectedly (code=${code}): ${this.stderrChunks.join('')}`))
        }
        this.pending.clear()
        resolvePromise(code)
      })
    })
  }

  private drain(): void {
    while (this.buffer.length > 0) {
      if (this.mode === 'content-length') {
        const sep = this.buffer.indexOf('\r\n\r\n')
        if (sep === -1) return
        const header = this.buffer.subarray(0, sep).toString('ascii')
        const m = header.match(/Content-Length:\s*(\d+)/i)
        if (!m) {
          throw new Error(`Unexpected header from MCP server: ${header}`)
        }
        const len = Number.parseInt(m[1], 10)
        const start = sep + 4
        if (this.buffer.length < start + len) return
        const raw = this.buffer.subarray(start, start + len).toString('utf8')
        this.buffer = this.buffer.subarray(start + len)
        this.handleParsed(JSON.parse(raw) as Record<string, unknown>)
      } else {
        const nl = this.buffer.indexOf(0x0a)
        if (nl === -1) return
        const line = this.buffer.subarray(0, nl).toString('utf8').trim()
        this.buffer = this.buffer.subarray(nl + 1)
        if (!line) continue
        this.handleParsed(JSON.parse(line) as Record<string, unknown>)
      }
    }
  }

  private handleParsed(msg: Record<string, unknown>): void {
    const id = msg.id
    if (typeof id === 'number' && this.pending.has(id)) {
      const entry = this.pending.get(id)!
      this.pending.delete(id)
      entry.resolve(msg)
    }
  }

  private writePayload(payload: unknown): void {
    const json = JSON.stringify(payload)
    if (this.mode === 'content-length') {
      const len = Buffer.byteLength(json, 'utf8')
      this.proc.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`)
    } else {
      this.proc.stdin.write(`${json}\n`)
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          rejectPromise(new Error(`MCP request ${method} timed out; stderr=${this.stderrChunks.join('')}`))
        }
      }, 10000)
      timer.unref()

      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolvePromise(msg)
        },
        reject: (err) => {
          clearTimeout(timer)
          rejectPromise(err)
        }
      })

      this.writePayload({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {})
      })
    })
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.writePayload({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {})
    })
  }

  async close(): Promise<number | null> {
    this.proc.stdin.end()
    return this.exitPromise
  }
}

function parseToolJson(response: Record<string, unknown>): {
  isError: boolean
  data: Record<string, unknown>
} {
  const result = response.result as {
    content?: Array<{ type: string; text: string }>
    isError?: boolean
  }
  assert.ok(result && Array.isArray(result.content) && result.content.length > 0)
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(result.content[0].text) as Record<string, unknown>
  }
}

const tempDirsToClean: string[] = []

function makeTempBridgeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dolly-stock-bridge-test-'))
  tempDirsToClean.push(dir)
  return dir
}

afterEach(() => {
  main.__resetTestHooks()
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('本地快照自动同步与安全桥接服务', () => {
  test('初始化与状态变更自动原子写入 0600 权限 snapshot.json 且字段完整', async () => {
    const bridgeDir = makeTempBridgeDir()
    let resolveBridge!: (info: BridgeInfo) => void
    const bridgeReady = new Promise<BridgeInfo>((r) => {
      resolveBridge = r
    })

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    main.__setTestHooks({
      fetcher: createMockFetcher(),
      leekFundPath: '/non-existent-leekfund.json',
      now: () => new Date('2026-12-24T06:10:00.000Z'),
      disablePolling: true,
      bridgeDir,
      onBridgeReady: resolveBridge
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('stock.getSnapshot')
      const bridgeInfo = await bridgeReady

      const snapshotPath = join(bridgeDir, SNAPSHOT_FILENAME)
      const bridgePath = join(bridgeDir, BRIDGE_FILENAME)
      assert.equal(existsSync(snapshotPath), true)
      assert.equal(existsSync(bridgePath), true)

      if (process.platform !== 'win32') {
        assert.equal(statSync(snapshotPath).mode & 0o777, 0o600)
        assert.equal(statSync(bridgePath).mode & 0o777, 0o600)
      }

      const snap = JSON.parse(readFileSync(snapshotPath, 'utf8')) as SnapshotFileData
      assert.equal(snap.schemaVersion, SNAPSHOT_SCHEMA_VERSION)
      assert.equal(snap.exportedAt, '2026-12-24T06:10:00.000Z')
      assert.deepEqual(snap.statusBarCodes, ['sh688183'])
      assert.deepEqual(snap.watchlist, ['sh688183', 'sz300454'])
      assert.equal(snap.quotes.length, 2)
      assert.ok(Array.isArray(snap.themes) && snap.themes.length > 0)
      assert.ok(Array.isArray(snap.themeStats) && snap.themeStats.length > 0)
      assert.ok(snap.stockThemes && typeof snap.stockThemes === 'object')
      assert.ok(snap.settings && snap.settings.colorMode === 'stealth')
      assert.equal(typeof snap.isTradingHours, 'boolean')
      assert.equal(typeof snap.lastUpdatedAt, 'number')
      assert.equal(snap.source, 'tencent')
      assert.equal(snap.lastError, null)

      assert.equal(bridgeInfo.pid, process.pid)
      assert.equal(bridgeInfo.token.length, 64)
      assert.ok(bridgeInfo.port > 0)

      // 变更操作应立即同步更新 snapshot.json
      await worker.request('stock.add', { code: '603893' })
      await worker.request('stock.toggleStatusBar', { code: 'sh603893' })
      const updatedSnap = JSON.parse(readFileSync(snapshotPath, 'utf8')) as SnapshotFileData
      assert.equal(updatedSnap.watchlist.includes('sh603893'), true)
      assert.deepEqual(updatedSnap.statusBarCodes, ['sh688183', 'sh603893'])
    } finally {
      await worker.deactivate()
    }

    // deactivate 后应自动清理自身 bridge.json
    assert.equal(existsSync(join(bridgeDir, BRIDGE_FILENAME)), false)
    // snapshot.json 保留供离线只读回退
    assert.equal(existsSync(join(bridgeDir, SNAPSHOT_FILENAME)), true)
  })

  test('本地桥接严格校验 Bearer token（无/错 token 一律 401），正确 token 可读写并保持状态一致', async () => {
    const bridgeDir = makeTempBridgeDir()
    let resolveBridge!: (info: BridgeInfo) => void
    const bridgeReady = new Promise<BridgeInfo>((r) => {
      resolveBridge = r
    })

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    main.__setTestHooks({
      fetcher: createMockFetcher(),
      leekFundPath: '/non-existent-leekfund.json',
      now: () => new Date('2026-12-24T06:10:00.000Z'),
      disablePolling: true,
      bridgeDir,
      onBridgeReady: resolveBridge
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('stock.getSnapshot')
      const info = await bridgeReady

      // 1. 缺失 token -> 401
      const noAuth = await httpPostJson(info.port, '/rpc', JSON.stringify({ action: 'stock.getSnapshot' }))
      assert.equal(noAuth.statusCode, 401)
      assert.equal(noAuth.json?.ok, false)

      // 2. 错误 token -> 401
      const badAuth = await httpPostJson(
        info.port,
        '/rpc',
        JSON.stringify({ action: 'stock.getSnapshot' }),
        { Authorization: `Bearer ${'0'.repeat(64)}` }
      )
      assert.equal(badAuth.statusCode, 401)
      assert.equal(badAuth.json?.ok, false)

      // 3. 正确 token 读取快照
      const authHeaders = { Authorization: `Bearer ${info.token}` }
      const snapRes = await httpPostJson(
        info.port,
        '/rpc',
        JSON.stringify({ action: 'stock.getSnapshot' }),
        authHeaders
      )
      assert.equal(snapRes.statusCode, 200)
      assert.equal(snapRes.json?.ok, true)

      // 4. 正确 token 写入（新增自选 + 状态栏切换 + 重排）并验证存储、面板推送和快照一致
      const addRes = await httpPostJson(
        info.port,
        '/rpc',
        JSON.stringify({ action: 'stock.add', input: { code: '603893' } }),
        authHeaders
      )
      assert.equal(addRes.statusCode, 200)
      assert.equal((addRes.json?.result as { ok?: boolean })?.ok, true)
      assert.equal((addRes.json?.result as { code?: string })?.code, 'sh603893')

      const switchRes = await httpPostJson(
        info.port,
        '/rpc',
        JSON.stringify({ action: 'statusBar.switchSlot', input: { slotIndex: 0, code: 'sh603893' } }),
        authHeaders
      )
      assert.equal(switchRes.statusCode, 200)
      assert.deepEqual(
        (switchRes.json?.result as { statusBarCodes?: string[] })?.statusBarCodes,
        ['sh603893']
      )

      // 验证存储持久化 & 面板 state.changed 推送 & snapshot.json 一致
      const persisted = host.data().storage
      assert.equal((persisted.watchlist as string[]).includes('sh603893'), true)
      assert.deepEqual(persisted.statusBarCodes, ['sh603893'])
      assert.ok(worker.posts.some((p) => p.event === 'state.changed'))

      const diskSnap = JSON.parse(readFileSync(join(bridgeDir, SNAPSHOT_FILENAME), 'utf8')) as SnapshotFileData
      assert.deepEqual(diskSnap.statusBarCodes, ['sh603893'])

      // 5. 模拟竞态：若 bridge.json 已被新实例覆写，旧实例 deactivate 不应误删新实例文件
      const newerBridge: BridgeInfo = {
        port: 54321,
        token: 'a'.repeat(64),
        pid: process.pid + 9999,
        startedAt: '2026-12-24T06:20:00.000Z'
      }
      writeFileSync(join(bridgeDir, BRIDGE_FILENAME), JSON.stringify(newerBridge), 'utf8')
      assert.equal(cleanupBridgeFileIfOwned(bridgeDir, info.pid, info.token), false)
    } finally {
      await worker.deactivate()
    }

    // 新实例的 bridge.json 完好保留
    assert.equal(existsSync(join(bridgeDir, BRIDGE_FILENAME)), true)
    const remaining = JSON.parse(readFileSync(join(bridgeDir, BRIDGE_FILENAME), 'utf8')) as BridgeInfo
    assert.equal(remaining.token, 'a'.repeat(64))
  })
})

describe('内置 stdio MCP Server 真实子进程端到端测试', () => {
  test('NDJSON 传输：initialize → tools/list → 读写工具全链路 → 桥接关闭后自动回退 snapshot.json', async () => {
    const bridgeDir = makeTempBridgeDir()
    let resolveBridge!: (info: BridgeInfo) => void
    const bridgeReady = new Promise<BridgeInfo>((r) => {
      resolveBridge = r
    })

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own'],
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    main.__setTestHooks({
      fetcher: createMockFetcher(),
      leekFundPath: '/non-existent-leekfund.json',
      now: () => new Date('2026-12-24T06:10:00.000Z'),
      disablePolling: true,
      bridgeDir,
      onBridgeReady: resolveBridge
    })

    const worker = await mountWorker(main, { host })
    let workerActive = true
    const client = new StdioMcpTestClient(bridgeDir, 'ndjson')

    try {
      await worker.request('stock.getSnapshot')
      await bridgeReady

      // 1. initialize + notifications/initialized + ping
      const initRes = await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      })
      const initResult = initRes.result as {
        protocolVersion: string
        capabilities: { tools?: Record<string, unknown> }
        serverInfo: { name: string; version: string }
      }
      assert.equal(initResult.protocolVersion, '2025-03-26')
      assert.equal(initResult.serverInfo.name, 'dolly-stock')
      assert.ok(initResult.capabilities.tools)

      client.notify('notifications/initialized')
      const pingRes = await client.request('ping')
      assert.deepEqual(pingRes.result, {})

      // 2. tools/list 检查全部 10 个读写工具
      const listRes = await client.request('tools/list')
      const tools = (listRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools
      const names = tools.map((t) => t.name)
      for (const expected of [
        'get_snapshot',
        'refresh_quotes',
        'search_stock',
        'add_stock',
        'remove_stock',
        'assign_theme',
        'save_theme',
        'delete_theme',
        'toggle_status_bar',
        'reorder_status_bar'
      ]) {
        assert.equal(names.includes(expected), true, `应暴露工具 ${expected}`)
      }

      // 3. get_snapshot（实时桥接态 + 精简模式）
      const snapFull = parseToolJson(await client.request('tools/call', { name: 'get_snapshot', arguments: {} }))
      assert.equal(snapFull.isError, false)
      assert.equal(snapFull.data.source, 'live_bridge')
      assert.deepEqual(snapFull.data.statusBarCodes, ['sh688183'])
      assert.equal((snapFull.data.quotes as unknown[]).length, 2)

      const snapCompact = parseToolJson(
        await client.request('tools/call', {
          name: 'get_snapshot',
          arguments: { onlyStatusBar: true, includeQuotes: false }
        })
      )
      assert.equal(snapCompact.isError, false)
      assert.deepEqual(snapCompact.data.watchlist, ['sh688183'])
      assert.equal('quotes' in snapCompact.data, false)

      // 4. search_stock + add_stock
      const searchRes = parseToolJson(
        await client.request('tools/call', { name: 'search_stock', arguments: { query: '瑞芯微' } })
      )
      assert.equal(searchRes.isError, false)
      assert.equal((searchRes.data.items as Array<{ code: string }>)[0].code, 'sh603893')

      const addRes = parseToolJson(
        await client.request('tools/call', { name: 'add_stock', arguments: { code: '603893' } })
      )
      assert.equal(addRes.isError, false)
      assert.equal(addRes.data.ok, true)
      assert.equal(addRes.data.code, 'sh603893')

      // 5. save_theme + assign_theme（中文名 + replace/add/remove）+ delete_theme
      const saveThemeRes = parseToolJson(
        await client.request('tools/call', { name: 'save_theme', arguments: { name: '端侧AI' } })
      )
      assert.equal(saveThemeRes.isError, false)
      const customThemeId = saveThemeRes.data.id as string
      assert.ok(customThemeId)

      const renameThemeRes = parseToolJson(
        await client.request('tools/call', {
          name: 'save_theme',
          arguments: { id: customThemeId, name: '端侧AI芯片' }
        })
      )
      assert.equal(renameThemeRes.isError, false)
      assert.equal(renameThemeRes.data.id, customThemeId)

      const assignReplace = parseToolJson(
        await client.request('tools/call', {
          name: 'assign_theme',
          arguments: { code: '603893', themeNames: ['半导体', '端侧AI芯片'], mode: 'replace' }
        })
      )
      assert.equal(assignReplace.isError, false)
      assert.deepEqual(assignReplace.data.themeIds, ['semiconductor', customThemeId])

      const assignUnknown = parseToolJson(
        await client.request('tools/call', {
          name: 'assign_theme',
          arguments: { code: 'sh603893', themeNames: ['不存在的题材'], mode: 'add' }
        })
      )
      assert.equal(assignUnknown.isError, true)
      assert.equal(assignUnknown.data.ok, false)

      const assignAdd = parseToolJson(
        await client.request('tools/call', {
          name: 'assign_theme',
          arguments: { code: 'sh603893', themeIds: ['ai-compute'], mode: 'add' }
        })
      )
      assert.equal(assignAdd.isError, false)
      assert.deepEqual(assignAdd.data.themeIds, ['semiconductor', customThemeId, 'ai-compute'])

      const assignRemove = parseToolJson(
        await client.request('tools/call', {
          name: 'assign_theme',
          arguments: { code: 'sh603893', themeNames: ['半导体'], mode: 'remove' }
        })
      )
      assert.equal(assignRemove.isError, false)
      assert.deepEqual(assignRemove.data.themeIds, [customThemeId, 'ai-compute'])

      // 6. toggle_status_bar + reorder_status_bar + refresh_quotes
      const toggleRes = parseToolJson(
        await client.request('tools/call', { name: 'toggle_status_bar', arguments: { code: '603893' } })
      )
      assert.equal(toggleRes.isError, false)
      assert.equal(toggleRes.data.pinned, true)
      assert.deepEqual(toggleRes.data.statusBarCodes, ['sh688183', 'sh603893'])

      const reorderRes = parseToolJson(
        await client.request('tools/call', {
          name: 'reorder_status_bar',
          arguments: { codes: ['sh603893', 'sh688183'] }
        })
      )
      assert.equal(reorderRes.isError, false)
      assert.deepEqual(reorderRes.data.statusBarCodes, ['sh603893', 'sh688183'])

      const refreshRes = parseToolJson(
        await client.request('tools/call', { name: 'refresh_quotes', arguments: {} })
      )
      assert.equal(refreshRes.isError, false)
      assert.equal(refreshRes.data.source, 'live_bridge')
      assert.equal((refreshRes.data.statusBarQuotes as unknown[]).length, 2)

      // 7. delete_theme + remove_stock（验证删除后状态同步，再重新加回供离线回退校验）
      const deleteThemeRes = parseToolJson(
        await client.request('tools/call', { name: 'delete_theme', arguments: { id: customThemeId } })
      )
      assert.equal(deleteThemeRes.isError, false)
      assert.equal(
        (deleteThemeRes.data.themes as Array<{ id: string }>).some((t) => t.id === customThemeId),
        false
      )

      const removeStockRes = parseToolJson(
        await client.request('tools/call', { name: 'remove_stock', arguments: { code: 'sz300454' } })
      )
      assert.equal(removeStockRes.isError, false)
      assert.equal(removeStockRes.data.ok, true)
      assert.equal(removeStockRes.data.watchlistCount, 2)

      // 8. 停掉 Worker / 桥接后，get_snapshot 自动回退读取 snapshot.json，写操作优雅报错
      await worker.deactivate()
      workerActive = false
      assert.equal(existsSync(join(bridgeDir, BRIDGE_FILENAME)), false)

      const fallbackSnap = parseToolJson(
        await client.request('tools/call', { name: 'get_snapshot', arguments: {} })
      )
      assert.equal(fallbackSnap.isError, false)
      assert.equal(fallbackSnap.data.source, 'snapshot_file_fallback')
      assert.deepEqual(fallbackSnap.data.statusBarCodes, ['sh603893', 'sh688183'])
      assert.equal((fallbackSnap.data.watchlist as string[]).includes('sh603893'), true)

      const offlineWrite = parseToolJson(
        await client.request('tools/call', { name: 'add_stock', arguments: { code: '003021' } })
      )
      assert.equal(offlineWrite.isError, true)
      assert.equal(offlineWrite.data.ok, false)
    } finally {
      const exitCode = await client.close()
      assert.equal(exitCode, 0)
      if (workerActive) {
        await worker.deactivate()
      }
    }
  })

  test('Content-Length 传输兼容：真实子进程握手、ping 与离线快照回退', async () => {
    const bridgeDir = makeTempBridgeDir()
    const seedSnapshot: SnapshotFileData = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      exportedAt: '2026-12-24T06:00:00.000Z',
      statusBarCodes: ['sh688183'],
      watchlist: ['sh688183'],
      themes: [{ id: 'ai-compute', name: 'AI算力/光模块', builtin: true }],
      themeStats: [],
      stockThemes: { sh688183: ['ai-compute'] },
      quotes: [],
      settings: {
        showStatusBar: true,
        showAlerts: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      },
      isTradingHours: false,
      lastUpdatedAt: 1798092000000,
      source: 'tencent',
      lastError: null
    }
    writeFileSync(join(bridgeDir, SNAPSHOT_FILENAME), JSON.stringify(seedSnapshot), 'utf8')

    const client = new StdioMcpTestClient(bridgeDir, 'content-length')
    try {
      const initRes = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'lsp-style-client', version: '1.0.0' }
      })
      assert.equal((initRes.result as { protocolVersion: string }).protocolVersion, '2024-11-05')

      client.notify('notifications/initialized')
      const pingRes = await client.request('ping')
      assert.deepEqual(pingRes.result, {})

      const snapRes = parseToolJson(
        await client.request('tools/call', { name: 'get_snapshot', arguments: { onlyStatusBar: true } })
      )
      assert.equal(snapRes.isError, false)
      assert.equal(snapRes.data.source, 'snapshot_file_fallback')
      assert.deepEqual(snapRes.data.statusBarCodes, ['sh688183'])
    } finally {
      const exitCode = await client.close()
      assert.equal(exitCode, 0)
    }
  })
})
