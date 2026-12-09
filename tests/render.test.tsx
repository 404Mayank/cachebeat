// What is drawn: the prompt heart, the turn line, the desktop band, and commands typed over a running turn.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { cells, slotText, slotWidths, variant, VARIANTS } from '../hooks/animations'
import { IDLE } from '../hooks/scheduler'
import { DEFAULTS, glyphs, lookOf, normalize, spans } from '../hooks/settings'
import { BAND, bandTexts, BEAT, BLAST, call, cmd, cmdEchoed, draw, HINT, M, move, OPUS, row, set, SETTINGS_PANE, setup, stateNow, step, stored, SWITCH, TICK, turn, usage, WORKING } from './harness'

test('the heart rides the hint row as its dim tail: still while waiting, beating once armed', async ($: Engine, on: On) => {
  const { clock, tails } = await setup($, on)
  await draw($, HINT)
  expect(tails.at(-1)).toBeUndefined()
  await cmd($, 'on')
  await draw($, HINT)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`)
  await $.turn.complete(turn)
  await clock.advance(5 * TICK)
  await draw($, HINT)
  expect(BEAT.map(f => `${f} ×0`)).toContain(tails.at(-1))
})

test('the heart shows through a turn: still while a request is on its way or the turn is a conversation\'s first, beating once the turn goes quiet', async ($: Engine, on: On) => {
  const { clock, tails, reads } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.start({ text: 'hi', turnId: 't1' }) // the conversation's first turn: a beat would write what its next request won't read
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`)
  reads.push(usage(30_000, 14_000))
  await step($, 't1', 0)
  await clock.advance(10 * TICK)
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // its request has landed, and the first turn still waits for its end
  await $.turn.complete({ ...turn, turnId: 't1' })

  await $.turn.start({ text: 'run the tests', turnId: 't2' })
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // a request on its way
  reads.push(usage(20_000, 24_000)) // read short of the 44k cached: it sent the conversation anew
  await step($, 't2', 0)
  await clock.advance(10 * TICK)
  await draw($, WORKING)
  expect(tails.at(-1)).toBe(`${BEAT[0]} ×0`) // beats wait for the turn's next request
  reads.push(usage(44_000, 300))
  await step($, 't2', 1) // the tool ended and its request read what the last cached: a quiet stretch with its countdown armed
  const seen = new Set<string | undefined>()
  for (let i = 0; i < BEAT.length; i++) {
    await draw($, WORKING)
    seen.add(tails.at(-1))
    await clock.advance(TICK)
  }
  expect(seen.size).toBeGreaterThan(1)
  expect([...seen].every(t => BEAT.map(f => `${f} ×0`).includes(t!))).toBe(true)
})

test('off, no heart shows through a turn', async ($: Engine, on: On) => {
  const { tails } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  await draw($, WORKING)
  expect(tails.at(-1)).toBeUndefined()
})

test('a beat plays the blast in place of the heartbeat', async ($: Engine, on: On) => {
  const { clock, tails } = await setup($, on, { settings: { interval: 3 } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * M + 3 * TICK + TICK / 2)
  await draw($, HINT)
  expect(BLAST.map(f => `${f} ×1`)).toContain(tails.at(-1))
  await clock.advance(2000)
  await draw($, HINT)
  expect(BEAT.map(f => `${f} ×1`)).toContain(tails.at(-1))
})

test('the variant picks the frames; the count can hide; still when not animated', async ($: Engine, on: On) => {
  const { clock, tails, store } = await setup($, on, { settings: { variant: 'ecg', showCount: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(3 * TICK)
  await draw($, HINT)
  expect(variant('ecg').loop).toContain(tails.at(-1))
  store.set('settings', { ...DEFAULTS, variant: 'ecg', heartAnimate: false })
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await $.turn.complete(turn)
  await clock.advance(7 * TICK)
  await draw($, HINT)
  expect(tails.at(-1)).toBe(`${variant('ecg').loop[0]} ×0`)
})

test('a preset is drawn as hex, lit a lighter shade', () => {
  expect(spans('x', { ...lookOf(DEFAULTS, 'line'), color: 'red', effect: 'flash' }, 0, true)).toEqual([{ text: 'x', color: '#f1a09c', dim: false }])
})

test('on its own line the heart takes the color', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartPlacement: 'line', heartColor: 'claude' } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const ui = await $.ui.mount(HINT)
  const texts = await ui.findAll({ type: 'Text' })
  await ui.unmount()
  expect(texts[0]?.text).toBe('engine')
  expect(BEAT).toContain(texts[1]?.text)
  expect(texts[1]?.props).toMatchObject({ color: 'claude' })
  expect(texts[2]?.text).toBe(' ×0')
})

test('on the desktop the band keeps its line through a turn', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, showTokens: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  await step($, 't2', 0) // a request of the turn landed: the countdown is on, the turn running on a tool
  expect(await bandTexts($, true)).toEqual(['♡ next beat in 50m'])
})

test('a command typed over a running turn takes effect at once, and a toast gives its reply', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const reply = await cmdEchoed($, 'on')
  expect((await stateNow($)).session.enabled).toBe(true)
  expect(toasts).toEqual([`cachebeat: ${reply}`])
  await cmd($, '')
  expect(toasts.length).toBe(2) // every command of cachebeat's, not only the one that turns it on
  await $.turn.complete(turn)
  await cmd($, 'off')
  expect(toasts.length).toBe(2) // between turns the reply is drawn at once, and no toast repeats it
})

test('every form of the command typed over a running turn toasts its reply, a mistyped one too', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const forms = ['on', '30m', '30', 'now', 'banana', 'global 20', 'off', '']
  const replies: string[] = []
  for (const form of forms) replies.push((await cmdEchoed($, form))!)
  expect(toasts).toEqual(replies.map(r => `cachebeat: ${r}`))
  expect(replies).toContain('didn\'t understand "banana" · /cachebeat help lists the commands')
  expect(replies).toContain('30m → this session: on until 12:30 AM (30m), every 50m idle; counts from when the request on its way was sent') // what it understood first
})

test('the settings command typed over a running turn toasts nothing: the pane it opens holds toasts until it closes', async ($: Engine, on: On) => {
  const { toasts } = await setup($, on)
  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(await cmd($, 'settings')).toBe('settings opened')
  expect(await cmd($, 'config')).toBe('settings opened')
  expect(toasts).toEqual([])
})

test('on the desktop the band above the prompt carries the status line, and a beat logs no line', async ($: Engine, on: On) => {
  const { clock, logs, tails } = await setup($, on, { settings: { heartAnimate: false, lineAnimate: false, showTokens: false } })
  const band = async () => (await draw($, BAND('desktop'))).filter(t => t !== 'engine').join('').replace('\u00a0', ' ') // the space after the heart can't collapse
  expect(await draw($, BAND('terminal'))).toEqual(['engine']) // the terminal has the hint row and the status line
  await cmd($, 'on')
  await $.turn.complete(turn)
  // what's drawn besides (here the engine; on a desktop, perhaps another mod's band) stays
  expect(await bandTexts($)).toEqual(['♡ next beat in 50m']) // one glyph: one run of text, its space kept
  await draw($, { ...HINT, surface: 'desktop' } as never)
  expect(tails.at(-1)).toBe(undefined) // the desktop draws no tail: nothing is added there
  await clock.advance(IDLE)
  expect(logs.some(l => l.startsWith('♥ cache renewed'))).toBe(false)
  expect(await band()).toBe('♥ cache kept warm ×1 · next in 50m')
  await $.classic.PostModelSwitch(SWITCH)
  expect(await band()).toBe('♥ cache kept warm ×1 · waits for your next turn')
})

test('the status line\'s heart beats as one glyph by default, and its setting takes any animation or none', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await draw($, HINT) // the hint row starts the heart's clock
  const lead = async () => (await draw($, row('r1'))).filter(t => t !== 'engine').join('')
  const seen = new Set<string>()
  for (let i = 0; i < BEAT.length; i++) {
    seen.add((await lead()).split(' ')[0]!)
    await clock.advance(TICK)
  }
  expect(seen).toEqual(new Set(['♡', '♥'])) // one glyph, never wider
  // a wide animation on the desktop takes a cell per character, as the terminal's grid has it, with a
  // cell's margin before the words
  await set($, { settings: { statusHeart: 'classic' } })
  const texts = await bandTexts($) // what's drawn beside it stays with a wide animation too
  expect(texts.length).toBe(6) // Classic's five cells, then the words
  expect(texts.slice(0, 5).every(t => glyphs(t).length === 1)).toBe(true)
  expect(texts[5]).toBe('next beat in 50m') // a cell's margin before it, not a space
})

test('Claude sets what 0.7.0 added: auto, and what /model does', async ($: Engine, on: On) => {
  const { store } = await setup($, on, { settings: { interval: 30 } })
  expect(await set($, { settings: { interval: 'auto', onModelSwitch: 'warm' } })).toMatchObject({
    changed: ['settings.interval', 'settings.onModelSwitch'], session: { intervalMinutes: 50 },
  })
  expect([stored(store).interval, stored(store).onModelSwitch]).toEqual(['auto', 'warm'])
  expect((await call($, 'set', { settings: { onModelSwitch: 'later' } })).deny)
    .toBe('nothing changed: settings.onModelSwitch takes wait, warm, or null, not "later"')
  expect((await call($, 'set', { settings: { interval: 0 } })).deny).toBe('nothing changed: settings.interval takes auto, 1–55 minutes, or null, not 0')
  expect((await stateNow($)).session.intervalFrom).toBe('auto')
  await set($, { settings: { interval: 30 } })
  expect((await stateNow($)).session.intervalFrom).toBe('all folders')
})

test('on a proportional font a heart\'s slot is half again a cell, and line characters overlap into one line', () => {
  expect(slotWidths(variant('wave'))).toEqual([1.5, 1.5, 1.5, 1.5, 1.5])
  expect(slotWidths(variant('charge')).slice(0, 4)).toEqual([1.5, 0.6, 0.6, 1.5]) // its blast's hearts sit among the lines
  expect([slotText('━', 1.5), slotText('━', 0.6), slotText('♥', 1.5)]).toEqual(['━━━', '━', '♥']) // a line spans its slot
  expect(slotWidths(variant('beam')).slice(0, 5)).toEqual([0.6, 0.6, 0.6, 0.6, 0.6]) // lines alone: they touch
  expect(slotWidths(variant('classic'))[0]).toBe(1.5)
  expect(slotWidths(variant('ecg'))[1]).toBe(0.6) // a line character
  expect(slotWidths(variant('ecg')).at(-1)).toBe(1.5) // the heart at its end
  for (const x of VARIANTS) expect(slotWidths(x).length).toBe(cells(x.loop[0]!))
})

test('on the desktop the pane leaves the keys to the app: Tab goes anywhere, and a tab opens when pressed', async ($: Engine, on: On) => {
  const { logs } = await setup($, on)
  // where cachebeat itself tries to put the focus: the kit has none to move, so each try logs why
  const moved = () => logs.filter(l => l.startsWith('focus ')).map(l => l.split(':')[0]!.slice(6))
  await cmd($, 'settings')
  const ui = await $.ui.mount({ ...SETTINGS_PANE, surface: 'desktop' } as never)
  expect(await move($, 'tab:heart')).toEqual({})
  expect(await ui.find({ key: 'row:variant' })).toBe(undefined) // focus alone doesn't open the tab
  expect(await move($, 'row:interval')).toEqual({}) // Tab crosses from the tabs into the settings
  const before = moved().length // the pane opening landed it on the tabs
  await ui.press({ key: 'tab:heart' })
  expect(await ui.find({ key: 'row:variant' })).toBeDefined()
  expect(moved().slice(before)).toEqual([]) // the focus stays where the person put it
  await ui.press({ key: 'row:variant' }) // a list of choices opens: the focus lands in it
  expect(moved().slice(before)).toEqual(['opt'])
  await ui.press({ key: 'opt:1' }) // picked: back on the tab, the focus left alone
  expect(moved().slice(before)).toEqual(['opt'])
  expect(await ui.find({ key: 'row:variant' })).toBeDefined()
  expect((await ui.findAll({ type: 'Text' })).some(t => t.text === 'tab moves · enter or a click changes · 1-7 tabs · esc closes')).toBe(true)
  await ui.unmount()
})

test('switched to another model and back while idle, beats go on from the cache still warm', async ($: Engine, on: On) => {
  const { clock, forks, logs, switchTo } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  switchTo('claude-sonnet-5-5')
  await $.classic.PostModelSwitch(SWITCH)
  await clock.advance(2000)
  expect((await stateNow($)).session.paused).toBe('the model changed')
  switchTo(OPUS)
  await $.classic.PostModelSwitch({ ...SWITCH, from_model: 'claude-sonnet-5-5', to_model: OPUS })
  await clock.advance(2000)
  expect(logs.at(-1)).toBe('beats go on: back on the model the cache was warmed on')
  expect((await stateNow($)).session.paused).toBe(null)
  await clock.advance(IDLE)
  expect(forks).toEqual([IDLE]) // counted from the turn, which warmed it
})

test('a beat by hand works while beating is off, after a turn', async ($: Engine, on: On) => {
  const { forks } = await setup($, on)
  await $.turn.complete(turn)
  expect(await cmd($, 'now')).toBe('♥ cache renewed (90,000 read, 0 written)')
  expect(forks.length).toBe(1)
  expect(await cmd($, '')).toBe('off · cache warm, 1h left') // and it stays off
})

test('a refusal in the footer goes once the person moves on', async ($: Engine, on: On) => {
  await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '90' })
  const refusal = { type: 'Text', text: 'Beat after idle takes 1–55 minutes, not "90"' } as const
  expect(await ui.find(refusal)).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find(refusal)).toBe(undefined)
  await ui.unmount()
})

test('settings saved before the parts had their own look carry over to both, a part\'s own kept', () => {
  const old = { color: 'red', customColor: '#112233', effect: 'flow', animate: false, speed: 65, timing: 'linear', lineColor: 'cyan' }
  const s = normalize(old)
  expect([s.heartColor, s.heartHex, s.heartEffect, s.heartAnimate, s.heartSpeed, s.heartTiming]).toEqual(['red', '#112233', 'flow', false, 65, 'linear'])
  expect([s.lineColor, s.lineHex, s.lineEffect, s.lineAnimate, s.lineSpeed, s.lineTiming]).toEqual(['cyan', '#112233', 'flow', false, 65, 'linear'])
  expect('color' in s).toBe(false)
})

test('the prompt heart and the turn line each take their own color', async ($: Engine, on: On) => {
  await setup($, on, { settings: { heartPlacement: 'line', heartColor: 'claude', lineColor: 'red', heartAnimate: false, lineAnimate: false } })
  await cmd($, 'on')
  await $.turn.complete(turn)
  const ui = await $.ui.mount(row('r1'))
  expect((await ui.findAll({ type: 'Text' })).find(t => t.text?.includes('next beat'))?.props).toMatchObject({ color: '#e5534b' })
  await ui.unmount()
  const hint = await $.ui.mount(HINT)
  expect((await hint.findAll({ type: 'Text' })).find(t => t.props?.color)?.props).toMatchObject({ color: 'claude' })
  await hint.unmount()
})

test('r takes the focused setting back to its default; a custom value stays in its list', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  await cmd($, 'settings')
  const ui = await $.ui.mount(SETTINGS_PANE)
  await ui.press({ key: 'row:interval' })
  await ui.input({ key: 'custom', text: '35' })
  expect(stored(store).interval).toBe(35)
  await move($, 'row:interval')
  expect((await ui.find({ key: 'resetRow' }))?.text).toBe('back to auto') // the hotkey draws its own 'r: '
  await ui.press({ key: 'resetRow' })
  expect(stored(store).interval).toBe('auto')
  expect(await ui.find({ key: 'resetRow' })).toBe(undefined) // at its default: nothing to reset
  await ui.press({ key: 'row:interval' })
  expect((await ui.find({ key: 'custom' }))?.props).toMatchObject({ value: '35m' }) // kept, one Enter from back
  await ui.input({ key: 'custom', text: '35m' })
  expect(stored(store).interval).toBe(35)
  await ui.unmount()
})
