/** What the band shows: one line, or null for nothing waiting (or no answer). */
export type Line = string | null

declare module 'claude-code' {
  interface PluginState {
    'hud-pending': {
      line: Line
    }
  }
}
