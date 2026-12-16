import { expect, test } from 'claude-code/testing'

import { summaryLine } from '../hooks/register.tsx'

const BAND = { plugin: 'hud-pending', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, columns: 80 } } as const

const awaiting = (verdict: string | null, unverified: string | null = null) => ({ kind: 'awaiting' as const, verdict, unverified })

test('summaryLine counts results by verdict, then holds and give-ups; nothing for an empty list', () => {
  expect(summaryLine({ items: [] })).toBe(null)
  expect(summaryLine({ items: [awaiting('REQUEST_CHANGES'), awaiting('APPROVE'), awaiting('REQUEST_CHANGES')] })).toBe('3 reviews ready: 1 APPROVE, 2 REQUEST_CHANGES · hud loop pending')
  expect(summaryLine({ items: [awaiting('APPROVE')] })).toBe('1 review ready: 1 APPROVE · hud loop pending')
  expect(summaryLine({ items: [awaiting(null), { kind: 'held', verdict: null, unverified: null }, { kind: 'deadletter', verdict: null, unverified: null }] })).toBe(
    '1 result ready · 1 held for you · 1 gave up · hud loop pending',
  )
  expect(summaryLine({ items: [awaiting('APPROVE', 'HTTP 502')] })).toBe('1 review ready: 1 APPROVE · 1 unchecked · hud loop pending')
})

test('summaryLine counts team holds apart from holds for you', () => {
  const held = (hold_kind: string) => ({ kind: 'held' as const, verdict: null, unverified: null, hold_kind })
  expect(summaryLine({ items: [held('you'), held('team'), held('team')] })).toBe('1 held for you · 2 held for your team · hud loop pending')
})

/** A hud CLI that answers `hud loop pending --json` with what `docs` holds now. */
function fakeHud(on: Parameters<Parameters<typeof test>[1]>[1], docs: { items: unknown[] }[], ran: string[][]) {
  on('process.run', ($, e) => {
    ran.push([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify(docs[0]), stderr: '' } }
  })
}

test('the band shows the count at session start, and clears once the list is empty on the next refresh', async ($, on) => {
  const ran: string[][] = []
  const docs = [{ items: [awaiting('APPROVE'), awaiting('REQUEST_CHANGES')] }]
  fakeHud(on, docs, ran)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // Each period of $.clock.every is a dispatch; its fn runs when the dispatch
  // resolves, so the test holds each one until it says the period is up.
  const periods: Array<() => void> = []
  const asked: number[] = []
  on('clock.every', (_, e) => {
    asked.push(e.ms)
    return new Promise<{ value: undefined }>(resolve => periods.push(() => resolve({ value: undefined })))
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(ran[0]).toEqual(['hud', 'loop', 'pending', '--json'])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /ready/ }))?.text).toBe('2 reviews ready: 1 APPROVE, 1 REQUEST_CHANGES · hud loop pending')
    await ui.unmount()
  }

  expect(asked[0]).toBe(2 * 60_000)
  docs[0] = { items: [] }
  periods.shift()?.()
  for (let i = 0; i < 20 && ran.length < 3; i++) await new Promise(r => setTimeout(r, 5))
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /ready/ })).toBe(undefined)
  await ui.unmount()
})

test('no hud CLI, or one that fails, shows nothing rather than a stale count', async ($, on) => {
  on('process.run', () => {
    throw new Error('spawn hud ENOENT')
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => new Promise<{ value: undefined }>(() => {}))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /hud loop pending/ })).toBe(undefined)
  await ui.unmount()
})
