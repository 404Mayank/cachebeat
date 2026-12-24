import type { Elements, RenderElement } from 'claude-code'
import type { BeatSettings, Mine, PanePage } from '../types'
import { previewFrame, statusFrame, variant } from './animations'
import type { AgentGuard, Preview, Row, Span, Value } from './settings'
import { AGENT_KEYS, DEFAULTS, HEX_OF, PAGES, READ_ONLY, SESSION_HELP, TABS, isFlip, isHex, isLit, lookOf, rowOf, secondsText, shown, spans, tokens } from './settings'
import { STATUS_NOTE, statusRows } from './status'
import type { StatusFacts } from './status'
import { statsLines } from './stats'
import type { StatsFacts } from './stats'

export const PANE = 'cachebeat-settings'

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button' | 'Input'>
export type Actions = {
  set: (patch: Partial<BeatSettings>) => void
  tab: (id: string) => void
  at: (key: string) => void // a press lands the focus on what was pressed (a click on a row from the tabs)
  open: (key: keyof BeatSettings) => void
  pick: (key: keyof BeatSettings, value: Value) => void
  back: () => void
  toggleSession: () => void
  keep: (minutes: number) => void // keeps this session warm that long from now, as /cachebeat 2h does
  beatNow: () => void
  reset: () => void
  refuse: (text: string) => void // a typed value the setting doesn't take: says why in the footer
  resetRow: (key: keyof BeatSettings) => void // one setting back to its default; one of this folder's own dropped
  dropKeep: () => void // this session's keep-alive time dropped: it beats with no time limit
  dropMine: (key: keyof Mine) => void // one of the settings this session has for itself alone dropped: it follows the setting
  toggleFolder: () => void // menu changes save for this folder alone, or all folders
}
/** What the pane draws from, besides the settings. */
export type View = {
  page: PanePage
  tick: number
  focus: string
  columns: number
  status: StatusFacts | null // what the Status tab draws, read when it is on show
  stats: StatsFacts | null // and the Stats tab
  isOn: boolean // this session beats
  keepUntil: string | null // when this session's keep-alive time is up, as the clock reads it (/cachebeat 2h); null: no time limit
  guard: boolean | null // this session's own Cold guard (/cachebeat guard on|off), over the setting; null: none
  mine: Mine // what else the person set for this session alone (/cachebeat guard agents, sending), over the settings
  autoMinutes: number // what `auto` beats at for this session's cache
  autoContinue: number | null // Claude Code's question auto-continue, in ms; null: it doesn't auto-continue
  isTerminal: boolean // the terminal's keys walk the pane; a desktop's Tab and clicks move its own focus
  notice: string // the last action's outcome, shown in the footer
  isResetArmed: boolean
  customs: Partial<Record<keyof BeatSettings, Value>> // the custom value each setting last took, kept past a preset
  own: Partial<BeatSettings> // the settings this folder has of its own
  path: string // this folder, cut to fit
  agents: AgentGuard // the guard's settings as agents' messages go by them, where the menu saves: Claude's changes don't loosen those
  editsFolder: boolean // the menu shows and saves this folder's own settings; else all folders'
  allFolders: BeatSettings // the settings for all folders, which a folder's own setting goes back to
  isFocused: boolean // the pane holds the keyboard; else typing went to the prompt, and the keys don't reach it
  isCovered?: boolean // a dialog or a survey has the keys: the pane asks for them back once it's gone
  bodyRows: number // the rows the pane's window may show
  offset: number // the first row it shows
}

const LABEL = 22
/** The Status page's label column: its longest label (`Last message`, `This session`) and two cells. */
export const STATUS_LABEL = 14

/** What the pane's buttons do, for the help line while one is focused. */
const BUTTON_HELP: Record<string, string> = {
  beatNow: 'Beats now, and counts the next from there. With beating off, beats once.',
  reset: 'Puts every setting back to its default; press twice.',
  'act:toggle': 'Turns beating on or off for this session, with no time limit.',
  'keep:30': 'Keeps this session warm for 30 minutes from now, then turns it off.',
  'keep:60': 'Keeps this session warm for an hour from now, then turns it off.',
  'keep:120': 'Keeps this session warm for 2 hours from now, then turns it off.',
  'keep:240': 'Keeps this session warm for 4 hours from now, then turns it off.',
}

/** The Status page's actions, in the order the arrows walk them: on or off, a keep-alive time, a beat. */
export const STATUS_ACTIONS = ['act:toggle', 'keep:30', 'keep:60', 'keep:120', 'keep:240', 'beatNow']
const KEEPS: [number, string][] = [[30, '30m'], [60, '1h'], [120, '2h'], [240, '4h']]

/** Beside a guard setting Claude loosened: agents' messages keep to what the person had. */
const TYPED = ' for your messages'

/**
 * A row as one line of `columns` cells: the label, then the value cut with an ellipsis where it would wrap, `more` (the
 * ` ›` of a row that opens a list) kept at its end. A cell is left for the focus mark.
 */
export function fit(label: string, value: string, more: string, columns: number) {
  const start = label.length < LABEL ? label.padEnd(LABEL) : `${label}  ` // a label past its column keeps two cells from its value
  const room = columns - 1 - start.length - more.length
  const shownValue = value.length <= room ? value : room <= 1 ? '…' : `${value.slice(0, room - 1)}…`
  return `${start}${shownValue}${more}`
}

/** Rows a text takes at `columns` cells, wrapped. */
const rowsOf = (text: string, columns: number) => text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / Math.max(1, columns))), 0)

/** Rows the tab bar takes: each tab is drawn `N: Title`, a cell between them, wrapping at the pane's edge. */
const barRows = (columns: number) => {
  let rows = 1
  let at = 0
  PAGES.forEach((t, i) => {
    const w = `${i + 1}: ${t.title}`.length
    if (at > 0 && at + 1 + w > columns) {
      rows++
      at = 0
    }
    at += (at > 0 ? 1 : 0) + w
  })
  return rows
}

/**
 * The footer: the keys that work here. Where the pane has lost the keyboard (the person typed in the prompt), it says how
 * to give it back, as its keys would otherwise read as working; while a dialog holds it, that the pane will ask for it.
 */
function footer(v: View, where: 'bar' | 'tab' | 'page' | 'picker') {
  const keys = `1-${PAGES.length}`
  if (!v.isTerminal) return where === 'picker' ? 'enter or a click picks · esc back' : `tab moves · enter or a click changes · ${keys} tabs · esc closes`
  if (!v.isFocused) return v.isCovered ? 'the menu takes the keys back after the dialog' : 'click a tab or /cachebeat settings to use the menu'
  if (where === 'picker') return '↑↓ move · enter picks · ← or esc back'
  if (where === 'bar') return `←→ tabs · ↓ in · ${keys} · esc closes`
  if (where === 'page') return '←→ tabs · ↑↓ · enter presses · esc back'
  return '↑↓ ←→ move · enter changes · esc back'
}

/** `path` cut from the left to `width` cells, whole folders kept where they fit: …/code/api. */
export function cut(path: string, width: number) {
  if (path.length <= width) return path
  const sep = path.includes('/') ? '/' : '\\'
  const parts = path.split(sep)
  let tail = parts.pop()!
  while (parts.length && `…${sep}${parts.at(-1)}${sep}${tail}`.length <= width) tail = `${parts.pop()}${sep}${tail}`
  return `…${sep}${tail}`.length <= width ? `…${sep}${tail}` : `…${tail.slice(-(width - 1))}`
}

export function paint(Text: Els['Text'], list: Span[]) {
  return list.map(sp => (sp.color ? <Text color={sp.color} dimColor={sp.dim}>{sp.text}</Text> : <Text dimColor={sp.dim}>{sp.text}</Text>))
}

/**
 * The status line from the session's figures: its beats, what the last one read, the time to the
 * next (`next` is its words, `in 42m` or `due now`) and the time left on a keep-alive time (`left`, `1h 52m left`); before
 * the first beat, those alone. '' when there is nothing to say.
 */
export function statusText(s: BeatSettings, beats: number, read: number | null, next: string | null, left: string | null = null) {
  const countdown = s.showCountdown && next
  const remaining = s.showCountdown && left
  if (beats === 0) {
    if (!countdown && !remaining) return ''
    return `♡${countdown ? ` next beat ${next}` : ''}${remaining ? `${countdown ? ' ·' : ''} ${remaining}` : ''}`
  }
  let text = `♥ cache kept warm ×${beats}`
  if (s.showTokens && read) text += ` · ${tokens(read)} cached`
  if (countdown) text += ` · next ${next}`
  if (remaining) text += ` · ${remaining}`
  return text
}

function preview(els: Els, s: BeatSettings, kind: Preview, tick: number) {
  const { Box, Text } = els
  const still = (look: ReturnType<typeof lookOf>) => (s.reduceMotion ? { ...look, animate: false } : look) // Reduce motion: nothing plays
  const heartLook = still(lookOf(s, 'heart'))
  const x = variant(s.variant)
  const lineLook = still(lookOf(s, 'line'))
  const frame = s.reduceMotion ? '♥' : heartLook.animate ? previewFrame(x, tick, heartLook.timing) : x.loop[0]! // under Reduce motion, the armed glyph
  // the hint line takes text alone, drawn dim
  const heart = s.heartPlacement === 'tail' ? [{ text: frame, dim: true }] : spans(frame, heartLook, tick, isLit(frame))
  const sample = statusText(s, 3, 184_000, 'in 42m')
  const lead = lineLook.animate && !s.reduceMotion && s.statusHeart !== 'off' ? statusFrame(s.statusHeart, tick, lineLook.timing) : ''
  const lineLit = isLit(lead || statusFrame('beat', tick, lineLook.timing))
  const line = paint(Text, spans(lead ? sample.replace(/^[♥♡]/, lead) : sample, lineLook, tick, lineLit))
  const turn = <Text dimColor>✻ Brewed for 2s</Text>
  const status = s.statusLine === 'off' ? turn
    : (
      <Box flexDirection="column">
        {turn}
        <Box marginTop={s.statusLine === 'spaced' ? 1 : 0}>{line}</Box>
      </Box>
    )
  return (
    <Box flexDirection="column">
      {kind !== 'status' && (
        <Box>
          <Text dimColor>{'heart'.padEnd(8)}</Text>
          {paint(Text, heart)}
          {s.showCount && <Text dimColor> ×3</Text>}
        </Box>
      )}
      {kind !== 'heart' && (
        <Box>
          <Text dimColor>{'status'.padEnd(8)}</Text>
          {status}
        </Box>
      )}
    </Box>
  )
}

/**
 * The line under `if unanswered`, and under `wait for me`, when Claude Code's auto-continue closes the question before
 * its wait. None under don't send: a typed message is dropped either way.
 */
const cutShort = (r: Row, s: BeatSettings, v: View) => {
  const wait = r.key === 'coldGuardUnanswered' ? s.coldGuardUnanswered : r.key === 'coldSendWait' ? v.mine.coldSendWait ?? s.coldSendWait : 'drop'
  if (wait === 'drop' || v.autoContinue === null || v.autoContinue >= wait * 60_000) return ''
  const after = secondsText(v.autoContinue)
  return `${' '.repeat(LABEL)}cut to ${after} by Claude Code's auto-continue`
}

/** What `Beat after idle` adds to its value: what `auto` comes to now. */
const intervalTail = (s: BeatSettings, v: View) => (s.interval === 'auto' ? ` · ${v.autoMinutes}m now` : '')

/** The pane and its focus ring: the keys of its elements, in the order the arrows walk them. */
export function settingsPane(els: Els, s: BeatSettings, v: View, act: Actions): { tree: RenderElement; ring: string[] } {
  const { Box, Text, Button, Input } = els
  const ring: string[] = []
  const line = <Text dimColor>{'─'.repeat(Math.max(10, v.columns))}</Text>
  // the rule under the tab bar says so when the page runs past the window, which shows no scroll bar of its own
  const ruleOf = (rows: number) => (rows > v.bodyRows && v.offset + v.bodyRows < rows
    ? <Text dimColor>{`── ↓ more ${'─'.repeat(Math.max(0, v.columns - 10))}`}</Text>
    : line)
  const rule = line
  const at = v.page.picker ? rowOf(v.page.picker) : undefined

  if (at) {
    const { row, tab } = at
    const key = row.key
    const isVariant = key === 'variant'
    const isStatusHeart = key === 'statusHeart'
    // the focused option stands in for the setting in the preview, before it is picked
    const focused = /^opt:(\d+)$/.exec(v.focus)
    const trial = focused ? { ...s, [key]: row.values[Number(focused[1])] } : s
    ring.push('back', ...row.values.map((_, i) => `opt:${i}`))
    if (row.custom) ring.push('custom')
    const isCustom = !row.values.includes(s[key])
    const tree = (
      <Box flexDirection="column">
        <Box gap={1}>
          <Button plain key="back" onPress={() => act.back()}>‹</Button>
          <Text bold>{row.label.trim()}</Text>
          {v.editsFolder && <Text dimColor>{`for ${v.path} only`}</Text>}
        </Box>
        <Text dimColor>{row.help}</Text>
        {rule}
        {row.values.map((val, i) => {
          const look = lookOf(s, key === 'statusHeart' || key === 'lineColor' ? 'line' : 'heart')
          const frame = isVariant ? previewFrame(variant(String(val)), v.tick, look.timing)
            : isStatusHeart ? statusFrame(String(val), v.tick, look.timing)
            : ''
          const sample = frame
            ? spans(frame, { ...look, animate: true }, v.tick, isLit(frame))
            : HEX_OF[key] && val !== 'dim'
              ? spans('♥ ♥ ♥', { ...look, color: String(val), effect: 'steady' }, 0, false)
              : []
          return (
            <Box>
              <Button plain key={`opt:${i}`} onPress={() => act.pick(key, val)}>
                {`${val === s[key] ? '●' : ' '} ${shown(row, val, s).padEnd(isVariant ? 11 : LABEL)}`}
              </Button>
              {sample.length > 0 && <Text> </Text>}
              {paint(Text, sample)}
            </Box>
          )
        })}
        {row.custom && (
          <Input
            key="custom"
            label={`${isCustom ? '●' : ' '} ${'custom'.padEnd(LABEL)}`}
            placeholder={row.custom.placeholder}
            // a value reads as it is typed, so Enter on it unchanged keeps it
            value={isCustom ? shown(row, s[key], s) : v.customs[key] !== undefined ? shown(row, v.customs[key]!, s) : ''}
            submitLabel="set"
            onSubmit={text => {
              const r = row.custom!.parse
              const val = r(text)
              if (val !== undefined) act.pick(key, val)
              else act.refuse(`${row.label.trim()} takes ${r.min}–${r.max} ${r.unit}, not "${text.trim()}"`)
            }}
          />
        )}
        {tab.preview && !isVariant && rule}
        {tab.preview && !isVariant && preview(els, trial, tab.preview, v.tick)}
        {v.notice && <Text dimColor>{v.notice}</Text>}
        <Text dimColor>{footer(v, 'picker')}</Text>
      </Box>
    )
    return { tree, ring }
  }

  // a read-only tab has no settings: it draws its page, and its ring is empty
  const isReadOnly = READ_ONLY.some(p => p.id === v.page.tab)
  const tab = isReadOnly ? undefined : TABS.find(t => t.id === v.page.tab) ?? TABS[0]!
  const shownTab = tab?.id ?? v.page.tab
  const bar = (
    <Box columnGap={1} flexWrap="wrap">
      {PAGES.map((t, i) => (
        <Button
          plain
          hotkey={`${i + 1}`}
          key={`tab:${t.id}`}
          dimColor={t.id !== shownTab}
          onPress={() => act.tab(t.id)}
        >
          {t.title}
        </Button>
      ))}
    </Box>
  )
  const foot = (text: string) => <Text dimColor>{text}</Text>
  if (!tab && v.page.tab === 'stats') {
    const lines = v.stats ? statsLines(v.stats, v.columns) : null
    const rows = barRows(v.columns) + 1 + (lines ? lines.rows.length + 2 + rowsOf(lines.note, v.columns) : 0) + 1
    const tree = (
      <Box flexDirection="column">
        {bar}
        {ruleOf(rows)}
        {lines && <Text wrap="truncate-end">{lines.header}</Text>}
        {lines?.rows.map(r => <Text wrap="truncate-end">{r}</Text>)}
        {lines && <Text wrap="truncate-end">{lines.strip}</Text>}
        {lines && <Text dimColor>{lines.note}</Text>}
        {foot(footer(v, 'bar'))}
      </Box>
    )
    return { tree, ring }
  }
  if (!tab) {
    // Status: the session as it stands, a row each, cut rather than wrapped; then what can be done about it
    ring.push(...STATUS_ACTIONS)
    const facts = v.status ? statusRows(v.status) : []
    const help = BUTTON_HELP[v.focus] ?? ''
    const rows = barRows(v.columns) + 1 + facts.length + 1 + rowsOf(STATUS_NOTE, v.columns) + (v.isTerminal ? 1 : 2) + (help ? rowsOf(help, v.columns) : 0) + (v.notice ? 1 : 0) + 1
    const tree = (
      <Box flexDirection="column">
        {bar}
        {ruleOf(rows)}
        {facts.map(r => (
          <Box>
            <Box width={STATUS_LABEL} flexShrink={0}><Text>{r.label}</Text></Box>
            <Box flexShrink={1}><Text wrap="truncate-end">{r.value}</Text></Box>
          </Box>
        ))}
        <Text dimColor>{STATUS_NOTE}</Text>
        <Box columnGap={1} flexWrap="wrap">
          <Button key="act:toggle" onPress={() => (act.at('act:toggle'), act.toggleSession())}>{v.isOn ? 'Turn off' : 'Turn on'}</Button>
          <Text dimColor>keep warm</Text>
          {KEEPS.map(([m, label]) => <Button key={`keep:${m}`} onPress={() => (act.at(`keep:${m}`), act.keep(m))}>{label}</Button>)}
          <Button key="beatNow" onPress={() => (act.at('beatNow'), act.beatNow())}>Beat now</Button>
        </Box>
        {help && <Text dimColor>{help}</Text>}
        {v.notice && <Text dimColor>{v.notice}</Text>}
        {foot(footer(v, STATUS_ACTIONS.includes(v.focus) ? 'page' : 'bar'))}
      </Box>
    )
    return { tree, ring }
  }
  // the cold guard's own rows follow the guard in effect: this session's own while it has one
  const isAgentsOn = v.mine.coldGuard ?? v.agents.coldGuard
  const rows = tab.rows.filter(r => !r.show || r.show({ ...s, ...v.mine, coldGuard: (r.key === 'coldGuardAgents' && isAgentsOn) || (v.guard ?? s.coldGuard) }))
  // the tab's own ring: the tab bar above it is a level of its own, reached by Esc
  if (tab.id === 'beating') ring.push('session')
  ring.push('folder')
  const hexOf = (r: Row) => (HEX_OF[r.key] && s[r.key] === 'custom' ? HEX_OF[r.key] : undefined)
  for (const r of rows) {
    ring.push(`row:${r.key}`)
    const hex = hexOf(r)
    if (hex) ring.push(hex)
  }
  if (tab.id === 'beating') ring.push('reset') // apart from Beat now, which is on Status
  const focusedRow = rows.find(r => v.focus === `row:${r.key}` || v.focus === hexOf(r))
  const isOwn = (r: Row) => v.own[r.key] !== undefined
  const owned = Object.keys(v.own).length
  const help = v.focus === 'session' ? (v.keepUntil === null ? SESSION_HELP : `${SESSION_HELP} It keeps the cache warm until ${v.keepUntil}, then turns off. r drops that time.`)
    : v.focus === 'folder' ? (v.editsFolder
      ? `Menu changes save for ${v.path} only. Rows marked · this folder are set here; the rest follow all folders. Enter: back to all folders.`
      : `Menu changes save for all folders.${owned ? ` Rows marked here: show what ${v.path} sets for itself.` : ''} Enter: save them for ${v.path} only.`)
    : v.focus === 'reset' && v.editsFolder ? `Drops ${v.path}'s own settings, so each follows all folders; press twice.`
    : focusedRow?.help ?? BUTTON_HELP[v.focus] ?? ''
  // r takes the focused row back: this session's keep-alive time dropped; in this folder's settings,
  // one of its own back to all folders'; in all folders', a setting to its default, its custom value
  // kept in its list
  const back = v.focus === 'session' && v.keepUntil !== null ? { label: 'drop the time limit', run: act.dropKeep }
    : !focusedRow ? undefined
    : focusedRow.key === 'coldGuard' && v.guard !== null ? { label: 'follow the setting in this session', run: () => act.dropMine('coldGuard') }
    : v.mine[focusedRow.key as keyof Mine] !== undefined ? { label: 'follow the setting in this session', run: () => act.dropMine(focusedRow.key as keyof Mine) }
    : v.editsFolder ? (isOwn(focusedRow) ? { label: `back to ${shown(focusedRow, v.allFolders[focusedRow.key], s)} (all folders)`, run: () => act.resetRow(focusedRow.key) } : undefined)
    : s[focusedRow.key] !== DEFAULTS[focusedRow.key] ? { label: `back to ${shown(focusedRow, DEFAULTS[focusedRow.key], s)}`, run: () => act.resetRow(focusedRow.key) }
    : undefined
  const isAgentsHeld = isAgentsOn && { ...s, ...v.mine }.coldGuardAgents
  // a row's value, and where it comes from when not the settings on show: this folder's
  const valueOf = (r: Row) => {
    // this session's own Cold guard is what applies here: the row shows it, and the setting's value once it's dropped
    // off by Claude's hand, it is off for what is typed alone
    if (r.key === 'coldGuard' && v.guard !== null) return `${shown(r, v.guard, s)}${!v.guard && isAgentsHeld ? TYPED : ''} · this session only`
    const mine = r.key === 'coldGuard' ? undefined : v.mine[r.key as keyof Mine]
    if (mine !== undefined) return `${shown(r, mine, s)} · this session only`
    const mark = !isOwn(r) ? '' : v.editsFolder ? ' · this folder' : ` · here: ${shown(r, v.own[r.key]!, s)}`
    const agents = !isAgentsHeld || (AGENT_KEYS as readonly string[]).every(k => k !== r.key) || v.agents[r.key as keyof AgentGuard] === s[r.key] ? ''
      : r.key === 'coldGuardTokens' ? ` · agent messages from ${shown(r, v.agents.coldGuardTokens, s)}` : TYPED
    return shown(r, s[r.key], s) + agents + (r.key === 'interval' ? intervalTail(s, v) : '') + mark
  }

  const row = (label: string, value: string, more = '') => fit(label, value, more, v.columns)
  // the help of a focused row this session's own Cold guard holds says what the settings say
  const guardNote = focusedRow?.key === 'coldGuard' && v.guard !== null ? ` The settings say ${shown(focusedRow, s.coldGuard, s)}.` : ''
  const height = barRows(v.columns) + 1 + (tab.id === 'beating' ? 1 : 0) + 1 + rows.length + rows.filter(r => hexOf(r)).length + rows.filter(r => cutShort(r, s, v)).length
    + (tab.preview ? 3 : 0) + 1 + (tab.id === 'beating' || back ? 1 : 0) + (help ? rowsOf(help + guardNote, v.columns) : 0) + (v.notice ? 1 : 0) + 1
  const tree = (
    <Box flexDirection="column">
      {bar}
      {ruleOf(height)}
      {tab.id === 'beating' && (
        <Button plain key="session" onPress={() => (act.at('session'), act.toggleSession())}>{row('This session', v.isOn ? `on${v.keepUntil === null ? '' : ` · until ${v.keepUntil}`}` : 'off')}</Button>
      )}
      <Button plain dimColor={!v.editsFolder} key="folder" onPress={() => (act.at('folder'), act.toggleFolder())}>
        {row('Settings for', v.editsFolder ? `This folder (local) · ${v.path}` : 'All folders (global)')}
      </Button>
      {rows.map(r => (
        <Box flexDirection="column">
          <Button
            plain
            key={`row:${r.key}`}
            onPress={() => (isFlip(r) ? (act.at(`row:${r.key}`), act.set({ [r.key]: r.values[r.values.indexOf(s[r.key]) === 0 ? 1 : 0] })) : act.open(r.key))}
          >
            {row(r.label, valueOf(r), isFlip(r) ? '' : ' ›')}
          </Button>
          {cutShort(r, s, v) && <Text dimColor>{cutShort(r, s, v)}</Text>}
          {hexOf(r) && (
            <Input
              key={hexOf(r)!}
              label={'  hex'.padEnd(LABEL)}
              placeholder="#rrggbb"
              value={String(s[hexOf(r)!])}
              submitLabel="set"
              onSubmit={val => (isHex(val.trim()) ? act.set({ [hexOf(r)!]: val.trim().toLowerCase() }) : act.refuse(`hex takes #rrggbb, not "${val.trim()}"`))}
            />
          )}
        </Box>
      ))}
      {tab.preview && rule}
      {tab.preview && preview(els, s, tab.preview, v.tick)}
      {rule}
      {(tab.id === 'beating' || back) && (
        <Box gap={1}>
          {tab.id === 'beating' && (
            <Button key="reset" onPress={() => (act.at('reset'), act.reset())}>
              {v.editsFolder ? (v.isResetArmed ? 'Press again to reset this folder' : 'Reset folder') : v.isResetArmed ? 'Press again to reset all' : 'Reset all'}
            </Button>
          )}
          {back && (
            <Button plain dimColor hotkey="r" key="resetRow" onPress={() => back.run()}>
              {back.label}
            </Button>
          )}
        </Box>
      )}
      {help && <Text dimColor>{help + guardNote}</Text>}
      {v.notice && <Text dimColor>{v.notice}</Text>}
      {foot(footer(v, v.focus.startsWith('tab:') ? 'bar' : 'tab'))}
    </Box>
  )
  return { tree, ring }
}
