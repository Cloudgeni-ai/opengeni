/**
 * Stock literal color tokens as `[dark, light]`, mirroring `styles/tokens.css`
 * (a test keeps them in sync). A different value inherited from the host means
 * the host customized that token.
 */
export const STOCK_COLOR_TOKENS: Readonly<Record<string, readonly [string, string]>> = {
  "--og-color-bg": ["#141414", "#f7f7f7"],
  "--og-color-canvas": ["#0d0d0d", "#ffffff"],
  "--og-color-surface-1": ["#1a1a1a", "#ffffff"],
  "--og-color-surface-2": ["#232323", "#f2f2f2"],
  "--og-color-surface-3": ["#2c2c2c", "#e9e9e9"],
  "--og-color-selection": ["#303030", "#e6e6e6"],
  "--og-color-text-selection": ["#488ceb70", "#3884ff52"],
  "--og-color-border": ["#363636", "#e4e4e4"],
  "--og-color-border-strong": ["#4a4a4a", "#c9c9c9"],
  "--og-color-fg": ["#f5f5f5", "#171717"],
  "--og-color-fg-label": ["#e3e3e3", "#2e2e2e"],
  "--og-color-fg-muted": ["#a6a6a6", "#525252"],
  "--og-color-fg-subtle": ["#8c8c8c", "#6b6b6b"],
  "--og-color-accent": ["#c4c4c4", "#545454"],
  "--og-color-accent-strong": ["#dcdcdc", "#383838"],
  "--og-color-accent-deep": ["#d5d5d5", "#383838"],
  "--og-color-accent-fg": ["#171717", "#ffffff"],
  "--og-color-link": ["#8ab4f8", "#0b57d0"],
  "--og-color-primary": ["#f2f2f2", "#171717"],
  "--og-color-primary-fg": ["#171717", "#ffffff"],
  "--og-color-primary-border": ["#f2f2f2", "#171717"],
  "--og-color-switch-track": ["#3a3a3a", "#c9c9c9"],
  "--og-color-switch-thumb": ["#a6a6a6", "#ffffff"],
  "--og-color-status-queued": ["#8c8c8c", "#6b6b6b"],
  "--og-color-status-running": ["#d5bd72", "#716122"],
  "--og-color-status-idle": ["#83cbb0", "#237058"],
  "--og-color-status-waiting": ["#e9ab77", "#8c5524"],
  "--og-color-status-failed": ["oklch(0.77 0.12 22)", "oklch(0.5 0.19 22)"],
  "--og-color-status-cancelled": ["#8c8c8c", "#6b6b6b"],
  "--og-color-danger": ["oklch(0.76 0.13 22)", "oklch(0.52 0.2 22)"],
  "--og-color-danger-fill": ["oklch(0.52 0.16 22)", "oklch(0.5 0.19 22)"],
  "--og-color-danger-fg": ["#ffffff", "#ffffff"],
};
