// `/cachebeat`'s grammar: help, status, the echo of what was understood, `until <time>`, and the set tool's names for it.
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { HELP } from '../hooks/commands'
import { clockText, nextClock, parseClock } from '../hooks/text'
import { parseSet, summary } from '../hooks/tools'
import { DEFAULTS } from '../hooks/settings'
import { call, cmd, cmdEchoed, M, set, setup, stateNow, stored, turn } from './harness'

test('parseClock takes 12-hour times with am or pm and 24-hour times with minutes, in any case and spacing', () => {
  expect(parseClock('5pm')).toEqual({ hour: 17, minute: 0 })
  expect(parseClock('5PM')).toEqual({ hour: 17, minute: 0 })
  expect(parseClock('5:30pm')).toEqual({ hour: 17, minute: 30 })
  expect(parseClock('5:30 pm')).toEqual({ hour: 17, minute: 30 })
  expect(parseClock(' 5:30  Pm ')).toEqual({ hour: 17, minute: 30 })
  expect(parseClock('9am')).toEqual({ hour: 9, minute: 0 })
  expect(parseClock('17:30')).toEqual({ hour: 17, minute: 30 })
  expect(parseClock('0:05')).toEqual({ hour: 0, minute: 5 })
  expect(parseClock('00:00')).toEqual({ hour: 0, minute: 0 })
  expect(parseClock('23:59')).toEqual({ hour: 23, minute: 59 })
})

test('parseClock reads 12am as midnight and 12pm as noon', () => {
  expect(parseClock('12am')).toEqual({ hour: 0, minute: 0 })
  expect(parseClock('12:30am')).toEqual({ hour: 0, minute: 30 })
  expect(parseClock('12pm')).toEqual({ hour: 12, minute: 0 })
  expect(parseClock('12:45 PM')).toEqual({ hour: 12, minute: 45 })
  expect(parseClock('1am')).toEqual({ hour: 1, minute: 0 })
})

test('parseClock refuses anything ambiguous or out of range', () => {
  for (const bad of ['5', '17', '5:7', '5:007', '25:00', '24:00', '17:60', '5:60pm', '13pm', '0am', '0:30am', '00pm', 'tomorrow', 'noon', '5 30', '5.30pm', '-5pm', '5pmm', '', 'pm', '5:30p', '5h']) {
    expect([bad, parseClock(bad)]).toEqual([bad, undefined])
  }
})

test('nextClock is today while the time is ahead, tomorrow once it has passed, by the local calendar', () => {
  const base = new Date(2026, 2, 7, 14, 20, 0, 0).getTime() // 2:20 PM local
  const later = nextClock({ hour: 17, minute: 0 }, base)
  expect([new Date(later).getDate(), new Date(later).getHours(), new Date(later).getMinutes()]).toEqual([7, 17, 0])
  const earlier = nextClock({ hour: 9, minute: 0 }, base)
  expect([new Date(earlier).getDate(), new Date(earlier).getHours()]).toEqual([8, 9])
  const same = nextClock({ hour: 14, minute: 20 }, base) // the very minute: past, so tomorrow
  expect(new Date(same).getDate()).toBe(8)
  const midnight = nextClock({ hour: 0, minute: 0 }, base)
  expect([new Date(midnight).getDate(), new Date(midnight).getHours()]).toEqual([8, 0])
  // across a daylight-saving change (wherever the host's zone has one, around March 8 and November 1), the clock time
  // still lands as asked, whatever the hours between
  for (const day of [7, 8, 31]) {
    const at = new Date(2026, day === 31 ? 9 : 2, day, 22, 0).getTime()
    const next = nextClock({ hour: 6, minute: 30 }, at)
    expect([new Date(next).getHours(), new Date(next).getMinutes()]).toEqual([6, 30])
    expect(next - at).toBeLessThan(10 * 60 * M)
  }
})

test('/cachebeat until <time> keeps the cache warm until then, said as the clock reads it', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  const now = clock.now()
  const at = nextClock({ hour: 17, minute: 0 }, now)
  const said = await cmdEchoed($, 'until 5pm')
  expect(said).toStartWith(`until 5pm → this session: on until ${clockText(at, now)} (`)
  expect((await stateNow($)).session.keepAliveMinutesLeft).toBe(Math.ceil((at - now) / M))
  expect(await cmd($, 'until 5:30 PM')).toStartWith(`this session: on until ${clockText(nextClock({ hour: 17, minute: 30 }, now), now)} (`)
})

test('/cachebeat until refuses a time it can\'t read, naming it, and one under five minutes away', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  expect(await cmdEchoed($, 'until 5')).toBe('nothing changed: didn\'t understand "5" as a time · /cachebeat until takes 5pm, 5:30pm, 5:30 pm or 17:30')
  expect(await cmdEchoed($, 'until tomorrow')).toBe('nothing changed: didn\'t understand "tomorrow" as a time · /cachebeat until takes 5pm, 5:30pm, 5:30 pm or 17:30')
  expect(await cmdEchoed($, 'until 25:00')).toContain('"25:00"')
  expect(await cmdEchoed($, 'until 5:7')).toContain('"5:7"')
  expect(await cmdEchoed($, 'until')).toBe('nothing changed: until needs a time · /cachebeat until takes 5pm, 5:30pm, 5:30 pm or 17:30')
  const soon = new Date(clock.now() + 3 * M)
  const typed = `${soon.getHours()}:${String(soon.getMinutes()).padStart(2, '0')}`
  expect(await cmdEchoed($, `until ${typed}`)).toBe(`nothing changed: ${clockText(nextClock(parseClock(typed)!, clock.now()), clock.now())} is under 5 minutes away`)
  expect((await stateNow($)).session.enabled).toBe(false)
})

test('a command\'s answer starts with the words it understood; status is the bare command; errors name the word', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmdEchoed($, '2h')).toStartWith('2h → this session: on until ')
  expect(await cmdEchoed($, 'Guard OFF')).toBe('guard off → this session: Cold guard off')
  expect(await cmdEchoed($, 'status')).toBe(await cmdEchoed($, ''))
  expect(await cmdEchoed($, 'foo')).toBe('didn\'t understand "foo" · /cachebeat help lists the commands')
  expect(await cmdEchoed($, 'on soon')).toBe('didn\'t understand "soon" · /cachebeat help lists the commands')
  expect(await cmdEchoed($, 'guard maybe')).toBe('didn\'t understand "maybe" · usage: /cachebeat guard on|off|reset · guard agents on|off|reset')
  expect(await cmdEchoed($, 'global sometimes')).toBe('didn\'t understand "sometimes" · usage: /cachebeat global on|off|<minutes>|auto')
  expect(await cmdEchoed($, 'local sometimes')).toBe('didn\'t understand "sometimes" · usage: /cachebeat local on|off|<minutes>|auto|reset')
})

test('/cachebeat help lists every word with an example, a line each', async ($: Engine, on: On) => {
  await setup($, on)
  expect(await cmdEchoed($, 'help')).toBe(HELP)
  for (const word of ['on | off', '2h', 'until 5pm', 'now', 'guard on | off', 'sending never', 'guard agents off', 'global 30', 'local', 'stats | settings', '(nothing), status']) expect(HELP).toContain(`\n  ${word}`)
  for (const line of HELP.split('\n')) expect([line, line.length <= 76]).toEqual([line, true]) // unwrapped beside the reply's own indent
})

test('global and local minutes set only the interval: a session that is off stays off', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect(await cmd($, 'global 30')).toBe('all folders: every 30m idle · this session: off')
  expect(stored(store).interval).toBe(30)
  expect((await stateNow($)).session.enabled).toBe(false)
  expect(await cmd($, 'local 20')).toContain('every 20m idle · this session: off')
  expect((await stateNow($)).session.enabled).toBe(false)
  expect(await cmd($, 'global on')).toBe('all folders: new sessions start on · this session: now on, every 20m idle') // on still applies here
})

test('set takes global and local as other names for settings and folder, and refuses both names at once', async ($: Engine, on: On) => {
  const { store } = await setup($, on)
  expect((await set($, { global: { interval: 25 } })).changed).toEqual(['settings.interval'])
  expect(stored(store).interval).toBe(25)
  await set($, { local: { interval: 15 } })
  expect((await stateNow($)).session.intervalMinutes).toBe(15)
  expect((await call($, 'set', { settings: { interval: 5 }, global: { interval: 6 } })).deny).toBe('nothing changed: global is another name for settings: give one of them')
  expect(parseSet({ local: null })).toEqual({ patch: {}, folder: null })
})

test('set takes session.keepAliveUntil, a time of day, as /cachebeat until does', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  const now = clock.now()
  const at = nextClock({ hour: 17, minute: 30 }, now)
  const r = await set($, { session: { keepAliveUntil: '5:30pm' } })
  expect(r.session.enabled).toBe(true)
  expect(r.session.keepAliveUntilLocal).toBe(clockText(at, now))
  expect(r.session.keepAliveMinutesLeft).toBe(Math.ceil((at - now) / M))
  expect((await call($, 'set', { session: { keepAliveUntil: '5' } })).deny).toBe('nothing changed: session.keepAliveUntil takes a time of day like 5pm, 5:30pm or 17:30, not "5"')
  expect((await call($, 'set', { session: { keepAliveUntil: '5pm', keepAliveMinutes: 30 } })).deny).toContain('give one')
  expect((await call($, 'set', { session: { keepAliveUntil: '5pm', enabled: false } })).deny).toContain("can't come with enabled: false")
  const change = parseSet({ session: { keepAliveUntil: '17:30' } })
  expect('error' in change ? change.error : summary(change, DEFAULTS, '~')).toBe(`this session on until ${new Date(2000, 0, 1, 17, 30).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)
})

test('the bare command stays as it was: on or off, then the cache', async ($: Engine, on: On) => {
  const { clock } = await setup($, on)
  await cmd($, 'on')
  await $.turn.complete(turn)
  await clock.advance(10 * M)
  expect(await cmdEchoed($, '')).toBe('on, every 50m idle · 0 beats · next beat in 40m · cache warm, 50m left')
})
