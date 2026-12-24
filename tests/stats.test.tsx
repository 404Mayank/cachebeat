// The Stats page and its counts.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { PANE } from '../hooks/pane'
import { STEP } from '../hooks/scheduler'
import { addTo, beatAdd, dayAgo, dayKey, emptyDay, factsFrom, keptAdd, signed, statsLines, statsText, stripOf } from '../hooks/stats'
import { CHAT, cmd, coldSetup, columns, day, hintOf, M, ok, on2, OPUS, setup, stateNow, STATS_PANE, statsTexts, step, stepped, submit, turn, usage } from './harness'

test('a beat adds to today: its tokens, and their weight by its model and the cache\'s lifetime', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, fork: [{ ...ok, usage: usage(90_000, 1_200) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  // the test model reads at a twentieth of an input token, a one-hour write at twice; its own 5 input tokens at one
  // each, and its 1 output token at five
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(0)]: day({ beats: 1, read: 90_000, wrote: 1_200, beatCost: 90_000 * 0.05 + 1_200 * 2 + 5 + 1 * 5 }) } })
})

test('a five-minute cache weighs a write at 1.25', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { env: { FORCE_PROMPT_CACHING_5M: '1' }, settings: { interval: 3 }, fork: [{ ...ok, usage: usage(0, 1_000) }] })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  expect((store.get('session:s1') as { stats: Record<string, { beatCost: number }> }).stats[dayKey(0)]!.beatCost).toBe(1_250 + 5 + 5)
})

test('a model the price table lacks is weighed by the common ratios, and the day says so', async ($: Engine, on: On) => {
  const { clock, store, switchTo } = await setup($, on, { settings: { interval: 3 } })
  switchTo('claude-future-9')
  await cmd($, 'on')
  await $.turn.complete({ ...turn, usage: { ...turn.usage, model: 'claude-future-9' } })
  await clock.advance(3 * M)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(0)]: day({ beats: 1, read: 90_000, beatCost: 9_000 + 5 + 5, common: true }) } })
})

test('a turn that comes back to a cache only beats kept warm is counted, with the re-cache it avoided', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M) // beats at 50m and 100m; the cache alone would have lapsed at 60m
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  const days = (store.get('session:s1') as { stats: Record<string, ReturnType<typeof emptyDay>> }).stats
  expect(days[dayKey(110 * M)]).toMatchObject({ beats: 2, kept: 1, avoided: 90_000 * (2 - 0.05) })
})

test("a kept turn's avoided write is weighed by its own write split: five-minute writes at 1.25, not the hour's 2", async ($: Engine, on: On) => {
  const { clock, store, reads } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M)
  reads.push({ ...usage(90_000, 0), ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 100 } as ReturnType<typeof usage>)
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  const days = (store.get('session:s1') as { stats: Record<string, ReturnType<typeof emptyDay>> }).stats
  expect(days[dayKey(110 * M)]).toMatchObject({ kept: 1, avoided: Math.round(90_000 * ((300 * 1.25 + 100 * 2) / 400 - 0.05)) })
  expect(keptAdd(OPUS, '1h', 1000, { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }).avoided).toBe(1_950) // nothing written: the lifetime's
})

test('a beat out of reach of what the last request cached is counted for what it paid, as no beat', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, { settings: { interval: 3 }, fork: [{ isAnswered: true, text: '.', usage: usage(32_000, 12_000) }] })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ ...turn, turnId: 't2' })
  await clock.advance(3 * M)
  expect(store.get('session:s1')).toMatchObject({ beats: 0, stats: { [dayKey(0)]: day({ beats: 0, read: 32_000, wrote: 12_000, beatCost: 32_000 * 0.05 + 12_000 * 2 + 5 + 5 }) } })
})

test('a beat set aside for a conversation change is counted for what it paid, as no beat', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on, {
    settings: { interval: 3 }, stored: { 'session:s2': { ...on2, beats: 5 } },
    during: async n => {
      if (n !== 1) return
      await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
      await $.classic.SessionStart(hintOf(3 * 3600, 's2'))
    },
  })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M + 1000)
  // in this session's record now (the Stats page adds every record): beats stays the resumed conversation's 5
  expect(store.get('session:s2')).toMatchObject({ beats: 5, stats: { [dayKey(0)]: day({ beats: 0, read: 90_000, beatCost: 4_510 }) } })
})

test('a turn the cache would have reached without the beats is not counted as kept', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(55 * M) // one beat at 50m; the cache had 5m left without it
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(55 * M)]: { beats: 1, kept: 0, avoided: 0 } } })
})

test('a turn that found the cache gone, though beats ran, is not counted as kept', async ($: Engine, on: On) => {
  const { clock, store, reads } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M)
  reads.push(usage(0, 90_000)) // it wrote the whole conversation
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(110 * M)]: { beats: 2, kept: 0 } } })
})

test('a later request of a turn is not a turn coming back', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(110 * M)
  await $.turn.start({ text: 'back', turnId: 't2' })
  await step($, 't2', 0)
  await step($, 't2', 1)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(110 * M)]: { kept: 1 } } })
})

test('a long turn with beats mid-turn is no turn coming back: only its first request counts', async ($: Engine, on: On) => {
  const { clock, store } = await setup($, on)
  await cmd($, 'on')
  await stepped($, 't1')
  await clock.advance(5 * M)
  await $.turn.start({ text: 'run it', turnId: 't2' })
  await step($, 't2', 0) // back inside the cache's lifetime: nothing kept
  await clock.advance(110 * M) // a tool runs on, and the quiet turn gets beats
  await step($, 't2', 1) // its next request, past a lifetime from the turn before
  const days = (store.get('session:s1') as { stats: Record<string, ReturnType<typeof emptyDay>> }).stats
  expect(days[dayKey(115 * M)]!.beats).toBeGreaterThan(0)
  expect(days[dayKey(115 * M)]).toMatchObject({ kept: 0, avoided: 0 })
})

test('the guard\'s counts are kept by day in the conversation\'s record, and state reads them from it', async ($: Engine, on: On) => {
  const { clock, store, answers } = await coldSetup($, on)
  answers.push('Send')
  await submit($)
  expect(store.get('session:s1')).toMatchObject({ stats: { [dayKey(clock.now())]: { held: 1, cold: 1, coldTokens: 184_000 } } })
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends, session.coldSendTokens]).toEqual([1, 1, 184_000])
})

test('a resumed conversation takes its counts back from its record', async ($: Engine, on: On) => {
  const stats = { [dayKey(0)]: day({ held: 3, cold: 2, coldTokens: 400_000, beats: 4 }) }
  const { start } = await setup($, on, { chat: CHAT, stored: { 'session:s1': { ...on2, beats: 4, stats } }, isStartLeft: true })
  await start()
  const { session } = await stateNow($)
  expect([session.coldGuardAsked, session.coldSends, session.coldSendTokens, session.beats]).toEqual([3, 2, 400_000, 4])
})

test('a /clear starts the conversation\'s counts again', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { stored: { 'session:s1': { ...on2, stats: { [dayKey(0)]: day({ held: 3 }) } } } })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.classic.SessionStart({ source: 'clear', session_id: 's3' } as never)
  expect((await stateNow($)).session.coldGuardAsked).toBe(0)
  expect(store.get('session:s3')).toMatchObject({ stats: {} })
})

test('addTo sums into today, drops the days past thirty, and leaves what it was given alone', () => {
  const now = Date.UTC(2026, 10, 23, 12)
  const old = { [dayAgo(now, 29)]: day({ beats: 1 }), [dayAgo(now, 30)]: day({ beats: 7 }) }
  const out = addTo(old, now, { beats: 2, beatCost: 10 })
  expect(Object.keys(out).sort()).toEqual([dayAgo(now, 29), dayKey(now)].sort())
  expect(out[dayKey(now)]).toMatchObject({ beats: 2, beatCost: 10 })
  expect(addTo(out, now, { beats: 1, common: true })[dayKey(now)]).toMatchObject({ beats: 3, common: true })
  expect(Object.keys(old)).toHaveLength(2) // not mutated
})

test('a net draws its sign: a plus, a real minus, or a bare zero; a day of beats is a block, none a dot', () => {
  expect([signed(1_200_000), signed(-30_000), signed(0), signed(0.4)]).toEqual(['+1.2M', '−30k', '0', '0'])
  expect(stripOf([0, 1, 4, 8])).toBe('·▁▄█')
  expect(stripOf([0, 0])).toBe('··')
})

test('the Stats page adds up every session\'s days, by span, and this session\'s own', async ($: Engine, on: On) => {
  const stored = {
    'session:other': { ...on2, stats: {
      [dayKey(0)]: day({ beats: 4, beatCost: 15_500, kept: 1, avoided: 170_000, held: 2, blocked: 1, cold: 1, coldTokens: 184_000 }),
      [dayAgo(0, 3)]: day({ beats: 10, beatCost: 50_000, kept: 2, avoided: 340_000 }),
      [dayAgo(0, 40)]: day({ beats: 99, beatCost: 9_000_000 }), // past thirty days: not counted
    } },
  }
  const { clock } = await setup($, on, { settings: { interval: 3 }, stored })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts[1]).toBe(`${' '.repeat(23)}        Today       7 days      30 days  This session`) // the last column one wider: two cells between 30 days and This session
  expect(columns(texts, 'Beats · cost')).toEqual(['5 · 20k', '15 · 70k', '15 · 70k', '1 · 5k'])
  expect(columns(texts, 'Kept warm · avoided')).toEqual(['1 · 170k', '3 · 510k', '3 · 510k', '0'])
  expect(columns(texts, 'Net')).toEqual(['+150k', '+440k', '+440k', '−5k']) // this session paid for a beat and had no turn back
  expect(columns(texts, 'Cold sends · re-cached')).toEqual(['1 · 184k', '1 · 184k', '1 · 184k', '0'])
  expect(columns(texts, 'Guard asked')).toEqual(['2 · 1', '2 · 1', '2 · 1', '0'])
  await ui.unmount()
})

test('the Stats page with no records at all is zeros, and no NaN', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts.join('\n')).not.toMatch(/NaN|undefined/)
  expect(columns(texts, 'Beats · cost')).toEqual(['0', '0', '0', '0'])
  expect(columns(texts, 'Net')).toEqual(['0', '0', '0', '0'])
  expect(texts.find(x => x.startsWith('Beats by day'))).toBe(`${'Beats by day'.padEnd(23)}${'·'.repeat(30)} 30 days ago → today`)
  await ui.unmount()
})

test('the Stats page shows what beats cost on a day whose only paid write was no beat of the count', () => {
  const f = factsFrom([], { [dayKey(0)]: day({ beats: 0, beatCost: 12_000 }) }, 0) // a beat that found the cache gone, or a new model's first
  const cost = statsLines(f).rows[0]!
  expect(cost).toContain('0 · 12k')
  expect(statsLines(f).rows[2]).toContain('−12k')
  expect(statsLines(factsFrom([], {}, 0)).rows[0]!.trim().split(/\s+/).slice(-4)).toEqual(['0', '0', '0', '0']) // nothing at all: 0
})

test('the Stats page says when a figure used the common rates', async ($: Engine, on: On) => {
  await setup($, on, { stored: { 'session:other': { ...on2, stats: { [dayKey(0)]: day({ beats: 1, beatCost: 100, common: true }) } } } })
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  expect((await statsTexts(ui)).some(x => x === "A model missing from the price table was weighed at a nearby model's rates or the common ones.")).toBe(true)
  await ui.unmount()
})

test('the Stats page fits 40 rows: eleven, one rule, and every line under the pane\'s 76 cells', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const texts = await statsTexts(ui)
  expect(texts).toHaveLength(10) // the rule, the header, five rows, the strip, the note, the footer: with the tab bar, eleven
  expect(texts.filter(x => /^─+$/.test(x))).toHaveLength(1)
  expect(Math.max(...texts.filter(x => !/^─+$/.test(x)).map(x => x.length))).toBeLessThanOrEqual(76)
  await ui.unmount()
})

test('/cachebeat stats opens Stats and answers a line; mid-turn, or from a remote client, no pane', async ($: Engine, on: On) => {
  const { opened } = await setup($, on)
  expect(await cmd($, 'stats')).toBe('30 days: 0 beats cost 0, 0 turns kept warm avoided 0, net 0 input tokens · this session 0')
  expect(statsText(factsFrom([], { [dayKey(0)]: day({ beats: 1, kept: 1 }) }, 0))).toContain('1 beat cost 0, 1 turn kept warm')
  expect(opened).toEqual([PANE])
  const ui = await $.ui.mount(STATS_PANE)
  expect((await statsTexts(ui)).some(x => x.startsWith('Kept warm · avoided'))).toBe(true)
  await ui.unmount()
  const r = await $.command.run({ command: 'cachebeat', args: 'stats', origin: { kind: 'bridge' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(r.text).toContain('30 days:')
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await cmd($, 'stats')
  expect(opened).toEqual([PANE]) // neither opened another
})

test('the Stats page reads the other sessions\' records when it opens, and then every ten minutes', async ($: Engine, on: On) => {
  const { clock, gets } = await setup($, on, { stored: { 'session:other': { ...on2, stats: {} }, 'session:more': { ...on2, stats: {} } } })
  const read = () => gets.filter(k => k.startsWith('session:')).length
  await cmd($, 'stats')
  const ui = await $.ui.mount(STATS_PANE)
  const first = read()
  expect(first).toBeGreaterThanOrEqual(2) // each other session, once
  await ui.redraw()
  await clock.advance(5 * STEP) // the page's own ticker redraws it each minute, from what it holds
  expect(read()).toBe(first)
  await clock.advance(6 * STEP) // ten minutes since it read them
  expect(read()).toBe(first + 2)
  await cmd($, 'stats') // asked again: read afresh
  await ui.redraw()
  expect(read()).toBe(first + 4)
  await ui.unmount()
})

test('/cachebeat stats reads the other sessions\' records afresh where no pane opens', async ($: Engine, on: On) => {
  const { gets } = await setup($, on, { stored: { 'session:other': { ...on2, stats: {} } } })
  const read = () => gets.filter(k => k === 'session:other').length
  const ask = () => $.command.run({ command: 'cachebeat', args: 'stats', origin: { kind: 'bridge' }, presentation: { isFullscreen: false, columns: 80 } })
  await ask()
  const first = read()
  await ask()
  expect(read()).toBe(first + 1)
})

test('a send on a cold cache is counted with the guard off, and under its size, and not said', async ($: Engine, on: On) => {
  const off = await coldSetup($, on, { settings: { coldGuard: false } })
  expect((await submit($)).drop).toBe(undefined)
  expect(off.questions).toEqual([])
  expect(off.store.get('session:s1')).toMatchObject({ stats: { [dayKey(off.clock.now())]: { cold: 1, coldTokens: 184_000, held: 0 } } })
  expect(off.logs.some(l => l.startsWith('sent on a cold cache'))).toBe(false)
})

test('a send on a cold cache under the guard\'s size is counted, not asked about, and not said', async ($: Engine, on: On) => {
  const small = await coldSetup($, on, { contextTokens: 15_000 })
  expect((await submit($)).drop).toBe(undefined)
  expect(small.questions).toEqual([])
  expect(small.store.get('session:s1')).toMatchObject({ stats: { [dayKey(small.clock.now())]: { cold: 1, coldTokens: 15_000, held: 0 } } })
  expect(small.logs.some(l => l.startsWith('sent on a cold cache'))).toBe(false)
})

test('a send on a warm cache is not a cold send, guard on or off', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { contextTokens: 184_000, settings: { coldGuard: false } })
  await $.turn.complete(turn)
  await submit($)
  expect((store.get('session:s1') as { stats?: unknown } | undefined)?.stats ?? {}).toEqual({})
})

test('a store that refuses the record costs the record and Stats, and no beat; it says so once', async ($: Engine, on: On) => {
  const { clock, forks, logs, fillStore } = await setup($, on, { settings: { interval: 3 } })
  fillStore()
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(7 * M) // beats at 3m and 6m
  expect(forks).toHaveLength(2)
  expect(logs.filter(l => l.includes("its store can't be written"))).toHaveLength(1)
  const { session } = await stateNow($)
  expect(session.beats).toBe(2)
})

test('a beat\'s cost and a kept turn\'s re-cache avoided are whole tokens', () => {
  expect(beatAdd('claude-opus-5-5', '5m', 90_001, 1, true).beatCost).toBe(4_501) // 4500.05 + 1.25
  expect(beatAdd(OPUS, '1h', 0, 0, false, { input: 3, output: 1_000 }).beatCost).toBe(5_003) // output at five input tokens
  expect(keptAdd('claude-opus-5-5', '1h', 3).avoided).toBe(6) // 3 × 1.95
})
