import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LeekFundConfig } from './types'

export function getDefaultLeekFundSettingsPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA && env.APPDATA.trim() ? env.APPDATA.trim() : join(home, 'AppData', 'Roaming')
    return join(appData, 'Code', 'User', 'settings.json')
  }
  return join(home, '.config', 'Code', 'User', 'settings.json')
}

export const DEFAULT_LEEKFUND_SETTINGS_PATH = getDefaultLeekFundSettingsPath()

const WHITELISTED_KEYS = [
  'leek-fund.stocks',
  'leek-fund.statusBarStock',
  'leek-fund.interval',
  'leek-fund.stockSort',
  'leek-fund.riseColor',
  'leek-fund.fallColor'
] as const

/**
 * 规范化 A 股 / ETF / 指数代码：
 * - sh688183 / sz300454 / bj430047 -> 小写
 * - 6位纯数字：92 开头 -> bj，6/5/9 开头 -> sh，0/2/3/1 开头 -> sz，4/8 开头 -> bj
 */
export function normalizeStockCode(raw: string): string | null {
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

/**
 * 安全剥离 JSONC 注释（//、/* *\/）与尾逗号，不破坏字符串字面量。
 */
export function stripJsonc(raw: string): string {
  let out = ''
  let inString = false
  let escaped = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const next = raw[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ch
      }
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }

    out += ch
  }

  return out.replace(/,\s*([}\]])/g, '$1')
}

function dedupeCodes(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const code = normalizeStockCode(item)
    if (code && !seen.has(code)) {
      seen.add(code)
      result.push(code)
    }
  }
  return result
}

/**
 * 从原始 JSONC 文本中严格按白名单提取 LeekFund 配置。
 * 严禁读取、保留或透传 leek-fund.aiConfig 或任何密钥/token 字段。
 */
export function parseLeekFundSettingsText(rawText: string): LeekFundConfig {
  try {
    const parsed = JSON.parse(stripJsonc(rawText)) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        stocks: [],
        statusBarStock: [],
        sourceFound: true,
        error: 'settings.json 根节点不是有效对象'
      }
    }

    // 严格白名单提取，不访问也不复制其他任何键
    const picked: Partial<Record<(typeof WHITELISTED_KEYS)[number], unknown>> = {}
    for (const key of WHITELISTED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) {
        picked[key] = parsed[key]
      }
    }

    const stocks = dedupeCodes(picked['leek-fund.stocks'])
    const statusBarStock = dedupeCodes(picked['leek-fund.statusBarStock']).slice(0, 5)
    const interval =
      typeof picked['leek-fund.interval'] === 'number' && Number.isFinite(picked['leek-fund.interval'])
        ? Math.max(2000, Math.min(60000, Math.round(picked['leek-fund.interval'])))
        : undefined
    const stockSort =
      typeof picked['leek-fund.stockSort'] === 'number' && Number.isFinite(picked['leek-fund.stockSort'])
        ? picked['leek-fund.stockSort']
        : undefined
    const riseColor =
      typeof picked['leek-fund.riseColor'] === 'string' ? picked['leek-fund.riseColor'].trim() : undefined
    const fallColor =
      typeof picked['leek-fund.fallColor'] === 'string' ? picked['leek-fund.fallColor'].trim() : undefined

    return {
      stocks,
      statusBarStock,
      interval,
      stockSort,
      riseColor,
      fallColor,
      sourceFound: true
    }
  } catch (err) {
    return {
      stocks: [],
      statusBarStock: [],
      sourceFound: true,
      error: err instanceof Error ? err.message : '解析 settings.json 失败'
    }
  }
}

export function loadLeekFundConfig(settingsPath = DEFAULT_LEEKFUND_SETTINGS_PATH): LeekFundConfig {
  try {
    if (!existsSync(settingsPath)) {
      return {
        stocks: [],
        statusBarStock: [],
        sourceFound: false,
        error: `未找到配置文件：${settingsPath}`
      }
    }
    const raw = readFileSync(settingsPath, 'utf8')
    return parseLeekFundSettingsText(raw)
  } catch (err) {
    return {
      stocks: [],
      statusBarStock: [],
      sourceFound: false,
      error: err instanceof Error ? err.message : '读取 LeekFund 配置失败'
    }
  }
}
