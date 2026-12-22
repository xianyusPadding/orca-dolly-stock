import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { AlertEngine } from './alerts'
import {
  getDefaultLeekFundSettingsPath,
  loadLeekFundConfig,
  normalizeStockCode,
  parseLeekFundSettingsText
} from './leekfund'
import {
  fetchIntraday,
  fetchQuotes,
  isTradingTime,
  parseEastmoneyIntraday,
  parseEastmoneySearch,
  parseSinaQuotes,
  parseTencentIntraday,
  parseTencentQuotes,
  parseTencentSearch,
  searchStocks,
  type FetchLike
} from './market'
import { BUILTIN_THEMES, buildSeedThemeAssignments, computeThemeStats } from './themes'
import type { PluginSettings, StockQuote } from './types'
import * as main from './worker'

function encodeUtf8Buffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

const SAMPLE_TENCENT = [
  'v_sh688183="1~生益电子~688183~82.80~89.03~91.00~16511313~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204161458~-6.23~-7.00~91.00~82.28~82.80/16511313/1426899808~16511313~142690~1.97~31.38~~91.00~82.28~9.80~712.30~712.30";',
  'v_sh588170="1~科创半导体ETF华夏~588170~0.792~0.807~0.821~177394590~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204161448~-0.015~-1.86~0.831~0.789~0~177394590~1432470~23.70~~~0.831~0.789~5.20~592.70~592.70";',
  'v_sz399006="51~创业板指~399006~2354.09~2464.51~2483.87~210440288~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204161430~-110.42~-4.48~2502.82~2354.09~0~210440288~51806664~3.87~41.98~~2502.82~2354.09~6.03~141032.35~141032.35";',
  'v_sz300454="51~深信服~300454~146.50~138.02~139.00~191515~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204141000~8.48~6.14~148.00~138.00~0~191515~259883~5.12~88.50~~148.00~138.00~7.24~612.00~612.00";'
].join('\n')

const SAMPLE_SINA =
  'var hq_str_sz300454="深信服,139.000,138.020,146.500,148.000,138.000,146.490,146.500,19151500,2598830000.000,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2026-12-04,14:10:00,00";'

const SAMPLE_TENCENT_INTRADAY = {
  code: 0,
  data: {
    sz300454: {
      data: {
        date: '20261204',
        data: [
          '0930 141.29 3847 54354263.00',
          '0931 138.47 16755 234728675.88',
          '0932 140.00 20000 280150000.00'
        ]
      },
      qt: {
        sz300454: ['51', '深信服', '300454', '140.00', '138.02']
      }
    }
  }
}

const SAMPLE_EASTMONEY_INTRADAY = {
  data: {
    name: '深信服',
    preClose: 138.02,
    trends: [
      '2026-12-04 09:30,141.00,141.29,141.50,140.80,3847,54354263.00,141.290',
      '2026-12-04 09:31,141.29,138.47,141.29,138.40,12908,180374412.88,140.095'
    ]
  }
}

const BASE_SETTINGS: PluginSettings = {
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

afterEach(() => {
  main.__resetTestHooks()
})

describe('LeekFund 安全导入', () => {
  test('支持 JSONC 注释与尾逗号，严格按白名单提取并绝对跳过 aiConfig/secret', () => {
    const jsonc = `{
      // 注释内容
      "leek-fund.stocks": ["sh688183", "300454", "SH688183", "invalid"],
      "leek-fund.statusBarStock": ["sz003021", "sz300604", "sh588170", "sz300454", "sz399006", "sh000001"],
      "leek-fund.interval": 3000,
      "leek-fund.stockSort": -1,
      "leek-fund.riseColor": "#464646",
      "leek-fund.fallColor": "#464646",
      /* 绝不允许读取的敏感配置 */
      "leek-fund.aiConfig": {
        "apiKey": "sk-TOP-SECRET-KEY-DO-NOT-READ",
        "token": "secret-token-xyz"
      },
      "other.secret": "must-ignore",
    }`

    const cfg = parseLeekFundSettingsText(jsonc)
    assert.equal(cfg.sourceFound, true)
    assert.deepEqual(cfg.stocks, ['sh688183', 'sz300454'])
    assert.equal(cfg.statusBarStock.length, 5)
    assert.equal(cfg.interval, 3000)
    assert.equal(cfg.riseColor, '#464646')
    const serialized = JSON.stringify(cfg)
    assert.equal(serialized.includes('TOP-SECRET'), false)
    assert.equal(serialized.includes('aiConfig'), false)
    assert.equal(serialized.includes('secret-token'), false)
  })

  test('缺失文件时优雅降级不崩溃', () => {
    const cfg = loadLeekFundConfig('/non-existent-path/settings.json')
    assert.equal(cfg.sourceFound, false)
    assert.deepEqual(cfg.stocks, [])
    assert.ok(cfg.error)
  })

  test('normalizeStockCode 正确补全市场前缀', () => {
    assert.equal(normalizeStockCode('688183'), 'sh688183')
    assert.equal(normalizeStockCode('588170'), 'sh588170')
    assert.equal(normalizeStockCode('300454'), 'sz300454')
    assert.equal(normalizeStockCode('003021'), 'sz003021')
    assert.equal(normalizeStockCode('830799'), 'bj830799')
    assert.equal(normalizeStockCode('920185'), 'bj920185')
    assert.equal(normalizeStockCode('900901'), 'sh900901')
    assert.equal(normalizeStockCode('abc'), null)
  })

  test('getDefaultLeekFundSettingsPath 支持 darwin / win32 / linux 跨平台路径', () => {
    assert.equal(
      getDefaultLeekFundSettingsPath('darwin', {}, '/Users/demo'),
      '/Users/demo/Library/Application Support/Code/User/settings.json'
    )
    assert.equal(
      getDefaultLeekFundSettingsPath('win32', { APPDATA: 'C:/Users/demo/AppData/Roaming' }, 'C:/Users/demo'),
      'C:/Users/demo/AppData/Roaming/Code/User/settings.json'
    )
    assert.equal(
      getDefaultLeekFundSettingsPath('linux', {}, '/home/demo'),
      '/home/demo/.config/Code/User/settings.json'
    )
  })
})

describe('行情与分时解析', () => {
  test('解析腾讯 A股、科创板、ETF 与指数行情', () => {
    const quotes = parseTencentQuotes(SAMPLE_TENCENT)
    assert.equal(quotes.length, 4)

    const kcb = quotes.find((q) => q.code === 'sh688183')!
    assert.equal(kcb.name, '生益电子')
    assert.equal(kcb.price, 82.8)
    assert.equal(kcb.changePct, -7)
    // 科创板股数自动换算为手
    assert.equal(kcb.volume, 165113)
    assert.equal(kcb.amount, 142690)

    const etf = quotes.find((q) => q.code === 'sh588170')!
    assert.equal(etf.price, 0.792)
    assert.equal(etf.pe, null)

    const idx = quotes.find((q) => q.code === 'sz399006')!
    assert.equal(idx.name, '创业板指')
    assert.equal(idx.changePct, -4.48)
  })

  test('解析新浪行情并在腾讯失败时自动降级', async () => {
    const sinaOnly = parseSinaQuotes(SAMPLE_SINA)
    assert.equal(sinaOnly.length, 1)
    assert.equal(sinaOnly[0].name, '深信服')
    assert.equal(sinaOnly[0].price, 146.5)

    const mockFetch: FetchLike = async (url) => {
      if (url.includes('gtimg.cn')) {
        throw new Error('Tencent down')
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_SINA),
        json: async () => ({})
      }
    }

    const res = await fetchQuotes(['sz300454'], mockFetch)
    assert.equal(res.source, 'sina')
    assert.equal(res.quotes.length, 1)
    assert.equal(res.quotes[0].code, 'sz300454')
  })

  test('解析腾讯与东财分时图，腾讯失败自动切东财', async () => {
    const tSeries = parseTencentIntraday('sz300454', SAMPLE_TENCENT_INTRADAY)
    assert.ok(tSeries)
    assert.equal(tSeries.points.length, 3)
    assert.equal(tSeries.points[0].time, '09:30')
    assert.equal(tSeries.points[0].volume, 3847)
    assert.equal(tSeries.points[1].volume, 16755 - 3847)

    const eSeries = parseEastmoneyIntraday('sz300454', SAMPLE_EASTMONEY_INTRADAY)
    assert.ok(eSeries)
    assert.equal(eSeries.source, 'eastmoney')
    assert.equal(eSeries.points.length, 2)

    const fallbackFetch: FetchLike = async (url) => {
      if (url.includes('gtimg.cn')) {
        return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) }
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
        json: async () => SAMPLE_EASTMONEY_INTRADAY
      }
    }

    const res = await fetchIntraday('sz300454', fallbackFetch)
    assert.equal(res.source, 'eastmoney')
    assert.equal(res.points.length, 2)
  })

  test('交易时段判断（Asia/Shanghai）', () => {
    // 2026-12-04 周五 10:00 CST = 02:00 UTC -> 交易中
    assert.equal(isTradingTime(new Date('2026-12-04T02:00:00Z')), true)
    // 2026-12-04 周五 12:00 CST = 04:00 UTC -> 午间休市
    assert.equal(isTradingTime(new Date('2026-12-04T04:00:00Z')), false)
    // 2026-12-04 周五 14:30 CST = 06:30 UTC -> 交易中
    assert.equal(isTradingTime(new Date('2026-12-04T06:30:00Z')), true)
    // 2026-12-05 周六 10:00 CST = 02:00 UTC -> 周末休市
    assert.equal(isTradingTime(new Date('2026-12-05T02:00:00Z')), false)
  })

  test('解析腾讯与东财股票搜索建议，过滤不支持市场并支持降级兜底', async () => {
    const tencentSample =
      'v_hint="sh~600519~\\u8d35\\u5dde\\u8305\\u53f0~gzmt~GP-A^hk~03750~\\u5b81\\u5fb7\\u65f6\\u4ee3~ndsd~GP^sz~300750~\\u5b81\\u5fb7\\u65f6\\u4ee3~ndsd~GP-A^sh~588170~\\u79d1\\u521b\\u534a\\u5bfc\\u4f53ETF\\u534e\\u590f~kcbdtetfhx~ETF^sh~000001~\\u4e0a\\u8bc1\\u6307\\u6570~szzs~ZS^sz~161725~\\u767d\\u9152\\u57fa\\u91d1LOF~bjjjlof~LOF^jj~000688~\\u666f\\u987a\\u957f\\u57ce~jscc~KJ^sh~600519~\\u8d35\\u5dde\\u8305\\u53f0~gzmt~GP-A"'
    const tItems = parseTencentSearch(tencentSample)
    assert.deepEqual(
      tItems.map((x) => ({ code: x.code, name: x.name, market: x.market, typeLabel: x.typeLabel })),
      [
        { code: 'sh600519', name: '贵州茅台', market: 'sh', typeLabel: 'A股' },
        { code: 'sz300750', name: '宁德时代', market: 'sz', typeLabel: 'A股' },
        { code: 'sh588170', name: '科创半导体ETF华夏', market: 'sh', typeLabel: 'ETF' },
        { code: 'sh000001', name: '上证指数', market: 'sh', typeLabel: '指数' },
        { code: 'sz161725', name: '白酒基金LOF', market: 'sz', typeLabel: 'LOF' }
      ]
    )
    assert.deepEqual(parseTencentSearch('v_hint="N"'), [])

    const eastmoneySample = {
      QuotationCodeTable: {
        Data: [
          { Code: '920185', Name: '贝特瑞', PinYin: 'BTR', Classify: 'NEEQ', MarketType: '_TB', SecurityTypeName: '京A', MktNum: '0' },
          { Code: '950125', Name: '科创半导体材料设备', PinYin: 'KCBDT', Classify: '24', MarketType: '-1', SecurityTypeName: '指数', MktNum: '2' },
          { Code: '03750', Name: '宁德时代', PinYin: 'NDSD', Classify: 'HK', MarketType: '5', SecurityTypeName: '港股', MktNum: '116' },
          { Code: '159915', Name: '创业板ETF易方达', PinYin: 'CYBETFYFD', Classify: 'Fund', MarketType: '2', SecurityTypeName: '基金', MktNum: '0' },
          { Code: '159915', Name: '创业板ETF易方达', PinYin: 'CYBETFYFD', Classify: 'OTCFUND', MarketType: '6', SecurityTypeName: '基金', MktNum: '150' },
          { Code: '000001', Name: '上证指数', PinYin: 'SZZS', Classify: 'Index', MarketType: '1', SecurityTypeName: '指数', MktNum: '1' }
        ]
      }
    }
    const eItems = parseEastmoneySearch(eastmoneySample)
    assert.deepEqual(
      eItems.map((x) => ({ code: x.code, name: x.name, market: x.market, typeLabel: x.typeLabel })),
      [
        { code: 'bj920185', name: '贝特瑞', market: 'bj', typeLabel: 'A股' },
        { code: 'sz159915', name: '创业板ETF易方达', market: 'sz', typeLabel: 'ETF' },
        { code: 'sh000001', name: '上证指数', market: 'sh', typeLabel: '指数' }
      ]
    )

    // 1. 显式带前缀（如 sh000688）时剥离前缀查询并精确按市场过滤
    let seenUrl = ''
    const prefixFetch: FetchLike = async (url) => {
      seenUrl = url
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          encodeUtf8Buffer('v_hint="sh~000688~\\u79d1\\u521b50~kc50~ZS^sz~000688~\\u56fd\\u57ce\\u77ff\\u4e1a~gcky~GP-A"'),
        json: async () => ({})
      }
    }
    const prefixRes = await searchStocks('sh000688', 10, prefixFetch)
    assert.ok(seenUrl.includes('q=000688'))
    assert.equal(prefixRes.source, 'tencent')
    assert.deepEqual(
      prefixRes.items.map((i) => i.code),
      ['sh000688']
    )

    // 2. 腾讯返回 N（如北交所标的）或报错时自动降级到东方财富
    const bjFallbackFetch: FetchLike = async (url) => {
      if (url.includes('smartbox.gtimg.cn')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => encodeUtf8Buffer('v_hint="N"'),
          json: async () => ({})
        }
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
        json: async () => eastmoneySample
      }
    }
    const bjRes = await searchStocks('贝特瑞', 10, bjFallbackFetch)
    assert.equal(bjRes.source, 'eastmoney')
    assert.equal(bjRes.items[0].code, 'bj920185')
    assert.equal(bjRes.items[0].market, 'bj')

    // 3. 主备接口全部失败时优雅返回空列表与错误信息
    const failFetch: FetchLike = async () => {
      throw new Error('offline')
    }
    const failRes = await searchStocks('茅台', 10, failFetch)
    assert.equal(failRes.source, 'none')
    assert.deepEqual(failRes.items, [])
    assert.ok(failRes.error)
  })
})

describe('题材分组与强弱统计', () => {
  test('智能预分组与板块强弱统计计算准确', () => {
    const quotes = parseTencentQuotes(SAMPLE_TENCENT)
    const map = new Map(quotes.map((q) => [q.code, q]))
    const codes = quotes.map((q) => q.code)
    const stockThemes = buildSeedThemeAssignments(codes, map)

    assert.ok(stockThemes.sh688183?.includes('ai-compute'))
    assert.ok(stockThemes.sh588170?.includes('etf-index'))
    assert.ok(stockThemes.sz300454?.includes('software-fintech'))

    const stats = computeThemeStats(BUILTIN_THEMES, stockThemes, codes, quotes)
    const sw = stats.find((s) => s.id === 'software-fintech')!
    assert.equal(sw.count, 1)
    assert.equal(sw.avgChangePct, 6.14)
    assert.equal(sw.upCount, 1)
    assert.equal(sw.leader?.code, 'sz300454')
  })
})

describe('盘中异动规则与冷却去重', () => {
  const makeQuote = (code: string, name: string, price: number, changePct: number): StockQuote => ({
    code,
    name,
    price,
    prevClose: 100,
    open: 100,
    high: price,
    low: price,
    change: price - 100,
    changePct,
    volume: 1000,
    amount: 5000,
    turnover: 2,
    pe: 30,
    marketCap: 100,
    time: '20261204100000'
  })

  test('冷启动首帧防误报 + 触发单日异动 + 冷却去重 + 5分钟急拉 + 单股目标价', () => {
    const engine = new AlertEngine(null, Date.parse('2026-12-04T02:00:00Z'))
    const t0 = Date.parse('2026-12-04T02:00:00Z')

    // 1. 冷启动首帧即使涨 7% 也不误报
    const first = engine.evaluate([makeQuote('sz300454', '深信服', 107, 7)], BASE_SETTINGS, {}, {
      nowMs: t0,
      allowAlerts: true
    })
    assert.equal(first.length, 0)

    // 2. 第二帧交易中：触发单日涨跌幅异动 + 目标价
    const t1 = t0 + 60_000
    const second = engine.evaluate(
      [makeQuote('sz300454', '深信服', 111, 11)],
      BASE_SETTINGS,
      { sz300454: { targetHigh: 110 } },
      { nowMs: t1, allowAlerts: true }
    )
    const kinds = new Set(second.map((a) => a.kind))
    assert.equal(kinds.has('daily_change'), true)
    assert.equal(kinds.has('spike_5m'), true)
    assert.equal(kinds.has('target_high'), true)

    // 3. 5 分钟后（仍在 30 分钟冷却期内）：同一规则不重复触发
    const t2 = t1 + 5 * 60_000
    const third = engine.evaluate(
      [makeQuote('sz300454', '深信服', 112, 12)],
      BASE_SETTINGS,
      { sz300454: { targetHigh: 110 } },
      { nowMs: t2, allowAlerts: true }
    )
    assert.equal(third.length, 0)

    // 4. 31 分钟后（超过冷却期）：再次触发
    const t3 = t1 + 31 * 60_000
    const fourth = engine.evaluate(
      [makeQuote('sz300454', '深信服', 112, 12)],
      BASE_SETTINGS,
      { sz300454: { targetHigh: 110 } },
      { nowMs: t3, allowAlerts: true }
    )
    assert.equal(fourth.some((a) => a.kind === 'daily_change'), true)
  })
})

describe('Worker RPC、命令与状态栏集成测试', () => {
  test('完整 RPC 链路、状态栏摸鱼配色、安全导入与零 refusal', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sh688183', 'sz300454', 'sh588170', 'sz399006'],
        'leek-fund.statusBarStock': ['sh688183', 'sz300454'],
        'leek-fund.aiConfig': { apiKey: 'sk-NEVER-TOUCH' }
      }),
      'utf8'
    )

    const mockFetch: FetchLike = async (url) => {
      if (url.includes('minute/query')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => SAMPLE_TENCENT_INTRADAY
        }
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
        json: async () => ({})
      }
    }

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => new Date('2026-12-04T02:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      }
    })

    const worker = await mountWorker(main, { host })

    try {
      const snap = await worker.request('stock.getSnapshot')
      assert.equal(snap.watchlist.length, 4)
      assert.equal(snap.quotes.length, 4)
      assert.equal(snap.source, 'tencent')
      assert.deepEqual(snap.statusBarCodes, ['sh688183', 'sz300454'])

      // 校验摸鱼模式下状态栏 tone 全为 neutral，且未使用槽位 visible: false
      const sbCalls = worker.host.callsOf('statusBar.update')
      assert.ok(sbCalls.length >= 6)
      const lastById = new Map<string, Record<string, unknown>>()
      for (const c of sbCalls) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        lastById.set(String(p.id), p)
      }
      assert.equal(lastById.get('sb-0')?.tone, 'neutral')
      assert.equal(lastById.get('sb-0')?.visible, true)
      assert.equal(lastById.get('sb-2')?.visible, false)

      // 切换配色命令：stealth -> standard，验证状态栏红涨绿跌着色
      const cmdMsg = await worker.command('dolly-stock.toggleStealth')
      assert.ok(String(cmdMsg).includes('标准红绿'))
      const sbCallsAfter = worker.host.callsOf('statusBar.update')
      const lastAfter = new Map<string, Record<string, unknown>>()
      for (const c of sbCallsAfter) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        lastAfter.set(String(p.id), p)
      }
      // sb-0 是 sh688183 (-7.00% -> 绿跌 success)，sb-1 是 sz300454 (+6.14% -> 红涨 danger)
      assert.equal(lastAfter.get('sb-0')?.tone, 'success')
      assert.equal(lastAfter.get('sb-1')?.tone, 'danger')

      // 分时图 RPC
      const intraday = await worker.request('stock.intraday', { code: 'sz300454' })
      assert.equal(intraday.source, 'tencent')
      assert.equal(intraday.points.length, 3)

      // 新建题材 & 分配题材 & 删除题材
      const created = await worker.request('theme.save', { name: '测试主线' })
      assert.equal(created.ok, true)
      assert.ok(created.id)
      const assigned = await worker.request('theme.assign', { code: 'sz300454', themeIds: [created.id!] })
      assert.deepEqual(assigned.snapshot.stockThemes.sz300454, [created.id])
      const deleted = await worker.request('theme.delete', { id: created.id! })
      assert.equal(deleted.ok, true)

      // 设置单股预警规则 & 添加/移除自选
      const ruleRes = await worker.request('alert.setRule', {
        code: 'sz300454',
        rule: { targetHigh: 150, targetLow: 120, customChangePct: 4 }
      })
      assert.equal(ruleRes.snapshot.alertRules.sz300454?.targetHigh, 150)

      const addRes = await worker.request('stock.add', { code: '003021' })
      assert.equal(addRes.ok, true)
      assert.equal(addRes.code, 'sz003021')

      const rmRes = await worker.request('stock.remove', { code: 'sz003021' })
      assert.equal(rmRes.ok, true)
      assert.equal(rmRes.snapshot.watchlist.includes('sz003021'), false)

      // 确认无任何密钥落盘到 storage
      const storageDump = JSON.stringify(worker.host.data())
      assert.equal(storageDump.includes('NEVER-TOUCH'), false)

      // 断言任何场景均不调用系统桌面通知
      assert.equal(worker.host.callsOf('notifications.show').length, 0)

      // 断言零 host refusal
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('盘中异动触发时仅在面板内静默记录，绝不调用 notifications.show', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-alert-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sz300454'],
        'leek-fund.statusBarStock': ['sz300454']
      }),
      'utf8'
    )

    let currentNow = new Date('2026-12-04T02:00:00Z') // 10:00 CST 交易中
    let frame = 0

    const FRAME_0 =
      'v_sz300454="51~ShenXinFu~300454~138.02~138.02~138.02~100000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204100000~0.00~0.00~138.02~138.02~0~100000~138020~1.00~80.00~~138.02~138.02~0.00~580.00~580.00";'
    // 1 分钟后急拉至 +7.50%（同时触发单日涨跌幅 >= 5%、5分钟急拉 >= 3% 以及目标价 >= 145）
    const FRAME_1 =
      'v_sz300454="51~ShenXinFu~300454~148.37~138.02~138.02~191515~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204100100~10.35~7.50~148.37~138.02~0~191515~259883~5.12~88.50~~148.37~138.02~7.50~620.00~620.00";'

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(frame === 0 ? FRAME_0 : FRAME_1),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => currentNow,
      disablePolling: true
    })

    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      }
    })

    const worker = await mountWorker(main, { host })

    try {
      // 首帧冷启动完成，不触发异动
      const snap0 = await worker.request('stock.getSnapshot')
      assert.equal(snap0.alerts.length, 0)

      // 设置单股目标价，确保也会触发 target_high
      await worker.request('alert.setRule', {
        code: 'sz300454',
        rule: { targetHigh: 145 }
      })

      // 推进到第 2 帧并刷新行情，触发多条异动
      frame = 1
      currentNow = new Date('2026-12-04T02:01:00Z')
      const snap1 = await worker.request('stock.refresh')

      const kinds = new Set(snap1.alerts.map((a) => a.kind))
      assert.equal(kinds.has('daily_change'), true)
      assert.equal(kinds.has('spike_5m'), true)
      assert.equal(kinds.has('target_high'), true)

      // 关键断言：异动仅静默记录，绝不调用 notifications.show
      assert.equal(worker.host.callsOf('notifications.show').length, 0)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('点击状态栏保持行情槽位不变、推送侧边栏悬浮窗事件，且取消/恢复状态栏展示持久化生效', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-sb-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sh688183', 'sz300454', 'sh588170', 'sz399006'],
        'leek-fund.statusBarStock': ['sh688183', 'sz300454']
      }),
      'utf8'
    )

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => new Date('2026-12-04T02:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      }
    })

    const getLatestStatusBar = (w: Awaited<ReturnType<typeof mountWorker>>) => {
      const map = new Map<string, Record<string, unknown>>()
      for (const c of w.host.callsOf('statusBar.update')) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        map.set(String(p.id), p)
      }
      return map
    }

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('stock.getSnapshot')
      const updateCountBeforeClick = worker.host.callsOf('statusBar.update').length

      // 1. 点击槽位 0：状态栏保持原有行情展示（不替换为原地操作按钮），同时向面板推送打开悬浮窗事件
      await worker.command('dolly-stock.statusBarSlot0')
      assert.equal(worker.host.callsOf('statusBar.update').length, updateCountBeforeClick)
      const afterSlot0 = getLatestStatusBar(worker)
      assert.equal(afterSlot0.get('sb-0')?.visible, true)
      assert.ok(String(afterSlot0.get('sb-0')?.text).includes('-7.00%'))
      assert.equal(String(afterSlot0.get('sb-0')?.text).includes('取消状态栏展示'), false)
      assert.ok(String(afterSlot0.get('sb-0')?.tooltip).includes('sh688183'))
      assert.equal(afterSlot0.get('sb-status')?.icon, 'activity')
      assert.notEqual(afterSlot0.get('sb-status')?.text, '返回')

      const popoverAfter0 = worker.posts.filter((p) => p.event === 'statusbar.popover')
      assert.equal(popoverAfter0.length, 1)
      assert.deepEqual(popoverAfter0[0].payload, {
        open: true,
        sourceSlot: 0,
        sourceCode: 'sh688183'
      })

      // 2. 点击槽位 1 与状态槽位：状态栏依然稳定展示行情，且每次都向面板推送对应槽位的打开事件
      await worker.command('dolly-stock.statusBarSlot1')
      await worker.command('dolly-stock.statusBarStatus')
      assert.equal(worker.host.callsOf('statusBar.update').length, updateCountBeforeClick)

      const popoverEvents = worker.posts.filter((p) => p.event === 'statusbar.popover')
      assert.equal(popoverEvents.length, 3)
      assert.deepEqual(popoverEvents[1].payload, {
        open: true,
        sourceSlot: 1,
        sourceCode: 'sz300454'
      })
      assert.deepEqual(popoverEvents[2].payload, {
        open: true,
        sourceSlot: null,
        sourceCode: null
      })

      // 3. 通过侧边栏悬浮窗第 1 项（settings.setShowStatusBar）取消状态栏展示并持久化
      const hideRes = await worker.request('settings.setShowStatusBar', { showStatusBar: false })
      assert.equal(hideRes.ok, true)
      assert.equal(hideRes.showStatusBar, false)
      assert.equal(hideRes.snapshot.settings.showStatusBar, false)

      const hiddenMap = getLatestStatusBar(worker)
      for (const id of ['sb-0', 'sb-1', 'sb-2', 'sb-3', 'sb-4', 'sb-status']) {
        assert.equal(hiddenMap.get(id)?.visible, false, `${id} 应已隐藏`)
      }

      // 4. 刷新行情不会意外恢复状态栏
      const snapAfterRefresh = await worker.request('stock.refresh')
      assert.equal(snapAfterRefresh.settings.showStatusBar, false)
      const afterRefreshMap = getLatestStatusBar(worker)
      assert.equal(afterRefreshMap.get('sb-0')?.visible, false)
      assert.equal(afterRefreshMap.get('sb-status')?.visible, false)

      await worker.deactivate()

      // 5. 模拟重启：用同一持久化 host 重新挂载 worker，状态栏仍保持隐藏
      const worker2 = await mountWorker(main, { host })
      try {
        const snapRestarted = await worker2.request('stock.getSnapshot')
        assert.equal(snapRestarted.settings.showStatusBar, false)
        const restartedMap = getLatestStatusBar(worker2)
        for (const id of ['sb-0', 'sb-1', 'sb-2', 'sb-3', 'sb-4', 'sb-status']) {
          assert.equal(restartedMap.get(id)?.visible, false, `重启后 ${id} 应保持隐藏`)
        }

        // 6. 通过侧边栏 RPC 重新开启状态栏展示
        const reopenRes = await worker2.request('settings.setShowStatusBar', { showStatusBar: true })
        assert.equal(reopenRes.ok, true)
        assert.equal(reopenRes.showStatusBar, true)
        assert.equal(reopenRes.snapshot.settings.showStatusBar, true)
        const reopenedMap = getLatestStatusBar(worker2)
        assert.equal(reopenedMap.get('sb-0')?.visible, true)
        assert.ok(String(reopenedMap.get('sb-0')?.tooltip).includes('sh688183'))
        assert.equal(reopenedMap.get('sb-status')?.visible, true)

        // 7. 通过命令面板切换显示/隐藏联动
        const toggleOffMsg = await worker2.command('dolly-stock.toggleStatusBar')
        assert.ok(String(toggleOffMsg).includes('已取消状态栏展示'))
        assert.equal(getLatestStatusBar(worker2).get('sb-0')?.visible, false)

        const toggleOnMsg = await worker2.command('dolly-stock.toggleStatusBar')
        assert.ok(String(toggleOnMsg).includes('已开启状态栏盯盘展示'))
        assert.equal(getLatestStatusBar(worker2).get('sb-0')?.visible, true)

        assert.deepEqual(worker2.refusals, [])
      } finally {
        await worker2.deactivate()
      }
    } finally {
      try {
        await worker.deactivate()
      } catch {
        // already deactivated
      }
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('状态栏快速切换标的（单槽位切换下一只、指定点选、自动交换及批量轮换）', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-switch-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sh688183', 'sz300454', 'sh588170', 'sz399006'],
        'leek-fund.statusBarStock': ['sh688183', 'sz300454']
      }),
      'utf8'
    )

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => new Date('2026-12-04T02:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      }
    })

    const getLatestStatusBar = (w: Awaited<ReturnType<typeof mountWorker>>) => {
      const map = new Map<string, Record<string, unknown>>()
      for (const c of w.host.callsOf('statusBar.update')) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        map.set(String(p.id), p)
      }
      return map
    }

    const worker = await mountWorker(main, { host })
    try {
      const snap0 = await worker.request('stock.getSnapshot')
      assert.deepEqual(snap0.statusBarCodes, ['sh688183', 'sz300454'])

      // 1. 通过悬浮窗 RPC 对单槽位切换下一只
      const nextRes = await worker.request('statusBar.switchSlot', { slotIndex: 0 })
      assert.equal(nextRes.ok, true)
      assert.equal(nextRes.switchedTo, 'sh588170')
      assert.deepEqual(nextRes.statusBarCodes, ['sh588170', 'sz300454'])
      assert.ok(String(getLatestStatusBar(worker).get('sb-0')?.tooltip).includes('sh588170'))
      assert.ok(String(getLatestStatusBar(worker).get('sb-0')?.text).includes('-1.86%'))

      // 2. 通过面板悬浮窗 RPC 直接点选指定标的切换到槽位 0
      const pickRes = await worker.request('statusBar.switchSlot', { slotIndex: 0, code: 'sz399006' })
      assert.equal(pickRes.ok, true)
      assert.deepEqual(pickRes.statusBarCodes, ['sz399006', 'sz300454'])
      assert.ok(String(getLatestStatusBar(worker).get('sb-0')?.tooltip).includes('sz399006'))

      // 3. 选择已在其他槽位的标的时自动交换位置，避免重复
      const swapRes = await worker.request('statusBar.switchSlot', { slotIndex: 0, code: 'sz300454' })
      assert.equal(swapRes.ok, true)
      assert.deepEqual(swapRes.statusBarCodes, ['sz300454', 'sz399006'])

      // 4. 通过命令面板批量轮换状态栏展示标的
      const cycleMsg = await worker.command('dolly-stock.cycleStatusBar')
      assert.ok(String(cycleMsg).includes('已快速切换状态栏标的'))
      const snapBatch = await worker.request('stock.getSnapshot')
      assert.deepEqual(snapBatch.statusBarCodes, ['sh688183', 'sz300454'])
      assert.ok(String(getLatestStatusBar(worker).get('sb-0')?.tooltip).includes('sh688183'))

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('状态栏拖拽重排 RPC（顺序校验、去重/非法防护、持久化及状态栏槽位刷新）', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-reorder-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sh688183', 'sz300454', 'sh588170', 'sz399006'],
        'leek-fund.statusBarStock': ['sh688183', 'sz300454', 'sh588170']
      }),
      'utf8'
    )

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => new Date('2026-12-04T02:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      }
    })

    const getLatestStatusBar = (w: Awaited<ReturnType<typeof mountWorker>>) => {
      const map = new Map<string, Record<string, unknown>>()
      for (const c of w.host.callsOf('statusBar.update')) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        map.set(String(p.id), p)
      }
      return map
    }

    const worker = await mountWorker(main, { host })
    try {
      const snap0 = await worker.request('stock.getSnapshot')
      assert.deepEqual(snap0.statusBarCodes, ['sh688183', 'sz300454', 'sh588170'])

      // 1. 正常拖拽重排：将 sh588170 拖到第 1 位，sz300454 排第 2 位，sh688183 排第 3 位
      const reorderRes = await worker.request('statusBar.reorder', {
        codes: ['sh588170', 'sz300454', 'sh688183']
      })
      assert.equal(reorderRes.ok, true)
      assert.deepEqual(reorderRes.statusBarCodes, ['sh588170', 'sz300454', 'sh688183'])
      assert.deepEqual(reorderRes.snapshot.statusBarCodes, ['sh588170', 'sz300454', 'sh688183'])

      // 验证底部状态栏槽位按新顺序刷新
      const sbAfterReorder = getLatestStatusBar(worker)
      assert.ok(String(sbAfterReorder.get('sb-0')?.tooltip).includes('sh588170'))
      assert.ok(String(sbAfterReorder.get('sb-1')?.tooltip).includes('sz300454'))
      assert.ok(String(sbAfterReorder.get('sb-2')?.tooltip).includes('sh688183'))
      assert.equal(sbAfterReorder.get('sb-3')?.visible, false)

      // 验证广播了 state.changed
      const stateEvents = worker.posts.filter((p) => p.event === 'state.changed')
      assert.ok(stateEvents.length >= 1)

      // 2. 去重与非法 code / 非自选 code 防护
      const mixedRes = await worker.request('statusBar.reorder', {
        codes: ['sz399006', 'sz399006', 'invalid-code', 'sz999999', '300454']
      })
      assert.equal(mixedRes.ok, true)
      assert.deepEqual(mixedRes.statusBarCodes, ['sz399006', 'sz300454'])

      const sbAfterMixed = getLatestStatusBar(worker)
      assert.ok(String(sbAfterMixed.get('sb-0')?.tooltip).includes('sz399006'))
      assert.ok(String(sbAfterMixed.get('sb-1')?.tooltip).includes('sz300454'))
      assert.equal(sbAfterMixed.get('sb-2')?.visible, false)

      // 3. 全部为非法/非自选 code 时返回错误且保持原顺序不被破坏
      const badRes = await worker.request('statusBar.reorder', {
        codes: ['not-a-code', 'sz999999']
      })
      assert.equal(badRes.ok, false)
      assert.ok(badRes.error)
      assert.deepEqual(badRes.statusBarCodes, ['sz399006', 'sz300454'])

      // 4. 单槽位追加到未满状态栏 + 非法/非自选校验
      const addSlotRes = await worker.request('statusBar.switchSlot', {
        slotIndex: 2,
        code: 'sh688183'
      })
      assert.equal(addSlotRes.ok, true)
      assert.deepEqual(addSlotRes.statusBarCodes, ['sz399006', 'sz300454', 'sh688183'])

      const invalidSlotRes = await worker.request('statusBar.switchSlot', {
        slotIndex: 0,
        code: 'sz999999'
      })
      assert.equal(invalidSlotRes.ok, false)
      assert.deepEqual(invalidSlotRes.statusBarCodes, ['sz399006', 'sz300454', 'sh688183'])

      await worker.deactivate()

      // 5. 模拟重启：验证重排和单槽位切换结果均已持久化
      const worker2 = await mountWorker(main, { host })
      try {
        const snapRestarted = await worker2.request('stock.getSnapshot')
        assert.deepEqual(snapRestarted.statusBarCodes, ['sz399006', 'sz300454', 'sh688183'])
        const sbRestarted = getLatestStatusBar(worker2)
        assert.ok(String(sbRestarted.get('sb-0')?.tooltip).includes('sz399006'))
        assert.ok(String(sbRestarted.get('sb-1')?.tooltip).includes('sz300454'))
        assert.ok(String(sbRestarted.get('sb-2')?.tooltip).includes('sh688183'))
        assert.deepEqual(worker2.refusals, [])
      } finally {
        await worker2.deactivate()
      }
    } finally {
      try {
        await worker.deactivate()
      } catch {
        // already deactivated
      }
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('无存储 + 无 LeekFund 文件时自动初始化默认指数/ETF 自选池、状态栏前3只核心指数并完成行情与题材统计', async () => {
    const missingPath = join(tmpdir(), `dolly-nonexistent-${Date.now()}.json`)
    const starterTencent = [
      'v_sh000001="1~上证指数~000001~3412.56~3390.10~3395.00~310000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~22.46~0.66~3420.00~3388.00~0~310000000~45000000~1.20~14.20~~3420.00~3388.00~0.94~500000~500000";',
      'v_sz399001="51~深证成指~399001~10820.30~10710.00~10730.00~420000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~110.30~1.03~10860.00~10700.00~0~420000000~56000000~1.80~25.10~~10860.00~10700.00~1.49~350000~350000";',
      'v_sz399006="51~创业板指~399006~2268.40~2230.00~2235.00~180000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~38.40~1.72~2280.00~2225.00~0~180000000~24000000~2.30~34.50~~2280.00~2225.00~2.47~120000~120000";',
      'v_sh000688="1~科创50~000688~1042.18~1018.50~1020.00~95000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~23.68~2.32~1048.00~1015.00~0~95000000~12000000~2.60~56.20~~1048.00~1015.00~3.24~80000~80000";',
      'v_sh510300="1~沪深300ETF~510300~4.125~4.090~4.095~6500000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.035~0.86~4.140~4.085~0~6500000~268000~1.10~~~4.140~4.085~1.34~3000~3000";',
      'v_sh588000="1~科创50ETF~588000~1.082~1.058~1.060~28000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.024~2.27~1.088~1.055~0~28000000~301000~3.50~~~1.088~1.055~3.12~900~900";',
      'v_sz159915="51~创业板ETF~159915~2.215~2.178~2.180~19000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.037~1.70~2.228~2.170~0~19000000~418000~2.80~~~2.228~2.170~2.66~800~800";',
      'v_sh512480="1~半导体ETF~512480~1.148~1.105~1.110~22000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.043~3.89~1.155~1.102~0~22000000~249000~4.10~~~1.155~1.102~4.80~350~350";',
      'v_sh515880="1~通信ETF~515880~1.486~1.440~1.445~8500000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.046~3.19~1.495~1.438~0~8500000~125000~3.20~~~1.495~1.438~3.96~120~120";',
      'v_sz159530="51~机器人ETF~159530~1.028~1.002~1.005~12000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261209143000~0.026~2.59~1.035~0.998~0~12000000~122000~3.90~~~1.035~0.998~3.69~150~150";'
    ].join('\n')

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(starterTencent),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: missingPath,
      now: () => new Date('2026-12-09T06:30:00Z'),
      disablePolling: true
    })

    const host = mockHost({ settings: { ...BASE_SETTINGS } })
    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('stock.getSnapshot')
      assert.deepEqual(snap.watchlist, [...main.DEFAULT_STARTER_WATCHLIST])
      assert.deepEqual(snap.statusBarCodes, ['sh000001', 'sz399006', 'sh000688'])
      assert.equal(snap.quotes.length, 10)
      assert.equal(snap.source, 'tencent')

      // 验证题材自动归类与统计
      const etfStat = snap.themeStats.find((t) => t.id === 'etf-index')!
      assert.equal(etfStat.count, 10)
      const semiStat = snap.themeStats.find((t) => t.id === 'semiconductor')!
      assert.deepEqual(semiStat.codes, ['sh512480'])
      const aiStat = snap.themeStats.find((t) => t.id === 'ai-compute')!
      assert.deepEqual(aiStat.codes, ['sh515880'])
      const roboStat = snap.themeStats.find((t) => t.id === 'robotics')!
      assert.deepEqual(roboStat.codes, ['sz159530'])

      // 验证状态栏前 3 槽位展示核心指数，槽位 4/5 隐藏
      const latestSb = new Map<string, Record<string, unknown>>()
      for (const c of worker.host.callsOf('statusBar.update')) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        latestSb.set(String(p.id), p)
      }
      assert.equal(latestSb.get('sb-0')?.visible, true)
      assert.ok(String(latestSb.get('sb-0')?.tooltip).includes('sh000001'))
      assert.equal(latestSb.get('sb-1')?.visible, true)
      assert.ok(String(latestSb.get('sb-1')?.tooltip).includes('sz399006'))
      assert.equal(latestSb.get('sb-2')?.visible, true)
      assert.ok(String(latestSb.get('sb-2')?.tooltip).includes('sh000688'))
      assert.equal(latestSb.get('sb-3')?.visible, false)
      assert.equal(latestSb.get('sb-4')?.visible, false)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('无存储 + 有 LeekFund 文件时优先导入 LeekFund 且不混入默认池', async () => {
    const tmpSettings = join(tmpdir(), `dolly-leek-priority-${Date.now()}.json`)
    writeFileSync(
      tmpSettings,
      JSON.stringify({
        'leek-fund.stocks': ['sh688183', 'sz300454'],
        'leek-fund.statusBarStock': ['sz300454']
      }),
      'utf8'
    )

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: tmpSettings,
      now: () => new Date('2026-12-09T06:30:00Z'),
      disablePolling: true
    })

    const host = mockHost({ settings: { ...BASE_SETTINGS } })
    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('stock.getSnapshot')
      assert.deepEqual(snap.watchlist, ['sh688183', 'sz300454'])
      assert.deepEqual(snap.statusBarCodes, ['sz300454'])
      assert.equal(snap.watchlist.includes('sh510300'), false)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      try {
        unlinkSync(tmpSettings)
      } catch {
        // ignore
      }
    }
  })

  test('已有存储时不覆写用户已有自选，且手动导入 LeekFund 失败时保留当前自选不清空', async () => {
    const missingPath = join(tmpdir(), `dolly-missing-manual-${Date.now()}.json`)
    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(SAMPLE_TENCENT),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: missingPath,
      now: () => new Date('2026-12-09T06:30:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: { ...BASE_SETTINGS },
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('stock.getSnapshot')
      assert.deepEqual(snap.watchlist, ['sh688183', 'sz300454'])
      assert.deepEqual(snap.statusBarCodes, ['sh688183'])

      // 手动点击「导 Leek」但本机无 LeekFund 配置：返回友好提示且不清空当前自选
      const importRes = await worker.request('leekfund.import')
      assert.equal(importRes.ok, false)
      assert.equal(importRes.importedCount, 0)
      assert.ok(String(importRes.error).includes('未检测到 VS Code LeekFund 配置'))
      assert.deepEqual(importRes.snapshot.watchlist, ['sh688183', 'sz300454'])
      assert.deepEqual(importRes.snapshot.statusBarCodes, ['sh688183'])

      const cmdMsg = await worker.command('dolly-stock.importLeekFund')
      assert.ok(String(cmdMsg).includes('未检测到 VS Code LeekFund 配置'))

      const snapAfter = await worker.request('stock.getSnapshot')
      assert.deepEqual(snapAfter.watchlist, ['sh688183', 'sz300454'])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('refreshQuotes 推送的 quotes.updated 包含随最新报价实时变化的 themeStats（含 avgChangePct、upCount、downCount、leader、排序及种子补充）', async () => {
    const missingPath = join(tmpdir(), `dolly-theme-refresh-${Date.now()}.json`)
    const FRAME_0 = [
      'v_sh688183="1~ShengYi~688183~82.80~89.03~91.00~16511313~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210093500~-6.23~-7.00~91.00~82.28~0~16511313~142690~1.97~31.38~~91.00~82.28~9.80~712.30~712.30";',
      'v_sz300308="51~ZhongJi~300308~121.20~120.00~120.50~500000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210093500~1.20~1.00~122.00~119.50~0~500000~60000~1.50~40.00~~122.00~119.50~2.08~1500.00~1500.00";',
      'v_sz300454="51~ShenXinFu~300454~146.50~138.02~139.00~191515~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210093500~8.48~6.14~148.00~138.00~0~191515~259883~5.12~88.50~~148.00~138.00~7.24~612.00~612.00";'
    ].join('\n')

    const FRAME_1 = [
      'v_sh688183="1~ShengYi~688183~97.49~89.03~91.00~20000000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210100000~8.46~9.50~98.00~82.28~0~20000000~180000~2.50~35.00~~98.00~82.28~17.66~838.00~838.00";',
      'v_sz300308="51~ZhongJi~300308~126.60~120.00~120.50~700000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210100000~6.60~5.50~127.00~119.50~0~700000~86000~2.10~42.00~~127.00~119.50~6.25~1560.00~1560.00";',
      'v_sz300454="51~ShenXinFu~300454~135.12~138.02~139.00~250000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261210100000~-2.90~-2.10~148.00~134.80~0~250000~330000~6.00~82.00~~148.00~134.80~9.56~565.00~565.00";'
    ].join('\n')

    let mode: 'frame0' | 'frame1' | 'error' = 'frame0'
    const mockFetch: FetchLike = async () => {
      if (mode === 'error') {
        throw new Error('network timeout')
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUtf8Buffer(mode === 'frame0' ? FRAME_0 : FRAME_1),
        json: async () => ({})
      }
    }

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: missingPath,
      now: () => new Date('2026-12-10T02:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: { ...BASE_SETTINGS },
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300308', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('stock.getSnapshot')

      const events0 = worker.posts.filter((p) => p.event === 'quotes.updated')
      assert.equal(events0.length, 1)
      const payload0 = events0[0].payload as {
        themeStats: Array<{
          id: string
          avgChangePct: number
          upCount: number
          downCount: number
          leader: { code: string; name: string; changePct: number } | null
        }>
        stockThemes?: Record<string, string[]>
      }

      // 首次刷新触发了种子预分组补充，应下发 stockThemes 与实时 themeStats
      assert.ok(payload0.stockThemes)
      assert.deepEqual(payload0.stockThemes?.sh688183, ['ai-compute'])
      assert.deepEqual(payload0.stockThemes?.sz300308, ['ai-compute'])
      assert.deepEqual(payload0.stockThemes?.sz300454, ['software-fintech'])

      assert.equal(payload0.themeStats[0].id, 'software-fintech')
      assert.equal(payload0.themeStats[1].id, 'ai-compute')
      const ai0 = payload0.themeStats.find((t) => t.id === 'ai-compute')!
      assert.equal(ai0.avgChangePct, -3)
      assert.equal(ai0.upCount, 1)
      assert.equal(ai0.downCount, 1)
      assert.equal(ai0.leader?.code, 'sz300308')
      assert.equal(ai0.leader?.changePct, 1)

      // 切换至 Frame 1，调用 dolly-stock.refresh 触发 refreshQuotes()
      mode = 'frame1'
      await worker.command('dolly-stock.refresh')

      const events1 = worker.posts.filter((p) => p.event === 'quotes.updated')
      assert.equal(events1.length, 2)
      const payload1 = events1[1].payload as {
        themeStats: Array<{
          id: string
          avgChangePct: number
          upCount: number
          downCount: number
          leader: { code: string; name: string; changePct: number } | null
        }>
      }

      // ai-compute 均值由 -3.00% 升至 +7.50%，龙一由中际旭创切换为生益电子(+9.50%)，且排名反超 software-fintech(-2.10%)
      assert.equal(payload1.themeStats[0].id, 'ai-compute')
      assert.equal(payload1.themeStats[1].id, 'software-fintech')

      const ai1 = payload1.themeStats[0]
      assert.equal(ai1.avgChangePct, 7.5)
      assert.equal(ai1.upCount, 2)
      assert.equal(ai1.downCount, 0)
      assert.equal(ai1.leader?.code, 'sh688183')
      assert.equal(ai1.leader?.name, 'ShengYi')
      assert.equal(ai1.leader?.changePct, 9.5)

      const sw1 = payload1.themeStats[1]
      assert.equal(sw1.avgChangePct, -2.1)
      assert.equal(sw1.upCount, 0)
      assert.equal(sw1.downCount, 1)
      assert.equal(sw1.leader?.code, 'sz300454')
      assert.equal(sw1.leader?.changePct, -2.1)

      // 异常分支推送 quotes.updated 时同样附带最新 themeStats
      mode = 'error'
      await worker.command('dolly-stock.refresh')
      const events2 = worker.posts.filter((p) => p.event === 'quotes.updated')
      assert.equal(events2.length, 3)
      const payload2 = events2[2].payload as {
        lastError: string | null
        themeStats: Array<{ id: string; avgChangePct: number }>
      }
      assert.ok(payload2.lastError)
      assert.equal(payload2.themeStats[0].id, 'ai-compute')
      assert.equal(payload2.themeStats[0].avgChangePct, 7.5)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('stock.search 模糊检索、inWatchlist 标注与 stock.add 按名称直接添加', async () => {
    const missingPath = join(tmpdir(), `dolly-search-rpc-${Date.now()}.json`)
    const mockFetch: FetchLike = async (url) => {
      if (url.includes('smartbox.gtimg.cn')) {
        const q = decodeURIComponent(url.split('q=')[1] ?? '')
        if (q.includes('茅台') || q.includes('600519') || q.includes('gzmt')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () =>
              encodeUtf8Buffer('v_hint="sh~600519~\\u8d35\\u5dde\\u8305\\u53f0~gzmt~GP-A^sh~512690~\\u9152ETF~jetf~ETF"'),
            json: async () => ({})
          }
        }
        if (q.includes('半导体') || q.includes('588170')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () =>
              encodeUtf8Buffer('v_hint="sh~588170~\\u79d1\\u521b\\u534a\\u5bfc\\u4f53ETF\\u534e\\u590f~kcbdtetfhx~ETF^sh~688183~\\u751f\\u76ca\\u7535\\u5b50~sydz~GP-A"'),
            json: async () => ({})
          }
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => encodeUtf8Buffer('v_hint="N"'),
          json: async () => ({})
        }
      }
      if (url.includes('searchapi.eastmoney.com')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => ({ QuotationCodeTable: { Data: [] } })
        }
      }
      const quotesPayload = [
        SAMPLE_TENCENT,
        'v_sh600519="1~贵州茅台~600519~1520.00~1500.00~1505.00~35000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261215140000~20.00~1.33~1528.00~1498.00~0~35000~532000~0.28~22.50~~1528.00~1498.00~2.00~19000.00~19000.00";'
      ].join('\n')
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUtf8Buffer(quotesPayload),
        json: async () => ({})
      }
    }

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: missingPath,
      now: () => new Date('2026-12-15T06:00:00Z'),
      disablePolling: true
    })

    const host = mockHost({
      settings: { ...BASE_SETTINGS },
      storage: {
        initialized: true,
        watchlist: ['sh688183', 'sz300454'],
        statusBarCodes: ['sh688183']
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      // 1. 空查询返回空
      const emptyRes = await worker.request('stock.search', { query: '   ' })
      assert.equal(emptyRes.items.length, 0)

      // 2. 模糊检索：已在自选标出 inWatchlist: true，未在自选标出 false
      const semiRes = await worker.request('stock.search', { query: '半导体', limit: 5 })
      assert.equal(semiRes.source, 'tencent')
      assert.equal(semiRes.items.length, 2)
      const etfItem = semiRes.items.find((i) => i.code === 'sh588170')!
      const syItem = semiRes.items.find((i) => i.code === 'sh688183')!
      assert.equal(etfItem.inWatchlist, false)
      assert.equal(etfItem.typeLabel, 'ETF')
      assert.equal(syItem.inWatchlist, true)

      // 3. stock.add 直接传入中文名称「茅台」时，自动搜索并添加 sh600519
      const addByNameRes = await worker.request('stock.add', { code: '茅台' })
      assert.equal(addByNameRes.ok, true)
      assert.equal(addByNameRes.code, 'sh600519')
      assert.equal(addByNameRes.matchedName, '贵州茅台')
      assert.equal(addByNameRes.snapshot.watchlist[0], 'sh600519')

      // 4. 添加后再次搜索「茅台」，inWatchlist 更新为 true
      const maotaiSearch = await worker.request('stock.search', { query: '茅台' })
      assert.equal(maotaiSearch.items[0].code, 'sh600519')
      assert.equal(maotaiSearch.items[0].inWatchlist, true)

      // 5. 不存在名称返回友好错误
      const notFoundRes = await worker.request('stock.add', { code: '完全不存在的股票XYZ' })
      assert.equal(notFoundRes.ok, false)
      assert.ok(notFoundRes.error)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('showAlerts 默认开启、settings.setShowAlerts 持久化同步、关闭时跳过异动评估并保留历史规则/记录，重新开启后恢复', async () => {
    const missingPath = join(tmpdir(), `dolly-show-alerts-${Date.now()}.json`)
    let currentNow = new Date('2026-12-22T02:00:00Z') // 10:00 CST 交易中
    let frame = 0

    const FRAME_0 =
      'v_sz300454="51~ShenXinFu~300454~138.02~138.02~138.02~100000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261222100000~0.00~0.00~138.02~138.02~0~100000~138020~1.00~80.00~~138.02~138.02~0.00~580.00~580.00";'
    const FRAME_1 =
      'v_sz300454="51~ShenXinFu~300454~148.37~138.02~138.02~191515~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261222100100~10.35~7.50~148.37~138.02~0~191515~259883~5.12~88.50~~148.37~138.02~7.50~620.00~620.00";'
    const FRAME_2 =
      'v_sz300454="51~ShenXinFu~300454~124.22~138.02~138.02~260000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261222104000~-13.80~-10.00~148.37~124.22~0~260000~330000~6.80~74.00~~148.37~124.22~17.50~520.00~520.00";'

    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUtf8Buffer(frame === 0 ? FRAME_0 : frame === 1 ? FRAME_1 : FRAME_2),
      json: async () => ({})
    })

    main.__setTestHooks({
      fetcher: mockFetch,
      leekFundPath: missingPath,
      now: () => currentNow,
      disablePolling: true
    })

    // 刻意不传 showAlerts，校验默认值为 true
    const host = mockHost({
      settings: {
        showStatusBar: true,
        refreshIntervalMs: 3000,
        colorMode: 'stealth',
        stealthColor: '#464646',
        alertChangePct: 5,
        alertSpikePct: 3,
        alertCooldownMin: 30,
        onlyTradingHours: true
      },
      storage: {
        initialized: true,
        watchlist: ['sz300454'],
        statusBarCodes: ['sz300454']
      }
    })

    const getLatestStatusItem = (w: Awaited<ReturnType<typeof mountWorker>>) => {
      let latest: Record<string, unknown> | undefined
      for (const c of w.host.callsOf('statusBar.update')) {
        const p = ((c as { params?: Record<string, unknown> })?.params ?? c) as Record<string, unknown>
        if (String(p.id) === 'sb-status') latest = p
      }
      return latest
    }

    const worker = await mountWorker(main, { host })
    try {
      // 1. 默认 showAlerts === true
      const snap0 = await worker.request('stock.getSnapshot')
      assert.equal(snap0.settings.showAlerts, true)

      // 设置单股规则并在第 2 帧产生异动
      await worker.request('alert.setRule', {
        code: 'sz300454',
        rule: { targetHigh: 145, targetLow: 130 }
      })
      frame = 1
      currentNow = new Date('2026-12-22T02:01:00Z')
      const snap1 = await worker.request('stock.refresh')
      const initialAlertCount = snap1.alerts.length
      assert.ok(initialAlertCount >= 1, '开启异动时应正常触发异动记录')
      assert.ok(String(getLatestStatusItem(worker)?.text).includes(`·${initialAlertCount}`))

      // 2. 通过 settings.setShowAlerts 关闭异动：持久化、广播 state.changed、隐藏状态栏异动计数
      const offRes = await worker.request('settings.setShowAlerts', { showAlerts: false })
      assert.equal(offRes.ok, true)
      assert.equal(offRes.showAlerts, false)
      assert.equal(offRes.snapshot.settings.showAlerts, false)
      assert.equal(worker.host.data().settings.showAlerts, false)
      assert.equal(offRes.snapshot.alerts.length, initialAlertCount, '关闭异动时应保留已有历史异动记录')
      assert.equal(offRes.snapshot.alertRules.sz300454?.targetHigh, 145, '关闭异动时应保留已有单股预警规则')

      const stateChangedAfterOff = worker.posts.filter((p) => p.event === 'state.changed')
      assert.ok(stateChangedAfterOff.length >= 1)
      const latestStatePayload = stateChangedAfterOff[stateChangedAfterOff.length - 1].payload as {
        snapshot: { settings: { showAlerts: boolean } }
      }
      assert.equal(latestStatePayload.snapshot.settings.showAlerts, false)

      const sbOff = getLatestStatusItem(worker)
      assert.equal(sbOff?.text, '摸鱼')
      assert.equal(String(sbOff?.tooltip).includes('今日异动'), false)

      // 3. 关闭异动后行情大跌突破阈值与止损价：跳过 alertEngine.evaluate，不新增异动记录，不推送 alerts.triggered
      const alertPostsBeforeOffRefresh = worker.posts.filter((p) => p.event === 'alerts.triggered').length
      frame = 2
      currentNow = new Date('2026-12-22T02:40:00Z')
      const snapOffRefresh = await worker.request('stock.refresh')
      assert.equal(snapOffRefresh.alerts.length, initialAlertCount, '关闭异动后刷新行情不应产生新异动记录')
      assert.equal(
        worker.posts.filter((p) => p.event === 'alerts.triggered').length,
        alertPostsBeforeOffRefresh,
        '关闭异动后不应推送 alerts.triggered'
      )

      await worker.deactivate()

      // 4. 模拟重启：验证 showAlerts: false 已持久化，且历史规则与记录完好保留
      const worker2 = await mountWorker(main, { host })
      try {
        const snapRestarted = await worker2.request('stock.getSnapshot')
        assert.equal(snapRestarted.settings.showAlerts, false)
        assert.equal(snapRestarted.alerts.length, initialAlertCount)
        assert.equal(snapRestarted.alertRules.sz300454?.targetLow, 130)

        // 5. 重新开启异动：恢复状态栏异动计数，后续行情刷新恢复触发新异动
        const onRes = await worker2.request('settings.setShowAlerts', { showAlerts: true })
        assert.equal(onRes.ok, true)
        assert.equal(onRes.showAlerts, true)
        assert.equal(onRes.snapshot.settings.showAlerts, true)
        assert.equal(worker2.host.data().settings.showAlerts, true)
        assert.ok(String(getLatestStatusItem(worker2)?.text).includes(`·${initialAlertCount}`))

        // 首次开启后建立 baseline，再推一帧验证重新触发异动
        currentNow = new Date('2026-12-22T02:41:00Z')
        await worker2.request('stock.refresh')
        currentNow = new Date('2026-12-22T02:42:00Z')
        const snapResumed = await worker2.request('stock.refresh')
        assert.ok(snapResumed.alerts.length > initialAlertCount, '重新开启异动后应恢复触发新异动')
        assert.ok(
          snapResumed.alerts.some((a) => a.kind === 'target_low'),
          '重新开启异动后应恢复按保留的单股规则触发预警'
        )
        assert.ok(worker2.posts.filter((p) => p.event === 'alerts.triggered').length >= 1)
        assert.deepEqual(worker2.refusals, [])
      } finally {
        await worker2.deactivate()
      }
    } finally {
      try {
        await worker.deactivate()
      } catch {
        // already deactivated
      }
    }
  })
})

describe('面板 IME 拼音输入与局部增量更新回归', () => {
  const panelHtmlPath = join(dirname(fileURLToPath(import.meta.url)), 'panel.html')
  const panelHtml = readFileSync(panelHtmlPath, 'utf8')
  const scriptMatch = panelHtml.match(/<script>([\s\S]*?)<\/script>/)
  const panelScript = scriptMatch ? scriptMatch[1] : ''

  test('panel.html 脚本语法合法且包含 IME 组合态与局部增量更新关键逻辑', () => {
    assert.ok(panelScript.length > 0, '应能提取 panel.html 内联脚本')
    // 校验内联 JS 语法无误
    assert.doesNotThrow(() => new vm.Script(panelScript))

    // 1. 状态栏选股搜索框 IME 保护与局部更新
    assert.ok(panelScript.includes('sbPickerComposing'))
    assert.ok(panelScript.includes("addEventListener('compositionstart'"))
    assert.ok(panelScript.includes("addEventListener('compositionend'"))
    assert.ok(panelScript.includes('e.isComposing || state.sbPickerComposing'))
    assert.ok(panelScript.includes('function renderSlotPickerOptionsHtml('))
    assert.ok(panelScript.includes('function updateSlotPickerOptions('))
    assert.ok(panelScript.includes('data-sb-picker-slot='))
    assert.ok(panelScript.includes('data-sb-picker-mode='))

    // 2. 顶部主搜索框 IME 保护
    assert.ok(panelScript.includes('searchComposing'))
    assert.ok(panelScript.includes('e.isComposing || state.searchComposing'))

    // 3. 题材 Tab 复用工具栏与详情抽屉预警输入框焦点保护
    assert.ok(panelScript.includes('theme-cards-list'))
    assert.ok(panelScript.includes("elContent.querySelector('#new-theme-input')"))
    assert.ok(panelScript.includes('lastDetailCode'))
    assert.ok(panelScript.includes('activeEl !== elRuleHigh'))

    // 4. 添加自选模糊搜索与 IME 保护
    assert.ok(panelScript.includes('addComposing'))
    assert.ok(panelScript.includes('addDebounceTimer'))
    assert.ok(panelScript.includes('addSearchSeq'))
    assert.ok(panelScript.includes("window.orca.plugin.request('stock.search'"))

    // 5. 设置入口收口状态栏与异动开关，移除工具栏独立按钮并统一样式
    assert.equal(panelHtml.includes('id="btn-statusbar"'), false, '主工具栏应移除独立状态栏按钮')
    assert.equal(panelHtml.includes('id="btn-alerts"'), false, '主工具栏应移除独立异动按钮')
    assert.ok(panelHtml.includes('id="btn-settings"'))
    assert.ok(panelHtml.includes('aria-label="设置"'))
    assert.ok(panelHtml.includes('aria-haspopup="dialog"'))
    assert.ok(panelHtml.includes('aria-expanded="false"'))
    assert.ok(panelHtml.includes('id="settings-popover"'))
    assert.ok(panelHtml.includes('id="btn-settings-statusbar"'))
    assert.ok(panelHtml.includes('id="btn-settings-alerts"'))
    assert.ok(panelHtml.includes('id="btn-settings-manage-sb"'))
    assert.ok(panelHtml.includes('id="tab-alerts"'))
    assert.ok(panelHtml.includes('id="detail-alert-section"'))
    assert.ok(panelScript.includes("window.orca.plugin.request('settings.setShowStatusBar'"))
    assert.ok(panelScript.includes("window.orca.plugin.request('settings.setShowAlerts'"))
    assert.equal(panelHtml.includes('.icon-btn.toggle-off'), false, '不应残留置灰的 toggle-off 样式')
  })

  class MockClassList {
    private set = new Set<string>()
    add(...cls: string[]) {
      for (const c of cls) this.set.add(c)
    }
    remove(...cls: string[]) {
      for (const c of cls) this.set.delete(c)
    }
    toggle(c: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(c)) {
          this.set.delete(c)
          return false
        }
        this.set.add(c)
        return true
      }
      if (force) this.set.add(c)
      else this.set.delete(c)
      return force
    }
    contains(c: string) {
      return this.set.has(c)
    }
  }

  type SandboxListener = (ev: Record<string, unknown>) => unknown

  class MockElement {
    id: string
    className = ''
    classList = new MockClassList()
    style: Record<string, string> = { setProperty: () => {} } as unknown as Record<string, string>
    textContent = ''
    value = ''
    title = ''
    disabled = false
    selectionStart: number | null = 0
    selectionEnd: number | null = 0
    attrs = new Map<string, string>()
    listeners = new Map<string, SandboxListener[]>()
    innerHTMLWrites = 0
    private _innerHTML = ''
    onInnerHTMLSet?: (html: string) => void
    onFocus?: (el: MockElement) => void
    querySelectorImpl?: (sel: string) => MockElement | null
    querySelectorAllImpl?: (sel: string) => MockElement[]

    constructor(id = '') {
      this.id = id
      const styleObj: Record<string, unknown> = {}
      styleObj.setProperty = (k: string, v: string) => {
        styleObj[k] = v
      }
      this.style = styleObj as Record<string, string>
    }

    get innerHTML() {
      return this._innerHTML
    }

    set innerHTML(val: string) {
      this._innerHTML = String(val)
      this.innerHTMLWrites += 1
      this.onInnerHTMLSet?.(this._innerHTML)
    }

    getAttribute(k: string) {
      return this.attrs.get(k) ?? null
    }

    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v))
    }

    addEventListener(type: string, fn: SandboxListener) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }

    dispatch(type: string, ev: Record<string, unknown> = {}) {
      const list = this.listeners.get(type) ?? []
      for (const fn of list) {
        fn({ target: this, stopPropagation: () => {}, preventDefault: () => {}, ...ev })
      }
    }

    focus() {
      this.onFocus?.(this)
    }

    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }

    querySelector(sel: string): MockElement | null {
      return this.querySelectorImpl ? this.querySelectorImpl(sel) : null
    }

    querySelectorAll(sel: string): MockElement[] {
      return this.querySelectorAllImpl ? this.querySelectorAllImpl(sel) : []
    }

    closest(_sel: string): MockElement | null {
      return null
    }

    getContext() {
      return null
    }

    getBoundingClientRect() {
      return { width: 0, height: 0, left: 0, top: 0 }
    }
  }

  async function mountPanelSandbox(
    initialSnapshot: Record<string, unknown>,
    onRequest?: (method: string, input: unknown) => Promise<unknown> | unknown
  ) {
    const elements = new Map<string, MockElement>()
    const mockDoc = {
      documentElement: null as unknown as MockElement,
      body: null as unknown as MockElement,
      activeElement: null as MockElement | null,
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: (sel: string) => (sel === '.tab-btn' ? [tabAllBtn, tabThemesBtn, tabAlertsBtn] : [])
    }

    const createElement = (id = '') => {
      const el = new MockElement(id)
      el.onFocus = (target) => {
        mockDoc.activeElement = target
      }
      return el
    }
    mockDoc.documentElement = createElement()
    mockDoc.body = createElement()

    const getOrCreate = (id: string) => {
      let el = elements.get(id)
      if (!el) {
        el = createElement(id)
        elements.set(id, el)
      }
      return el
    }

    const staticIds = [
      'content',
      'search-input',
      'sort-select',
      'btn-mode',
      'btn-settings',
      'settings-anchor',
      'settings-popover',
      'btn-settings-statusbar',
      'btn-settings-alerts',
      'btn-settings-manage-sb',
      'btn-refresh',
      'btn-import',
      'btn-toggle-add',
      'sb-popover-backdrop',
      'sb-popover',
      'sb-popover-sub',
      'btn-sb-popover-close',
      'btn-sb-toggle-visible',
      'sb-section-title',
      'btn-sb-add-slot',
      'sb-current-list',
      'btn-sb-refresh',
      'btn-sb-mode',
      'add-bar',
      'add-code-input',
      'add-suggest-list',
      'btn-add-confirm',
      'toast',
      'status-meta',
      'count-all',
      'count-themes',
      'count-alerts',
      'detail-drawer',
      'detail-alert-section',
      'intraday-canvas',
      'chart-tooltip',
      'detail-name',
      'detail-code',
      'detail-price',
      'btn-detail-pin',
      'btn-detail-close',
      'detail-metrics',
      'rule-high',
      'rule-low',
      'rule-pct',
      'btn-rule-save',
      'btn-rule-clear',
      'detail-themes'
    ]
    for (const id of staticIds) getOrCreate(id)

    const tabAllBtn = createElement()
    tabAllBtn.setAttribute('data-tab', 'all')
    tabAllBtn.classList.add('active')
    const tabThemesBtn = createElement()
    tabThemesBtn.setAttribute('data-tab', 'themes')
    const tabAlertsBtn = getOrCreate('tab-alerts')
    tabAlertsBtn.setAttribute('data-tab', 'alerts')

    let mountedPicker: MockElement | null = null
    let mountedPickerSearch: MockElement | null = null
    let mountedPickerOptions: MockElement | null = null
    let mountedSbItems: MockElement[] = []

    const elSbCurrentList = getOrCreate('sb-current-list')
    elSbCurrentList.onInnerHTMLSet = (html) => {
      mountedSbItems = []
      const itemRegex = /data-sb-index="(\d+)"\s+data-sb-code="([^"]+)"/g
      let m: RegExpExecArray | null
      while ((m = itemRegex.exec(html)) !== null) {
        const item = createElement()
        item.setAttribute('data-sb-index', m[1])
        item.setAttribute('data-sb-code', m[2])
        const row = createElement()
        const info = createElement()
        const pct = createElement()
        item.querySelectorImpl = (sel) => {
          if (sel === '.sb-current-row') return row
          if (sel === '.sb-item-info') return info
          if (sel === '.sb-current-row > .pct') return pct
          return null
        }
        mountedSbItems.push(item)
      }

      const pickerMatch = html.match(/data-sb-picker-slot="(\d+)"\s+data-sb-picker-mode="(add|replace)"/)
      if (pickerMatch) {
        mountedPicker = createElement()
        mountedPicker.setAttribute('data-sb-picker-slot', pickerMatch[1])
        mountedPicker.setAttribute('data-sb-picker-mode', pickerMatch[2])
        mountedPickerSearch = createElement('sb-picker-search')
        mountedPickerOptions = createElement()
        const optMatch = html.match(/<div class="sb-picker-options">([\s\S]*?)<\/div>/)
        if (optMatch) {
          mountedPickerOptions.innerHTML = optMatch[1]
          mountedPickerOptions.innerHTMLWrites = 1
        }
        mountedPicker.querySelectorImpl = (sel) => (sel === '.sb-picker-options' ? mountedPickerOptions : null)
        elements.set('sb-picker-search', mountedPickerSearch)
      } else {
        mountedPicker = null
        mountedPickerSearch = null
        mountedPickerOptions = null
        elements.delete('sb-picker-search')
      }
    }
    elSbCurrentList.querySelectorImpl = (sel) => (sel === '.sb-slot-picker' ? mountedPicker : null)
    elSbCurrentList.querySelectorAllImpl = (sel) => (sel === '.sb-current-item[data-sb-code]' ? mountedSbItems : [])

    let mountedNewThemeInput: MockElement | null = null
    let mountedThemeCardsList: MockElement | null = null
    const elContent = getOrCreate('content')
    elContent.onInnerHTMLSet = (html) => {
      if (html.includes('id="new-theme-input"') && html.includes('id="theme-cards-list"')) {
        mountedNewThemeInput = createElement('new-theme-input')
        mountedThemeCardsList = createElement('theme-cards-list')
        const listMarker = '<div id="theme-cards-list">'
        const markerIdx = html.indexOf(listMarker)
        if (markerIdx !== -1 && html.endsWith('</div>')) {
          mountedThemeCardsList.innerHTML = html.slice(markerIdx + listMarker.length, -'</div>'.length)
          mountedThemeCardsList.innerHTMLWrites = 1
        }
        elements.set('new-theme-input', mountedNewThemeInput)
        elements.set('theme-cards-list', mountedThemeCardsList)
      } else {
        mountedNewThemeInput = null
        mountedThemeCardsList = null
        elements.delete('new-theme-input')
        elements.delete('theme-cards-list')
      }
    }
    elContent.querySelectorImpl = (sel) => {
      if (sel === '#new-theme-input') return mountedNewThemeInput
      if (sel === '#theme-cards-list') return mountedThemeCardsList
      return null
    }

    const pluginEventHandlers = new Map<string, (payload: unknown) => void>()
    const windowListeners = new Map<string, SandboxListener[]>()
    const mockWindow: Record<string, unknown> = {
      devicePixelRatio: 1,
      addEventListener: (type: string, fn: SandboxListener) => {
        const list = windowListeners.get(type) ?? []
        list.push(fn)
        windowListeners.set(type, list)
      },
      orca: {
        on: () => {},
        plugin: {
          on: (event: string, fn: (payload: unknown) => void) => {
            pluginEventHandlers.set(event, fn)
          },
          request: async (method: string, input?: unknown) => {
            if (onRequest) {
              const custom = await onRequest(method, input)
              if (custom !== undefined) return custom
            }
            if (method === 'stock.getSnapshot') return structuredClone(initialSnapshot)
            if (method === 'stock.intraday') return { code: 'sz300454', prevClose: 138.02, points: [], source: 'tencent' }
            if (method === 'stock.search') return { query: '', source: 'none', items: [] }
            return { ok: true, snapshot: structuredClone(initialSnapshot) }
          }
        }
      }
    }

    const dispatchWindow = (type: string, ev: Record<string, unknown> = {}) => {
      const list = windowListeners.get(type) ?? []
      for (const fn of list) {
        fn({ stopPropagation: () => {}, preventDefault: () => {}, ...ev })
      }
    }

    vm.runInNewContext(panelScript, {
      window: mockWindow,
      document: mockDoc,
      setTimeout,
      clearTimeout,
      Date,
      Map,
      Set,
      Array,
      Number,
      String,
      Boolean,
      Math,
      RegExp
    })

    await new Promise((r) => setTimeout(r, 10))

    return {
      mockDoc,
      getOrCreate,
      tabAllBtn,
      tabThemesBtn,
      tabAlertsBtn,
      elContent,
      elSbCurrentList,
      pluginEventHandlers,
      dispatchWindow,
      getMountedPickerSearch: () => mountedPickerSearch,
      getMountedPickerOptions: () => mountedPickerOptions,
      getMountedSbItems: () => mountedSbItems,
      getMountedNewThemeInput: () => mountedNewThemeInput,
      getMountedThemeCardsList: () => mountedThemeCardsList
    }
  }

  test('沙箱 DOM 回归：#sb-picker-search 拼音组字与 3 秒刷新不重建 DOM，#new-theme-input 与预警输入框不被重置', async () => {
    const initialSnapshot = {
      watchlist: ['sh688183', 'sz300454', 'sh588170'],
      statusBarCodes: ['sh688183', 'sz300454'],
      quotes: [
        {
          code: 'sh688183',
          name: '生益电子',
          price: 82.8,
          prevClose: 89.03,
          open: 91,
          high: 91,
          low: 82.28,
          change: -6.23,
          changePct: -7.0,
          volume: 165113,
          amount: 142690,
          turnover: 1.97,
          pe: 31.38,
          marketCap: 712.3,
          time: '20261209140000'
        },
        {
          code: 'sz300454',
          name: '深信服',
          price: 146.5,
          prevClose: 138.02,
          open: 139,
          high: 148,
          low: 138,
          change: 8.48,
          changePct: 6.14,
          volume: 191515,
          amount: 259883,
          turnover: 5.12,
          pe: 88.5,
          marketCap: 612,
          time: '20261209140000'
        },
        {
          code: 'sh588170',
          name: '科创半导体ETF华夏',
          price: 0.792,
          prevClose: 0.807,
          open: 0.821,
          high: 0.831,
          low: 0.789,
          change: -0.015,
          changePct: -1.86,
          volume: 1773945,
          amount: 1432470,
          turnover: 23.7,
          pe: null,
          marketCap: 592.7,
          time: '20261209140000'
        }
      ],
      themes: [{ id: 'ai-compute', name: 'AI算力', builtin: true }],
      stockThemes: { sh688183: ['ai-compute'] },
      themeStats: [
        {
          id: 'ai-compute',
          name: 'AI算力',
          builtin: true,
          codes: ['sh688183'],
          count: 1,
          avgChangePct: -7.0,
          upCount: 0,
          downCount: 1,
          leader: { code: 'sh688183', name: '生益电子', changePct: -7.0 }
        }
      ],
      alertRules: {
        sz300454: { targetHigh: 150, targetLow: 120, customChangePct: 5 },
        sh688183: { targetHigh: 95, targetLow: 75, customChangePct: 4 }
      },
      alerts: [],
      settings: { ...BASE_SETTINGS },
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    }

    const sandbox = await mountPanelSandbox(initialSnapshot)
    const {
      getOrCreate,
      tabThemesBtn,
      elContent,
      elSbCurrentList,
      pluginEventHandlers,
      getMountedPickerSearch,
      getMountedPickerOptions,
      getMountedSbItems,
      getMountedNewThemeInput,
      getMountedThemeCardsList
    } = sandbox

    // 场景 1：打开状态栏悬浮窗并点击槽位 0「切换」展开 #sb-picker-search
    pluginEventHandlers.get('statusbar.popover')?.({ open: true, sourceSlot: 0 })
    const replaceBtn = new MockElement()
    replaceBtn.setAttribute('data-sb-replace-slot', '0')
    elSbCurrentList.dispatch('click', {
      target: { closest: (sel: string) => (sel === '[data-sb-replace-slot]' ? replaceBtn : null) }
    })

    assert.ok(getMountedPickerSearch(), '展开切换后应挂载 #sb-picker-search')
    const searchNodeBefore = getMountedPickerSearch()!
    const listWritesAfterOpen = elSbCurrentList.innerHTMLWrites
    const optWritesAfterOpen = getMountedPickerOptions()!.innerHTMLWrites

    // 模拟拼音输入法组字过程：compositionstart -> input(isComposing: true)
    elSbCurrentList.dispatch('compositionstart', { target: searchNodeBefore })
    searchNodeBefore.value = "shen'xin'fu"
    elSbCurrentList.dispatch('input', { target: searchNodeBefore, isComposing: true })

    assert.equal(elSbCurrentList.innerHTMLWrites, listWritesAfterOpen, '拼音组字期间绝不重绘 elSbCurrentList')
    assert.equal(getMountedPickerOptions()!.innerHTMLWrites, optWritesAfterOpen, '拼音组字期间绝不刷新候选列表')

    // 模拟组字中途 3 秒 quotes.updated 推送到达
    const updatedQuotes = structuredClone(initialSnapshot.quotes)
    updatedQuotes[0].changePct = -5.25
    updatedQuotes[1].changePct = 7.88
    pluginEventHandlers.get('quotes.updated')?.({
      quotes: updatedQuotes,
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })

    assert.equal(elSbCurrentList.innerHTMLWrites, listWritesAfterOpen, '3 秒行情刷新绝不重建 elSbCurrentList.innerHTML')
    assert.equal(getMountedPickerSearch(), searchNodeBefore, '#sb-picker-search 节点实例应保持不变')
    assert.equal(getMountedSbItems()[0].querySelector('.sb-current-row > .pct')?.textContent, '-5.25%', '槽位行涨跌幅应原地更新')
    assert.equal(getMountedPickerOptions()!.innerHTMLWrites, optWritesAfterOpen, '组字期间 3 秒刷新不覆盖候选列表')

    // 模拟拼音上屏：compositionend
    searchNodeBefore.value = '深信服'
    elSbCurrentList.dispatch('compositionend', { target: searchNodeBefore })

    assert.equal(elSbCurrentList.innerHTMLWrites, listWritesAfterOpen, 'compositionend 仅局部更新候选列表，不重建外层列表')
    assert.equal(getMountedPickerSearch(), searchNodeBefore, 'compositionend 后 #sb-picker-search 节点不变')
    assert.ok(getMountedPickerOptions()!.innerHTML.includes('深信服'), '候选列表应包含匹配结果「深信服」')
    assert.equal(getMountedPickerOptions()!.innerHTML.includes('生益电子'), false, '候选列表应过滤掉不匹配股票')

    // 上屏完成后再次收到 3 秒 quotes.updated：仍原地更新，且刷新候选列表中的涨跌幅
    const updatedQuotes2 = structuredClone(updatedQuotes)
    updatedQuotes2[1].changePct = 8.12
    pluginEventHandlers.get('quotes.updated')?.({
      quotes: updatedQuotes2,
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })
    assert.equal(elSbCurrentList.innerHTMLWrites, listWritesAfterOpen, '非组字态 3 秒刷新依然走原地增量更新')
    assert.ok(getMountedPickerOptions()!.innerHTML.includes('+8.12%'), '候选列表应同步最新涨跌幅')

    // 场景 2：题材 Tab 复用工具栏，3 秒刷新不清空 #new-theme-input
    tabThemesBtn.dispatch('click')
    assert.ok(getMountedNewThemeInput(), '切换到题材 Tab 后应挂载 #new-theme-input')
    const themeInputBefore = getMountedNewThemeInput()!
    themeInputBefore.value = '商业航天'
    const contentWritesAfterThemes = elContent.innerHTMLWrites
    const cardsWritesBefore = getMountedThemeCardsList()!.innerHTMLWrites

    pluginEventHandlers.get('quotes.updated')?.({
      quotes: updatedQuotes2,
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })
    assert.equal(elContent.innerHTMLWrites, contentWritesAfterThemes, '题材 Tab 3 秒刷新不应重写 elContent.innerHTML')
    assert.equal(getMountedNewThemeInput(), themeInputBefore, '#new-theme-input 节点应保持复用')
    assert.equal(themeInputBefore.value, '商业航天', '正在输入的题材分组名不应被清空')
    assert.equal(getMountedThemeCardsList()!.innerHTMLWrites, cardsWritesBefore + 1, '仅刷新 #theme-cards-list')

    // 场景 3：详情抽屉预警规则输入框聚焦时不被 3 秒刷新覆盖，切换标的时正常同步
    const stockRowSz = new MockElement()
    stockRowSz.setAttribute('data-code', 'sz300454')
    elContent.dispatch('click', {
      target: { closest: () => stockRowSz }
    })
    const elRuleHigh = getOrCreate('rule-high')
    assert.equal(elRuleHigh.value, '150')
    elRuleHigh.focus()
    elRuleHigh.value = '168'

    pluginEventHandlers.get('quotes.updated')?.({
      quotes: updatedQuotes2,
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })
    assert.equal(elRuleHigh.value, '168', '聚焦输入目标价时 3 秒刷新不得覆盖用户输入')

    // 切换选中另一只股票时应同步为新标的规则
    const stockRowSh = new MockElement()
    stockRowSh.setAttribute('data-code', 'sh688183')
    elContent.dispatch('click', {
      target: { closest: () => stockRowSh }
    })
    assert.equal(elRuleHigh.value, '95', '切换个股后预警输入框应同步新标的规则')
  })

  test('沙箱 DOM 回归：题材 Tab 收到 quotes.updated 后实时刷新卡片汇总、龙一与强弱排序且不销毁 #new-theme-input', async () => {
    const initialQuotes = [
      {
        code: 'sh688183',
        name: '生益电子',
        price: 82.8,
        prevClose: 89.03,
        open: 91,
        high: 91,
        low: 82.28,
        change: -6.23,
        changePct: -7.0,
        volume: 165113,
        amount: 142690,
        turnover: 1.97,
        pe: 31.38,
        marketCap: 712.3,
        time: '20261210093500'
      },
      {
        code: 'sz300308',
        name: '中际旭创',
        price: 121.2,
        prevClose: 120.0,
        open: 120.5,
        high: 122.0,
        low: 119.5,
        change: 1.2,
        changePct: 1.0,
        volume: 500000,
        amount: 60000,
        turnover: 1.5,
        pe: 40.0,
        marketCap: 1500.0,
        time: '20261210093500'
      },
      {
        code: 'sz300454',
        name: '深信服',
        price: 146.5,
        prevClose: 138.02,
        open: 139,
        high: 148,
        low: 138,
        change: 8.48,
        changePct: 6.14,
        volume: 191515,
        amount: 259883,
        turnover: 5.12,
        pe: 88.5,
        marketCap: 612,
        time: '20261210093500'
      }
    ]
    const themes = [
      { id: 'ai-compute', name: 'AI算力/光模块', builtin: true },
      { id: 'software-fintech', name: '软件/AI应用/金融科技', builtin: true }
    ]
    const stockThemes0 = {
      sh688183: ['ai-compute'],
      sz300308: ['ai-compute']
    }
    const themeStats0 = computeThemeStats(
      themes,
      stockThemes0,
      ['sh688183', 'sz300308', 'sz300454'],
      initialQuotes
    )

    const sandbox = await mountPanelSandbox({
      watchlist: ['sh688183', 'sz300308', 'sz300454'],
      statusBarCodes: ['sh688183'],
      quotes: initialQuotes,
      themes,
      stockThemes: stockThemes0,
      themeStats: themeStats0,
      alertRules: {},
      alerts: [],
      settings: { ...BASE_SETTINGS },
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })

    const {
      getOrCreate,
      tabThemesBtn,
      elContent,
      pluginEventHandlers,
      getMountedNewThemeInput,
      getMountedThemeCardsList
    } = sandbox

    tabThemesBtn.dispatch('click')
    assert.ok(getMountedNewThemeInput(), '切换到题材 Tab 后应挂载 #new-theme-input')
    const inputBefore = getMountedNewThemeInput()!
    inputBefore.focus()
    inputBefore.value = '算力液冷'
    const contentWritesBefore = elContent.innerHTMLWrites
    const cardsListBefore = getMountedThemeCardsList()!
    const cardsWritesBefore = cardsListBefore.innerHTMLWrites

    assert.equal(getOrCreate('count-themes').textContent, '3')
    assert.ok(cardsListBefore.innerHTML.includes('龙一: 中际旭创 +1.00%'))
    assert.ok(cardsListBefore.innerHTML.includes('涨 1 / 跌 1'))
    assert.ok(cardsListBefore.innerHTML.includes('-3.00%'))

    // 模拟 3 秒行情轮询推送：补充了 sz300454 种子归属，且 AI算力反超软件板块
    const nextQuotes = structuredClone(initialQuotes)
    nextQuotes[0].changePct = 9.5
    nextQuotes[0].price = 97.49
    nextQuotes[1].changePct = 5.5
    nextQuotes[1].price = 126.6
    nextQuotes[2].changePct = -2.1
    nextQuotes[2].price = 135.12

    const nextStockThemes = {
      sh688183: ['ai-compute'],
      sz300308: ['ai-compute'],
      sz300454: ['software-fintech']
    }
    const nextThemeStats = computeThemeStats(
      themes,
      nextStockThemes,
      ['sh688183', 'sz300308', 'sz300454'],
      nextQuotes
    )

    pluginEventHandlers.get('quotes.updated')?.({
      quotes: nextQuotes,
      themeStats: nextThemeStats,
      stockThemes: nextStockThemes,
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })

    assert.equal(elContent.innerHTMLWrites, contentWritesBefore, 'quotes.updated 不应重建 elContent.innerHTML')
    assert.equal(getMountedNewThemeInput(), inputBefore, '#new-theme-input 节点实例应保持不变')
    assert.equal(sandbox.mockDoc.activeElement, inputBefore, '#new-theme-input 焦点不应丢失')
    assert.equal(inputBefore.value, '算力液冷', '输入中的分组名称不应被清空')
    assert.equal(cardsListBefore.innerHTMLWrites, cardsWritesBefore + 1, '仅局部刷新 #theme-cards-list')

    const updatedHtml = cardsListBefore.innerHTML
    assert.equal(getOrCreate('count-themes').textContent, '2', '题材计数 badge 应随最新 themeStats 更新')
    assert.ok(updatedHtml.includes('+7.50%'), '应更新题材平均涨跌幅')
    assert.ok(updatedHtml.includes('涨 2 / 跌 0'), '应更新题材涨跌家数')
    assert.ok(updatedHtml.includes('龙一: 生益电子 +9.50%'), '应更新题材龙一及涨跌幅')
    assert.ok(updatedHtml.includes('-2.10%'), '应更新软件题材平均涨跌幅')
    assert.ok(updatedHtml.includes('涨 0 / 跌 1'), '应更新软件题材涨跌家数')
    assert.ok(updatedHtml.includes('+9.50%'), '已展开的 ai-compute 子行应同步最新涨跌幅')
    assert.ok(
      updatedHtml.indexOf('data-theme-id="ai-compute"') < updatedHtml.indexOf('data-theme-id="software-fintech"'),
      '题材卡片顺序应随最新强弱排序刷新'
    )
  })

  test('沙箱 DOM 回归：+自选输入框支持 IME 防打断、3秒刷新不关闭候选、防抖模糊搜索、键盘导航与代码直输回车', async () => {
    const initialSnapshot = {
      watchlist: ['sh688183'],
      statusBarCodes: ['sh688183'],
      quotes: [
        {
          code: 'sh688183',
          name: '生益电子',
          price: 82.8,
          prevClose: 89.03,
          open: 91,
          high: 91,
          low: 82.28,
          change: -6.23,
          changePct: -7.0,
          volume: 165113,
          amount: 142690,
          turnover: 1.97,
          pe: 31.38,
          marketCap: 712.3,
          time: '20261215140000'
        }
      ],
      themes: [{ id: 'ai-compute', name: 'AI算力', builtin: true }],
      stockThemes: { sh688183: ['ai-compute'] },
      themeStats: [],
      alertRules: {},
      alerts: [],
      settings: { ...BASE_SETTINGS },
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    }

    const rpcCalls: Array<{ method: string; input: unknown }> = []
    let currentSnap = structuredClone(initialSnapshot)

    const sandbox = await mountPanelSandbox(initialSnapshot, async (method, input) => {
      rpcCalls.push({ method, input: structuredClone(input) })
      if (method === 'stock.search') {
        const q = String((input as { query?: string })?.query ?? '')
        if (q === '茅台') {
          return {
            query: q,
            source: 'tencent',
            items: [
              { code: 'sh600519', name: '贵州茅台', market: 'sh', typeLabel: 'A股', inWatchlist: false },
              { code: 'sh688183', name: '生益电子', market: 'sh', typeLabel: 'A股', inWatchlist: true }
            ]
          }
        }
        return { query: q, source: 'tencent', items: [] }
      }
      if (method === 'stock.add') {
        const raw = String((input as { code?: string })?.code ?? '')
        const normalized = raw === '300454' ? 'sz300454' : raw
        currentSnap = {
          ...currentSnap,
          watchlist: [normalized, ...currentSnap.watchlist]
        }
        return {
          ok: true,
          code: normalized,
          matchedName: normalized === 'sh600519' ? '贵州茅台' : '深信服',
          snapshot: structuredClone(currentSnap)
        }
      }
      return undefined
    })

    const { getOrCreate, pluginEventHandlers, mockDoc } = sandbox
    const btnToggleAdd = getOrCreate('btn-toggle-add')
    const elAddBar = getOrCreate('add-bar')
    const elAddInput = getOrCreate('add-code-input')
    const elAddSuggestList = getOrCreate('add-suggest-list')

    // 1. 点击「+自选」展开输入条并聚焦
    btnToggleAdd.dispatch('click')
    assert.equal(elAddBar.classList.contains('open'), true)
    assert.equal(mockDoc.activeElement, elAddInput)

    // 2. 中文 IME 拼音组字中不触发搜索请求，且 3 秒 quotes.updated 不打断输入或重置焦点
    elAddInput.dispatch('compositionstart')
    elAddInput.value = "mao'tai"
    elAddInput.dispatch('input', { isComposing: true })
    await new Promise((r) => setTimeout(r, 280))
    assert.equal(
      rpcCalls.some((c) => c.method === 'stock.search'),
      false,
      'IME 组字期间绝不能发送 stock.search'
    )

    pluginEventHandlers.get('quotes.updated')?.({
      quotes: initialSnapshot.quotes,
      themeStats: [],
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })
    assert.equal(elAddInput.value, "mao'tai", '3秒刷新不能清空组字中的输入内容')
    assert.equal(mockDoc.activeElement, elAddInput, '3秒刷新不能抢走输入框焦点')

    // 组字期间按 Enter 不能提交 stock.add
    elAddInput.dispatch('keydown', { key: 'Enter', isComposing: true })
    assert.equal(
      rpcCalls.some((c) => c.method === 'stock.add'),
      false,
      'IME 组字中按 Enter 不得误提交添加'
    )

    // 3. 上屏「茅台」触发防抖搜索并展示候选列表（含名称、代码、市场/类型标签与已在自选标记）
    elAddInput.value = '茅台'
    elAddInput.dispatch('compositionend')
    await new Promise((r) => setTimeout(r, 280))

    const searchCalls = rpcCalls.filter((c) => c.method === 'stock.search')
    assert.equal(searchCalls.length, 1)
    assert.deepEqual(searchCalls[0].input, { query: '茅台', limit: 10 })
    assert.equal(elAddSuggestList.classList.contains('open'), true)
    assert.ok(elAddSuggestList.innerHTML.includes('贵州茅台'))
    assert.ok(elAddSuggestList.innerHTML.includes('sh600519'))
    assert.ok(elAddSuggestList.innerHTML.includes('沪·A股'))
    assert.ok(elAddSuggestList.innerHTML.includes('已在自选'))

    // 4. 候选列表展开时收到 3 秒 quotes.updated，下拉列表不能关闭且输入不能丢失
    pluginEventHandlers.get('quotes.updated')?.({
      quotes: initialSnapshot.quotes,
      themeStats: [],
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    })
    assert.equal(elAddSuggestList.classList.contains('open'), true, '3秒刷新不应关闭搜索候选列表')
    assert.equal(elAddInput.value, '茅台')

    // 5. 键盘 ArrowDown / ArrowUp / Escape / Enter 操作
    elAddInput.dispatch('keydown', { key: 'ArrowDown' })
    assert.ok(elAddSuggestList.innerHTML.includes('data-add-index="1"'))
    assert.ok(elAddSuggestList.innerHTML.includes('aria-selected="true"'))

    elAddInput.dispatch('keydown', { key: 'ArrowUp' })
    // 按 Enter 选中第一项 sh600519 添加
    elAddInput.dispatch('keydown', { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 15))

    const addCallsAfterEnter = rpcCalls.filter((c) => c.method === 'stock.add')
    assert.equal(addCallsAfterEnter.length, 1)
    assert.deepEqual(addCallsAfterEnter[0].input, { code: 'sh600519' })
    assert.equal(elAddInput.value, '')
    assert.equal(elAddBar.classList.contains('open'), false)
    assert.equal(elAddSuggestList.classList.contains('open'), false)

    // 6. 保留原有「直接输入完整代码回车添加」快捷习惯（不等待防抖直接提交）
    btnToggleAdd.dispatch('click')
    elAddInput.value = '300454'
    elAddInput.dispatch('input', { isComposing: false })
    elAddInput.dispatch('keydown', { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 15))

    const addCallsAfterCode = rpcCalls.filter((c) => c.method === 'stock.add')
    assert.equal(addCallsAfterCode.length, 2)
    assert.deepEqual(addCallsAfterCode[1].input, { code: '300454' })
    assert.equal(elAddBar.classList.contains('open'), false)

    // 7. Escape 关闭下拉候选，鼠标点击候选直接添加
    btnToggleAdd.dispatch('click')
    elAddInput.value = '茅台'
    elAddInput.dispatch('input', { isComposing: false })
    await new Promise((r) => setTimeout(r, 280))
    assert.equal(elAddSuggestList.classList.contains('open'), true)

    elAddInput.dispatch('keydown', { key: 'Escape' })
    assert.equal(elAddSuggestList.classList.contains('open'), false, 'Escape 应先收起候选下拉列表')
    assert.equal(elAddBar.classList.contains('open'), true, '首次 Escape 应保留输入条继续编辑')

    // 再次输入触发候选并鼠标点击添加
    elAddInput.dispatch('input', { isComposing: false })
    await new Promise((r) => setTimeout(r, 280))
    assert.equal(elAddSuggestList.classList.contains('open'), true)
    const clickedItem = new MockElement()
    clickedItem.setAttribute('data-add-code', 'sh600519')
    clickedItem.setAttribute('data-add-name', '贵州茅台')
    clickedItem.setAttribute('data-add-in-watchlist', '0')
    elAddSuggestList.dispatch('click', {
      target: { closest: (sel: string) => (sel === '[data-add-code]' ? clickedItem : null) }
    })
    await new Promise((r) => setTimeout(r, 15))

    const addCallsAfterClick = rpcCalls.filter((c) => c.method === 'stock.add')
    assert.equal(addCallsAfterClick.length, 3)
    assert.deepEqual(addCallsAfterClick[2].input, { code: 'sh600519' })
    assert.equal(elAddBar.classList.contains('open'), false)
  })

  test('沙箱 DOM 回归：右侧设置浮窗展开/关闭（按钮、点外部、ESC）、状态栏与异动开关联动及关闭异动隐藏全部异动板块', async () => {
    const initialSnapshot = {
      watchlist: ['sh688183', 'sz300454'],
      statusBarCodes: ['sh688183'],
      quotes: [
        {
          code: 'sh688183',
          name: '生益电子',
          price: 82.8,
          prevClose: 89.03,
          open: 91,
          high: 91,
          low: 82.28,
          change: -6.23,
          changePct: -7.0,
          volume: 165113,
          amount: 142690,
          turnover: 1.97,
          pe: 31.38,
          marketCap: 712.3,
          time: '20261222134500'
        },
        {
          code: 'sz300454',
          name: '深信服',
          price: 146.5,
          prevClose: 138.02,
          open: 139,
          high: 148,
          low: 138,
          change: 8.48,
          changePct: 6.14,
          volume: 191515,
          amount: 259883,
          turnover: 5.12,
          pe: 88.5,
          marketCap: 612,
          time: '20261222134500'
        }
      ],
      themes: [{ id: 'ai-compute', name: 'AI算力', builtin: true }],
      stockThemes: { sh688183: ['ai-compute'] },
      themeStats: [],
      alertRules: {
        sz300454: { targetHigh: 150, targetLow: 120, customChangePct: 5 }
      },
      alerts: [
        {
          id: 'alert-1',
          code: 'sz300454',
          name: '深信服',
          kind: 'daily_change',
          ruleKey: 'sz300454:daily_up',
          title: '🚀 大涨异动：深信服 +6.14%',
          body: 'sz300454 现价 146.50，单日涨跌幅突破 ±5%',
          price: 146.5,
          changePct: 6.14,
          triggeredAt: Date.parse('2026-12-22T02:05:00Z')
        }
      ],
      settings: { ...BASE_SETTINGS, showStatusBar: true, showAlerts: true },
      lastUpdatedAt: Date.now(),
      isTradingHours: true,
      source: 'tencent',
      lastError: null
    }

    const rpcCalls: Array<{ method: string; input: unknown }> = []
    let currentSnap = structuredClone(initialSnapshot)

    const sandbox = await mountPanelSandbox(initialSnapshot, async (method, input) => {
      rpcCalls.push({ method, input: structuredClone(input) })
      if (method === 'settings.setShowStatusBar') {
        const showStatusBar = Boolean((input as { showStatusBar?: boolean })?.showStatusBar)
        currentSnap = {
          ...currentSnap,
          settings: { ...currentSnap.settings, showStatusBar }
        }
        return { ok: true, showStatusBar, snapshot: structuredClone(currentSnap) }
      }
      if (method === 'settings.setShowAlerts') {
        const showAlerts = Boolean((input as { showAlerts?: boolean })?.showAlerts)
        currentSnap = {
          ...currentSnap,
          settings: { ...currentSnap.settings, showAlerts }
        }
        return { ok: true, showAlerts, snapshot: structuredClone(currentSnap) }
      }
      return undefined
    })

    const { getOrCreate, tabAllBtn, tabAlertsBtn, elContent, pluginEventHandlers, dispatchWindow, mockDoc } = sandbox
    const btnSettings = getOrCreate('btn-settings')
    const settingsPopover = getOrCreate('settings-popover')
    const btnSettingsStatusBar = getOrCreate('btn-settings-statusbar')
    const btnSettingsAlerts = getOrCreate('btn-settings-alerts')
    const btnSettingsManageSb = getOrCreate('btn-settings-manage-sb')
    const sbPopover = getOrCreate('sb-popover')
    const btnSbToggleVisible = getOrCreate('btn-sb-toggle-visible')
    const detailAlertSection = getOrCreate('detail-alert-section')
    const elToast = getOrCreate('toast')

    // 1. 初始状态：设置浮窗收起，状态栏与异动开关均为开启态且样式状态一致
    assert.equal(settingsPopover.classList.contains('open'), false)
    assert.equal(btnSettings.classList.contains('active'), false)
    assert.equal(btnSettingsStatusBar.classList.contains('checked'), true)
    assert.equal(btnSettingsStatusBar.getAttribute('aria-checked'), 'true')
    assert.equal(btnSettingsAlerts.classList.contains('checked'), true)
    assert.equal(btnSettingsAlerts.getAttribute('aria-checked'), 'true')
    assert.equal(tabAlertsBtn.classList.contains('hidden'), false)
    assert.notEqual(tabAlertsBtn.style.display, 'none')
    assert.ok(elContent.innerHTML.includes('🔔'), '开启异动时已设预警的股票应显示 🔔 角标')

    // 2. 点击设置 icon 展开浮窗，再次点击收起
    btnSettings.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), true)
    assert.equal(btnSettings.classList.contains('active'), true)
    assert.equal(btnSettings.getAttribute('aria-expanded'), 'true')

    btnSettings.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), false)
    assert.equal(btnSettings.classList.contains('active'), false)
    assert.equal(btnSettings.getAttribute('aria-expanded'), 'false')

    // 3. 展开后点击浮窗内部不关闭，点击外部区域关闭
    btnSettings.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), true)
    dispatchWindow('click', {
      target: { closest: (sel: string) => (sel === '#settings-anchor' ? getOrCreate('settings-anchor') : null) }
    })
    assert.equal(settingsPopover.classList.contains('open'), true, '点击设置浮窗内部不应关闭浮窗')

    dispatchWindow('click', {
      target: { closest: () => null }
    })
    assert.equal(settingsPopover.classList.contains('open'), false, '点击浮窗外部应关闭设置浮窗')
    assert.equal(btnSettings.getAttribute('aria-expanded'), 'false')

    // 4. 展开后按 ESC 关闭浮窗并恢复焦点到设置按钮
    btnSettings.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), true)
    dispatchWindow('keydown', { key: 'Escape' })
    assert.equal(settingsPopover.classList.contains('open'), false, '按 ESC 应关闭设置浮窗')
    assert.equal(mockDoc.activeElement, btnSettings, '按 ESC 关闭设置浮窗后焦点应回到设置按钮')

    // 5. 在设置浮窗内切换「状态栏」开关：调用 settings.setShowStatusBar 并与状态栏悬浮窗开关同步
    btnSettings.dispatch('click')
    btnSettingsStatusBar.dispatch('click')
    await new Promise((r) => setTimeout(r, 15))

    const sbCalls = rpcCalls.filter((c) => c.method === 'settings.setShowStatusBar')
    assert.equal(sbCalls.length, 1)
    assert.deepEqual(sbCalls[0].input, { showStatusBar: false })
    assert.equal(btnSettingsStatusBar.classList.contains('checked'), false)
    assert.equal(btnSettingsStatusBar.getAttribute('aria-checked'), 'false')
    assert.ok(elToast.textContent.includes('隐藏底部状态栏'))

    // 点击「管理状态栏标的」：自动关闭设置浮窗并打开状态栏快捷操作浮窗，且开关状态一致
    btnSettingsManageSb.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), false)
    assert.equal(sbPopover.classList.contains('open'), true)
    assert.equal(btnSbToggleVisible.classList.contains('checked'), false)
    assert.equal(btnSbToggleVisible.getAttribute('aria-checked'), 'false')

    // 在状态栏快捷浮窗重新开启状态栏，设置浮窗内的开关也同步恢复
    btnSbToggleVisible.dispatch('click')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(btnSettingsStatusBar.classList.contains('checked'), true)
    assert.equal(btnSettingsStatusBar.getAttribute('aria-checked'), 'true')

    // 再次打开设置浮窗会自动关闭状态栏快捷浮窗，避免重叠
    btnSettings.dispatch('click')
    assert.equal(settingsPopover.classList.contains('open'), true)
    assert.equal(sbPopover.classList.contains('open'), false)

    // 收到状态栏点击事件 statusbar.popover 时也会自动关闭设置浮窗
    pluginEventHandlers.get('statusbar.popover')?.({ open: true, sourceSlot: 0 })
    assert.equal(settingsPopover.classList.contains('open'), false)
    assert.equal(sbPopover.classList.contains('open'), true)
    pluginEventHandlers.get('statusbar.popover')?.({ open: false, sourceSlot: null })

    // 6. 打开深信服详情抽屉并切到「异动」Tab，然后在设置浮窗内关闭「异动」开关
    const stockRowSz = new MockElement()
    stockRowSz.setAttribute('data-code', 'sz300454')
    elContent.dispatch('click', { target: { closest: () => stockRowSz } })
    assert.equal(detailAlertSection.classList.contains('hidden'), false)
    assert.notEqual(detailAlertSection.style.display, 'none')

    tabAlertsBtn.dispatch('click')
    assert.equal(tabAlertsBtn.classList.contains('active'), true)
    assert.ok(elContent.innerHTML.includes('今日异动共 1 条'))

    btnSettings.dispatch('click')
    btnSettingsAlerts.dispatch('click')
    await new Promise((r) => setTimeout(r, 15))

    const toggleCalls = rpcCalls.filter((c) => c.method === 'settings.setShowAlerts')
    assert.equal(toggleCalls.length, 1)
    assert.deepEqual(toggleCalls[0].input, { showAlerts: false })

    // 校验异动开关关闭、异动 Tab 隐藏、自动切回「全部」Tab、角标隐藏、详情抽屉预警区隐藏
    assert.equal(btnSettingsAlerts.classList.contains('checked'), false)
    assert.equal(btnSettingsAlerts.getAttribute('aria-checked'), 'false')
    assert.equal(tabAlertsBtn.classList.contains('hidden'), true)
    assert.equal(tabAlertsBtn.style.display, 'none')
    assert.equal(tabAlertsBtn.classList.contains('active'), false)
    assert.equal(tabAllBtn.classList.contains('active'), true, '关闭异动时应自动切回「全部」Tab')
    assert.equal(elContent.innerHTML.includes('今日异动'), false)
    assert.ok(elContent.innerHTML.includes('深信服'), '自动切回全部 Tab 后应展示股票列表')
    assert.equal(elContent.innerHTML.includes('🔔'), false, '关闭异动时股票列表不应显示 🔔 预警角标')
    assert.equal(detailAlertSection.classList.contains('hidden'), true)
    assert.equal(detailAlertSection.style.display, 'none')
    assert.ok(elToast.textContent.includes('关闭异动'))

    // 关闭状态下误触发点击异动 Tab 应被忽略，保持在全部 Tab
    tabAlertsBtn.dispatch('click')
    assert.equal(tabAllBtn.classList.contains('active'), true)
    assert.equal(tabAlertsBtn.classList.contains('active'), false)

    // 7. 再次在设置浮窗内开启「异动」开关：完整恢复显示与交互
    btnSettingsAlerts.dispatch('click')
    await new Promise((r) => setTimeout(r, 15))

    const toggleCalls2 = rpcCalls.filter((c) => c.method === 'settings.setShowAlerts')
    assert.equal(toggleCalls2.length, 2)
    assert.deepEqual(toggleCalls2[1].input, { showAlerts: true })

    assert.equal(btnSettingsAlerts.classList.contains('checked'), true)
    assert.equal(btnSettingsAlerts.getAttribute('aria-checked'), 'true')
    assert.equal(tabAlertsBtn.classList.contains('hidden'), false)
    assert.equal(tabAlertsBtn.style.display, '')
    assert.equal(detailAlertSection.classList.contains('hidden'), false)
    assert.equal(detailAlertSection.style.display, '')
    assert.ok(elContent.innerHTML.includes('🔔'), '重新开启异动后应恢复显示 🔔 角标')

    tabAlertsBtn.dispatch('click')
    assert.equal(tabAlertsBtn.classList.contains('active'), true)
    assert.ok(elContent.innerHTML.includes('今日异动共 1 条'))

    // 8. 模拟外部 state.changed 同步 showStatusBar: false 与 showAlerts: false
    const externalOffSnap = structuredClone(currentSnap)
    externalOffSnap.settings.showStatusBar = false
    externalOffSnap.settings.showAlerts = false
    pluginEventHandlers.get('state.changed')?.({ snapshot: externalOffSnap })
    assert.equal(btnSettingsStatusBar.classList.contains('checked'), false)
    assert.equal(btnSettingsStatusBar.getAttribute('aria-checked'), 'false')
    assert.equal(btnSettingsAlerts.classList.contains('checked'), false)
    assert.equal(btnSettingsAlerts.getAttribute('aria-checked'), 'false')
    assert.equal(tabAlertsBtn.classList.contains('hidden'), true)
    assert.equal(tabAllBtn.classList.contains('active'), true)
    assert.equal(detailAlertSection.classList.contains('hidden'), true)
    assert.equal(elContent.innerHTML.includes('🔔'), false)
  })
})
