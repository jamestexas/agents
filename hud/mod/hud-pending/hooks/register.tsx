import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Line } from '../types'

// One line above the prompt from `hud loop pending --json`: what the HUD's
// loops hold for the operator, checked live by that command. Nothing when the
// list is empty or the command cannot answer. Local only: it runs the hud CLI
// on this machine and sends nothing anywhere.

const line = atom({ plugin: 'hud-pending', key: 'line' } as const, null as Line)

export const REFRESH_MS = 2 * 60_000
const RUN_TIMEOUT_MS = 90_000

type Item = { kind: 'awaiting' | 'held' | 'deadletter'; verdict: string | null; unverified: string | null; hold_kind?: string | null }
type Doc = { items: Item[] }

/** The band's words for a pending document, or null when nothing waits. */
export function summaryLine(doc: Doc): Line {
  const items = Array.isArray(doc?.items) ? doc.items : []
  if (items.length === 0) return null
  const parts: string[] = []
  const ready = items.filter(i => i.kind === 'awaiting')
  if (ready.length) {
    const verdicts = new Map<string, number>()
    for (const i of ready) if (i.verdict) verdicts.set(i.verdict, (verdicts.get(i.verdict) ?? 0) + 1)
    const noun = ready.every(i => i.verdict) ? (ready.length === 1 ? 'review' : 'reviews') : ready.length === 1 ? 'result' : 'results'
    const list = [...verdicts].sort(([a], [b]) => a.localeCompare(b)).map(([v, n]) => n + ' ' + v).join(', ')
    parts.push(ready.length + ' ' + noun + ' ready' + (list ? ': ' + list : ''))
  }
  // A team hold (someone else reviewed; it waits on a team of yours) is
  // listed by default too, and counted apart so it never reads as yours.
  const held = items.filter(i => i.kind === 'held' && (i.hold_kind ?? 'you') === 'you').length
  if (held) parts.push(held + ' held for you')
  const team = items.filter(i => i.kind === 'held' && i.hold_kind === 'team').length
  if (team) parts.push(team + ' held for your team')
  const other = items.filter(i => i.kind === 'held' && i.hold_kind && i.hold_kind !== 'you' && i.hold_kind !== 'team').length
  if (other) parts.push(other + ' held')
  const gaveUp = items.filter(i => i.kind === 'deadletter').length
  if (gaveUp) parts.push(gaveUp + ' gave up')
  const unchecked = items.filter(i => i.unverified).length
  if (unchecked) parts.push(unchecked + ' unchecked')
  return parts.join(' · ') + ' · hud loop pending'
}

let running = false

/** Asks the hud CLI and stores the line; any failure clears it rather than show a stale count. */
export async function refresh($: EngineInterface): Promise<void> {
  if (running) return
  running = true
  try {
    const r = await $.process.run(['hud', 'loop', 'pending', '--json'], { timeoutMs: RUN_TIMEOUT_MS })
    let next: Line = null
    if (r.exitCode === 0) {
      try {
        next = summaryLine(JSON.parse(r.stdout) as Doc)
      } catch {
        next = null
      }
    }
    await update($, line, () => next)
  } catch {
    // No hud on PATH, or it timed out: show nothing.
    await update($, line, () => null)
  } finally {
    running = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    void refresh($)
    $.clock.every(REFRESH_MS, async () => {
      await refresh($)
    })
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const text = await read($, line)
    if (e.props.hasSurvey || !text) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>{text}</Text>
      </Box>
    )
  })
}
