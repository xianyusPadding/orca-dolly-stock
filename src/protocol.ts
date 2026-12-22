import type {
  AlertRecord,
  BoardSnapshot,
  ColorMode,
  IntradaySeries,
  QuoteSource,
  StockAlertRule,
  StockQuote,
  StockSearchResult,
  ThemeGroupStats
} from './types'

declare module 'orca' {
  interface PluginRequests {
    'stock.getSnapshot': {
      input?: undefined
      output: BoardSnapshot
    }
    'stock.refresh': {
      input?: undefined
      output: BoardSnapshot
    }
    'stock.search': {
      input: { query: string; limit?: number }
      output: StockSearchResult
    }
    'stock.add': {
      input: { code: string }
      output: { ok: boolean; code?: string; matchedName?: string; error?: string; snapshot: BoardSnapshot }
    }
    'stock.remove': {
      input: { code: string }
      output: { ok: boolean; snapshot: BoardSnapshot }
    }
    'stock.toggleStatusBar': {
      input: { code: string }
      output: { ok: boolean; pinned: boolean; error?: string; snapshot: BoardSnapshot }
    }
    'stock.intraday': {
      input: { code: string }
      output: IntradaySeries
    }
    'theme.save': {
      input: { id?: string; name: string }
      output: { ok: boolean; id?: string; error?: string; snapshot: BoardSnapshot }
    }
    'theme.delete': {
      input: { id: string }
      output: { ok: boolean; error?: string; snapshot: BoardSnapshot }
    }
    'theme.assign': {
      input: { code: string; themeIds: string[] }
      output: { ok: boolean; snapshot: BoardSnapshot }
    }
    'alert.setRule': {
      input: { code: string; rule: StockAlertRule | null }
      output: { ok: boolean; snapshot: BoardSnapshot }
    }
    'alert.clearLogs': {
      input?: undefined
      output: { ok: boolean; snapshot: BoardSnapshot }
    }
    'settings.setColorMode': {
      input: { colorMode: ColorMode }
      output: { ok: boolean; colorMode: ColorMode; snapshot: BoardSnapshot }
    }
    'settings.setShowStatusBar': {
      input: { showStatusBar: boolean }
      output: { ok: boolean; showStatusBar: boolean; snapshot: BoardSnapshot }
    }
    'settings.setShowAlerts': {
      input: { showAlerts: boolean }
      output: { ok: boolean; showAlerts: boolean; snapshot: BoardSnapshot }
    }
    'statusBar.switchSlot': {
      input?: { slotIndex?: number | null; code?: string }
      output: { ok: boolean; statusBarCodes: string[]; switchedTo?: string; error?: string; snapshot: BoardSnapshot }
    }
    'statusBar.reorder': {
      input: { codes: string[] }
      output: { ok: boolean; statusBarCodes: string[]; error?: string; snapshot: BoardSnapshot }
    }
    'leekfund.import': {
      input?: { path?: string }
      output: { ok: boolean; importedCount: number; statusBarCount: number; error?: string; snapshot: BoardSnapshot }
    }
  }

  interface PluginPanelEvents {
    'quotes.updated': {
      quotes: StockQuote[]
      themeStats: ThemeGroupStats[]
      stockThemes?: Record<string, string[]>
      lastUpdatedAt: number
      isTradingHours: boolean
      source: QuoteSource
      lastError: string | null
    }
    'alerts.triggered': {
      alerts: AlertRecord[]
    }
    'state.changed': {
      snapshot: BoardSnapshot
    }
    'statusbar.popover': {
      open: boolean
      sourceSlot: number | null
      sourceCode: string | null
    }
  }
}

export {}
