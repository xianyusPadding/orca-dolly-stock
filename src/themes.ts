import type { StockQuote, ThemeGroup, ThemeGroupStats } from './types'

export const BUILTIN_THEMES: ThemeGroup[] = [
  { id: 'ai-compute', name: 'AI算力/光模块', builtin: true },
  { id: 'semiconductor', name: '半导体/芯片/存储', builtin: true },
  { id: 'robotics', name: '机器人/灵巧手', builtin: true },
  { id: 'new-energy', name: '新能源/电力', builtin: true },
  { id: 'defense-aero', name: '军工/航天/低空', builtin: true },
  { id: 'software-fintech', name: '软件/AI应用/金融科技', builtin: true },
  { id: 'pharma', name: '医药/创新药', builtin: true },
  { id: 'resources', name: '有色/化工/黄金', builtin: true },
  { id: 'etf-index', name: 'ETF/指数', builtin: true }
]

/**
 * 面向常见行业龙头与热门标的的内置题材种子映射（支持一只股票归属多个题材）
 */
const CODE_SEED_MAP: Record<string, string[]> = {
  // AI算力/光模块/PCB/液冷/服务器
  sh688183: ['ai-compute'], // 生益电子
  sh600183: ['ai-compute'], // 生益科技
  sz300502: ['ai-compute'], // 新易盛
  sz300308: ['ai-compute'], // 中际旭创
  sz300394: ['ai-compute'], // 天孚通信
  sz300570: ['ai-compute'], // 太辰光
  sz300548: ['ai-compute'], // 长芯博创
  sz300620: ['ai-compute'], // 光库科技
  sh688498: ['ai-compute', 'semiconductor'], // 源杰科技
  sh601869: ['ai-compute'], // 长飞光纤
  sh600487: ['ai-compute'], // 亨通光电
  sh600522: ['ai-compute', 'new-energy'], // 中天科技
  sz300476: ['ai-compute'], // 胜宏科技
  sz002463: ['ai-compute'], // 沪电股份
  sz002384: ['ai-compute'], // 东山精密
  sz002436: ['ai-compute', 'semiconductor'], // 兴森科技
  sz002636: ['ai-compute'], // 金安国纪
  sh603256: ['ai-compute'], // 宏和科技
  sz301526: ['ai-compute'], // 国际复材
  sz300395: ['ai-compute'], // 菲利华
  sz301217: ['ai-compute'], // 铜冠铜箔
  sz301377: ['ai-compute'], // 鼎泰高科
  sz301200: ['ai-compute'], // 大族数控
  sh601138: ['ai-compute'], // 工业富联
  sz000063: ['ai-compute'], // 中兴通讯
  sz301165: ['ai-compute'], // 锐捷网络
  sz002396: ['ai-compute'], // 星网锐捷
  sz300442: ['ai-compute'], // 润泽科技
  sz300857: ['ai-compute'], // 协创数据
  sz301396: ['ai-compute'], // 宏景科技
  sz300017: ['ai-compute'], // 网宿科技
  sz002837: ['ai-compute'], // 英维克
  sz300499: ['ai-compute'], // 高澜股份
  sz301018: ['ai-compute'], // 申菱环境
  sz300870: ['ai-compute'], // 欧陆通
  sz002364: ['ai-compute', 'new-energy'], // 中恒电气
  sz300153: ['ai-compute', 'new-energy'], // 科泰电源
  sz300602: ['ai-compute'], // 飞荣达
  sz300684: ['ai-compute'], // 中石科技
  sz300136: ['ai-compute'], // 信维通信
  sz002475: ['ai-compute'], // 立讯精密
  sz300638: ['ai-compute'], // 广和通
  sh603236: ['ai-compute'], // 移远通信
  sz301486: ['ai-compute'], // 致尚科技
  sz300757: ['ai-compute', 'semiconductor'], // 罗博特科
  sh603629: ['ai-compute'], // 利通电子
  sz002536: ['ai-compute'], // 飞龙股份

  // 半导体/芯片/存储/设备材料
  sh688256: ['semiconductor', 'ai-compute'], // 寒武纪
  sh688041: ['semiconductor', 'ai-compute'], // 海光信息
  sh688981: ['semiconductor'], // 中芯国际
  sh688347: ['semiconductor'], // 华虹宏力
  sh688012: ['semiconductor'], // 中微公司
  sz002371: ['semiconductor'], // 北方华创
  sh688072: ['semiconductor'], // 拓荆科技
  sh688120: ['semiconductor'], // 华海清科
  sz300604: ['semiconductor'], // 长川科技
  sh688008: ['semiconductor', 'ai-compute'], // 澜起科技
  sh603986: ['semiconductor'], // 兆易创新
  sz001309: ['semiconductor'], // 德明利
  sz301308: ['semiconductor'], // 江波龙
  sz300475: ['semiconductor'], // 香农芯创
  sh688825: ['semiconductor'], // 长鑫科技
  sz301666: ['semiconductor'], // 大普微-UW
  sh600584: ['semiconductor'], // 长电科技
  sz002156: ['semiconductor'], // 通富微电
  sh688820: ['semiconductor'], // 盛合晶微
  sh603893: ['semiconductor'], // 瑞芯微
  sz300458: ['semiconductor'], // 全志科技
  sz300223: ['semiconductor'], // 君正股份
  sz002049: ['semiconductor'], // 紫光国微
  sz300782: ['semiconductor'], // 卓胜微
  sz300456: ['semiconductor'], // 赛微电子
  sz300493: ['semiconductor'], // 润欣科技
  sz301536: ['semiconductor'], // 星宸科技
  sz300613: ['semiconductor'], // 富瀚微
  sz301095: ['semiconductor'], // 广立微
  sz300346: ['semiconductor'], // 南大光电
  sh603650: ['semiconductor'], // 彤程新材
  sz300655: ['semiconductor'], // 晶瑞电材
  sz300666: ['semiconductor'], // 江丰电子
  sz300054: ['semiconductor'], // 鼎龙股份
  sz002409: ['semiconductor'], // 雅克科技
  sh600206: ['semiconductor'], // 有研新材
  sz003031: ['semiconductor'], // 中瓷电子
  sh600330: ['semiconductor'], // 天通股份
  sz300408: ['semiconductor'], // 三环集团
  sz000636: ['semiconductor'], // 风华高科
  sh603773: ['semiconductor'], // 沃格光电
  sz300776: ['semiconductor'], // 帝尔激光
  sz301312: ['semiconductor'], // 智立方
  sh600895: ['semiconductor'], // 张江高科

  // 机器人/灵巧手/智驾执行器
  sz003021: ['robotics'], // 兆威机电
  sh688836: ['robotics'], // 宇树科技-W
  sz002050: ['robotics'], // 三花智控
  sh601689: ['robotics'], // 拓普集团
  sz002896: ['robotics'], // 中大力德
  sz300718: ['robotics'], // 长盛轴承
  sh600580: ['robotics'], // 卧龙电驱
  sh603728: ['robotics'], // 鸣志电器
  sh603662: ['robotics'], // 柯力传感
  sh603009: ['robotics'], // 北特科技
  sh603667: ['robotics'], // 五洲新春
  sz002472: ['robotics'], // 双环传动
  sz300503: ['robotics'], // 昊志机电
  sz002747: ['robotics'], // 埃斯顿
  sz300953: ['robotics'], // 震裕科技
  sz300115: ['robotics'], // 长盈精密
  sz300007: ['robotics'], // 汉威科技
  sh603119: ['robotics'], // 浙江荣泰
  sz000678: ['robotics'], // 襄阳轴承
  sz300083: ['robotics'], // 创世纪
  sz002347: ['robotics'], // 泰尔股份
  sz300328: ['robotics'], // 宜安科技
  sz301488: ['robotics'], // 豪恩汽电
  sz301529: ['robotics'], // 福赛科技
  sz300825: ['robotics'], // 阿尔特
  sz002957: ['robotics'], // 科瑞技术
  sz301128: ['robotics'], // 强瑞技术
  sh605488: ['robotics'], // 福莱新材
  sh688585: ['robotics'], // 上纬新材

  // 新能源/电力
  sz300274: ['new-energy'], // 阳光电源
  sh600900: ['new-energy'], // 长江电力
  sh603063: ['new-energy'], // 禾望电气
  sz300443: ['new-energy'], // 金雷股份
  sh600673: ['new-energy'], // 东阳光

  // 军工/航天/低空
  sz302132: ['defense-aero'], // 中航成飞
  sz001696: ['defense-aero'], // 宗申动力
  sz002085: ['defense-aero'], // 万丰奥威

  // 软件/AI应用/金融科技
  sz300624: ['software-fintech'], // 万兴科技
  sz300364: ['software-fintech'], // 中文在线
  sz300377: ['software-fintech'], // 赢时胜
  sz300033: ['software-fintech'], // 同花顺
  sz300085: ['software-fintech'], // 银之杰
  sz300803: ['software-fintech'], // 指南针
  sz300378: ['software-fintech'], // 鼎捷数智
  sz301171: ['software-fintech'], // 易点天下
  sz000681: ['software-fintech'], // 视觉中国
  sh603598: ['software-fintech'], // 引力传媒
  sh603533: ['software-fintech'], // 掌阅科技
  sh603859: ['software-fintech'], // 能科科技
  sz300454: ['software-fintech'], // 深信服
  sz002439: ['software-fintech'], // 启明星辰
  sz300209: ['software-fintech'], // 行云科技

  // 医药/创新药
  sh603259: ['pharma'], // 药明康德
  sz000710: ['pharma'], // 贝瑞基因

  // 有色/化工/黄金/资源
  sh601899: ['resources'], // 紫金矿业
  sh600362: ['resources'], // 江西铜业
  sz000878: ['resources'], // 云南铜业
  sz002155: ['resources'], // 湖南黄金
  sh600988: ['resources'], // 赤峰黄金
  sh601212: ['resources'], // 白银有色
  sz000807: ['resources'], // 云铝股份
  sz002428: ['resources'], // 云南锗业
  sh600309: ['resources'], // 万华化学
  sz002648: ['resources'], // 卫星化学
  sh600938: ['resources'], // 中国海油
  sz002353: ['resources'], // 杰瑞股份

  // ETF/指数
  sh000001: ['etf-index'],
  sz399001: ['etf-index'],
  sh000680: ['etf-index'],
  sh000688: ['etf-index'],
  sz399006: ['etf-index'],
  sh510300: ['etf-index'],
  sh588000: ['etf-index'],
  sh512480: ['etf-index', 'semiconductor'],
  sh588170: ['etf-index', 'semiconductor'],
  sh513310: ['etf-index', 'semiconductor'],
  sz159915: ['etf-index'],
  sh513520: ['etf-index'],
  sz159267: ['etf-index', 'defense-aero'],
  sh563530: ['etf-index', 'defense-aero'],
  sh513330: ['etf-index'],
  sz159530: ['etf-index', 'robotics'],
  sh560930: ['etf-index', 'new-energy'],
  sh515230: ['etf-index', 'software-fintech'],
  sh515050: ['etf-index', 'ai-compute'],
  sh515880: ['etf-index', 'ai-compute'],
  sh589720: ['etf-index', 'pharma'],
  sh517110: ['etf-index', 'pharma']
}

const NAME_KEYWORD_RULES: Array<{ themeId: string; pattern: RegExp }> = [
  { themeId: 'etf-index', pattern: /(ETF|指数|综指|创业板指|科创50)/i },
  { themeId: 'ai-compute', pattern: /(光模块|光纤|通信|算力|液冷|生益|旭创|易盛|天孚|太辰光|沪电|胜宏|富联)/ },
  { themeId: 'semiconductor', pattern: /(半导体|芯片|微电|硅|存储|光刻|晶圆|中芯|寒武纪|海光|华创|澜起|兆易)/ },
  { themeId: 'robotics', pattern: /(机器人|轴承|机电|电驱|传动|传感|智控|宇树|埃斯顿|鸣志)/ },
  { themeId: 'new-energy', pattern: /(电力|电源|新能源|光伏|风电|储能|电气)/ },
  { themeId: 'defense-aero', pattern: /(航天|卫星|航空|中航|军工|低空)/ },
  { themeId: 'software-fintech', pattern: /(软件|数智|网络|信息|科技|同花顺|金融|传媒|安全)/ },
  { themeId: 'pharma', pattern: /(药|生物|医疗|基因|康德)/ },
  { themeId: 'resources', pattern: /(黄金|铜业|矿业|有色|铝|化学|化工|海油|白银|锗)/ }
]

/**
 * 根据代码与名称为未分类股票生成首版智能预分组映射
 */
export function inferThemesForStock(code: string, name?: string): string[] {
  const normalized = code.toLowerCase()
  const seeded = CODE_SEED_MAP[normalized]
  if (seeded && seeded.length > 0) {
    return [...seeded]
  }

  const matched = new Set<string>()
  if (
    normalized.startsWith('sh51') ||
    normalized.startsWith('sh56') ||
    normalized.startsWith('sh588') ||
    normalized.startsWith('sh589') ||
    normalized.startsWith('sz159') ||
    normalized.startsWith('sh000') ||
    normalized.startsWith('sz399')
  ) {
    matched.add('etf-index')
  }

  if (name) {
    for (const rule of NAME_KEYWORD_RULES) {
      if (rule.pattern.test(name)) {
        matched.add(rule.themeId)
      }
    }
  }

  return Array.from(matched)
}

export function buildSeedThemeAssignments(
  codes: readonly string[],
  quotesMap: ReadonlyMap<string, StockQuote>,
  existing: Record<string, string[]> = {}
): Record<string, string[]> {
  const next: Record<string, string[]> = { ...existing }
  for (const code of codes) {
    if (next[code] && next[code].length > 0) continue
    const quote = quotesMap.get(code)
    const inferred = inferThemesForStock(code, quote?.name)
    if (inferred.length > 0) {
      next[code] = inferred
    }
  }
  return next
}

/**
 * 计算每个题材分组及「其他/未分组」的实时板块强弱统计
 */
export function computeThemeStats(
  themes: readonly ThemeGroup[],
  stockThemes: Record<string, string[]>,
  watchlist: readonly string[],
  quotes: readonly StockQuote[]
): ThemeGroupStats[] {
  const quoteMap = new Map<string, StockQuote>()
  for (const q of quotes) quoteMap.set(q.code, q)

  const themeMembers = new Map<string, string[]>()
  for (const t of themes) themeMembers.set(t.id, [])

  const ungrouped: string[] = []
  const validThemeIds = new Set(themes.map((t) => t.id))

  for (const code of watchlist) {
    const assigned = (stockThemes[code] ?? []).filter((id) => validThemeIds.has(id))
    if (assigned.length === 0) {
      ungrouped.push(code)
    } else {
      for (const tid of assigned) {
        themeMembers.get(tid)?.push(code)
      }
    }
  }

  const buildStat = (id: string, name: string, builtin: boolean, codes: string[]): ThemeGroupStats => {
    let sumPct = 0
    let pricedCount = 0
    let upCount = 0
    let downCount = 0
    let flatCount = 0
    let leader: ThemeGroupStats['leader'] = null

    for (const code of codes) {
      const q = quoteMap.get(code)
      if (!q) continue
      pricedCount++
      sumPct += q.changePct
      if (q.changePct > 0) upCount++
      else if (q.changePct < 0) downCount++
      else flatCount++

      if (!leader || q.changePct > leader.changePct) {
        leader = { code: q.code, name: q.name, changePct: q.changePct }
      }
    }

    return {
      id,
      name,
      builtin,
      count: codes.length,
      avgChangePct: pricedCount > 0 ? Number((sumPct / pricedCount).toFixed(2)) : 0,
      upCount,
      downCount,
      flatCount,
      leader,
      codes
    }
  }

  const stats: ThemeGroupStats[] = themes.map((t) =>
    buildStat(t.id, t.name, Boolean(t.builtin), themeMembers.get(t.id) ?? [])
  )

  if (ungrouped.length > 0) {
    stats.push(buildStat('__ungrouped__', '其他/未分组', true, ungrouped))
  }

  // 按平均涨跌幅降序排列（空分组沉底）
  stats.sort((a, b) => {
    if (a.count === 0 && b.count > 0) return 1
    if (b.count === 0 && a.count > 0) return -1
    return b.avgChangePct - a.avgChangePct
  })

  return stats
}
