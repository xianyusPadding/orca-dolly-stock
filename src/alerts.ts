import type { AlertKind, AlertRecord, PluginSettings, StockAlertRule, StockQuote } from './types'

interface PricePoint {
  ts: number
  price: number
  changePct: number
}

const FIVE_MINUTES_MS = 5 * 60 * 1000

/**
 * 计算单日涨跌停判定阈值（A 股规则近似）：
 * - ST / *ST -> 4.9%
 * - 科创板(sh688) / 创业板(sz300/sz301/sz302) -> 19.9%
 * - 北交所(bj) -> 29.8%
 * - 普通主板 -> 9.9%
 * - 指数/ETF 不按个股涨跌停规则触发
 */
function getLimitThreshold(quote: StockQuote): number | null {
  const c = quote.code
  if (
    c.startsWith('sh000') ||
    c.startsWith('sz399') ||
    c.startsWith('sh51') ||
    c.startsWith('sh56') ||
    c.startsWith('sh588') ||
    c.startsWith('sh589') ||
    c.startsWith('sz159')
  ) {
    return null
  }
  if (/ST/i.test(quote.name)) return 4.9
  if (c.startsWith('sh688') || c.startsWith('sz300') || c.startsWith('sz301') || c.startsWith('sz302')) {
    return 19.9
  }
  if (c.startsWith('bj')) return 29.8
  return 9.9
}

export function getShanghaiDateKey(nowMs: number = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(nowMs))
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970'
  const m = parts.find((p) => p.type === 'month')?.value ?? '01'
  const d = parts.find((p) => p.type === 'day')?.value ?? '01'
  return `${y}-${m}-${d}`
}

export interface PersistedCooldownState {
  dateKey: string
  /** ruleKey -> lastTriggeredAtMs */
  triggered: Record<string, number>
}

export class AlertEngine {
  private windows = new Map<string, PricePoint[]>()
  private cooldownDateKey: string
  private cooldowns = new Map<string, number>()
  private hasBaseline = false

  constructor(persisted?: PersistedCooldownState | null, nowMs: number = Date.now()) {
    const today = getShanghaiDateKey(nowMs)
    if (persisted && persisted.dateKey === today && persisted.triggered) {
      this.cooldownDateKey = today
      for (const [k, v] of Object.entries(persisted.triggered)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.cooldowns.set(k, v)
        }
      }
    } else {
      this.cooldownDateKey = today
    }
  }

  exportCooldownState(nowMs: number = Date.now()): PersistedCooldownState {
    this.ensureToday(nowMs)
    const triggered: Record<string, number> = {}
    for (const [k, v] of this.cooldowns.entries()) {
      triggered[k] = v
    }
    return { dateKey: this.cooldownDateKey, triggered }
  }

  private ensureToday(nowMs: number): void {
    const today = getShanghaiDateKey(nowMs)
    if (today !== this.cooldownDateKey) {
      this.cooldownDateKey = today
      this.cooldowns.clear()
      this.windows.clear()
      this.hasBaseline = false
    }
  }

  private canTrigger(ruleKey: string, nowMs: number, cooldownMin: number): boolean {
    const last = this.cooldowns.get(ruleKey)
    if (last === undefined) return true
    return nowMs - last >= cooldownMin * 60 * 1000
  }

  private markTriggered(ruleKey: string, nowMs: number): void {
    this.cooldowns.set(ruleKey, nowMs)
  }

  /**
   * 评估一批最新行情，返回新触发的异动记录（仅用于面板内静默记录）。
   * - 首次冷启动（baseline）仅记录价格窗口，不记录异动
   * - 非交易时段（allowAlerts = false）仅更新窗口，不记录异动
   */
  evaluate(
    quotes: readonly StockQuote[],
    settings: PluginSettings,
    customRules: Record<string, StockAlertRule>,
    options: { nowMs?: number; allowAlerts: boolean }
  ): AlertRecord[] {
    const nowMs = options.nowMs ?? Date.now()
    this.ensureToday(nowMs)

    const isFirstBatch = !this.hasBaseline
    this.hasBaseline = true

    const newAlerts: AlertRecord[] = []
    const cooldownMin = Math.max(1, settings.alertCooldownMin)

    for (const q of quotes) {
      if (q.price <= 0) continue

      // 维护 5 分钟滑动窗口
      let history = this.windows.get(q.code)
      if (!history) {
        history = []
        this.windows.set(q.code, history)
      }
      history.push({ ts: nowMs, price: q.price, changePct: q.changePct })
      while (history.length > 0 && nowMs - history[0].ts > FIVE_MINUTES_MS) {
        history.shift()
      }

      // 冷启动或非交易时段不记录异动
      if (isFirstBatch || !options.allowAlerts) {
        continue
      }

      const emit = (kind: AlertKind, suffix: string, title: string, body: string) => {
        const ruleKey = `${q.code}:${suffix}`
        if (!this.canTrigger(ruleKey, nowMs, cooldownMin)) return
        this.markTriggered(ruleKey, nowMs)
        newAlerts.push({
          id: `${nowMs}-${q.code}-${suffix}`,
          code: q.code,
          name: q.name,
          kind,
          ruleKey,
          title,
          body,
          price: q.price,
          changePct: q.changePct,
          triggeredAt: nowMs
        })
      }

      const pctStr = `${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}%`
      const rule = customRules[q.code]

      // 1. 单股自定义规则：目标价 / 止损价 / 自定义涨跌幅
      if (rule?.targetHigh != null && Number.isFinite(rule.targetHigh) && q.price >= rule.targetHigh) {
        emit(
          'target_high',
          `target_high_${rule.targetHigh}`,
          `🎯 ${q.name} 触及目标价 ${rule.targetHigh}`,
          `${q.code} 现价 ${q.price.toFixed(2)}（${pctStr}），已达到设定目标价 >= ${rule.targetHigh}`
        )
      }

      if (rule?.targetLow != null && Number.isFinite(rule.targetLow) && q.price <= rule.targetLow) {
        emit(
          'target_low',
          `target_low_${rule.targetLow}`,
          `🛑 ${q.name} 跌破止损价 ${rule.targetLow}`,
          `${q.code} 现价 ${q.price.toFixed(2)}（${pctStr}），已跌破设定止损价 <= ${rule.targetLow}`
        )
      }

      if (
        rule?.customChangePct != null &&
        Number.isFinite(rule.customChangePct) &&
        rule.customChangePct > 0 &&
        Math.abs(q.changePct) >= rule.customChangePct
      ) {
        const dir = q.changePct >= 0 ? 'up' : 'down'
        emit(
          'custom_change',
          `custom_pct_${dir}_${rule.customChangePct}`,
          `${q.changePct >= 0 ? '📈' : '📉'} ${q.name} 涨跌幅突破 ${pctStr}`,
          `${q.code} 现价 ${q.price.toFixed(2)}，触发自定义阈值 ±${rule.customChangePct}%`
        )
      }

      // 2. 全局涨跌停检测
      const limitThreshold = getLimitThreshold(q)
      if (limitThreshold !== null && Math.abs(q.changePct) >= limitThreshold) {
        const isUp = q.changePct >= 0
        emit(
          'limit_move',
          isUp ? 'limit_up' : 'limit_down',
          `${isUp ? '🔥 涨停异动' : '❄️ 跌停预警'}：${q.name} ${pctStr}`,
          `${q.code} 现价 ${q.price.toFixed(2)}，触发${isUp ? '涨停' : '跌停'}监控线（±${limitThreshold}%）`
        )
      } else if (Math.abs(q.changePct) >= settings.alertChangePct) {
        // 3. 全局单日涨跌幅异动
        const dir = q.changePct >= 0 ? 'up' : 'down'
        emit(
          'daily_change',
          `daily_${dir}`,
          `${q.changePct >= 0 ? '🚀 大涨异动' : '⚠️ 大跌异动'}：${q.name} ${pctStr}`,
          `${q.code} 现价 ${q.price.toFixed(2)}，单日涨跌幅突破 ±${settings.alertChangePct}%`
        )
      }

      // 4. 5 分钟急拉 / 急跌检测
      if (history.length >= 2) {
        const oldest = history[0]
        const deltaPct = q.changePct - oldest.changePct
        if (Math.abs(deltaPct) >= settings.alertSpikePct) {
          const isUp = deltaPct >= 0
          const deltaStr = `${isUp ? '+' : ''}${deltaPct.toFixed(2)}%`
          emit(
            'spike_5m',
            isUp ? 'spike_up' : 'spike_down',
            `${isUp ? '⚡ 5分钟急拉' : '⚡ 5分钟急跌'}：${q.name} (${deltaStr})`,
            `${q.code} 现价 ${q.price.toFixed(2)}（日内 ${pctStr}），5分钟内变动 ${deltaStr}`
          )
        }
      }
    }

    return newAlerts
  }
}
