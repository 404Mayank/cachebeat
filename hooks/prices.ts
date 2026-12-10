// How dear a cached token is next to an input token, per model: one pure place, for weighing tokens by their price.
// Nothing here is shown to a user. No `$`. An id this table doesn't have gets its family's nearest older model's ratios,
// or the common ones, flagged either way.

// $ per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing, checked 2026-11-23 (every row). Only
// the ratios leave this file. Cache writes are 1.25× input for five minutes and 2× for an hour everywhere. Reads are not
// one multiple: 0.1×, except Fable and Mythos 5.1 and 5.2 (0.025×) and Opus 5.5 and Sonnet 5.5 (0.05×). Haiku 5.5 costs
// five times as much on every kind past a 100,000-token prompt, which leaves every ratio as it is.
type Rates = { input: number; output: number; read: number }

const TABLE: Record<string, Rates> = {
  // Fable 5.2 and Mythos 5.2 share their pricing: input $8, output $40, cache read $0.20, five-minute write $10, one-hour write $16;
  // the writes are the usual 1.25× and 2×
  'claude-fable-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-fable-5': { input: 10, output: 50, read: 1 },
  'claude-mythos-5': { input: 10, output: 50, read: 1 },
  'claude-opus-5-5': { input: 4, output: 20, read: 0.2 },
  'claude-opus-5': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, read: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, read: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, read: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, read: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, read: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, read: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, read: 0.1 },
}

const WRITE_5M = 1.25
const WRITE_1H = 2
const READ = 0.1 // the common ratio, for a model this table lacks
const OUTPUT = 5 // the common output ratio: every model in the table charges five times its input for output

/**
 * The table's key for a model id: Claude Code's `[1m]` suffix and a snapshot date come off, nothing else. An id
 * with a provider's prefix (`anthropic.claude-…` on Bedrock) isn't first-party pricing, so it matches nothing.
 */
const keyOf = (model: string) => model.toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '')

/** Whether two ids name one model, as a request's id, the API's and `$.session.model()`'s may differ in suffix or date. */
export const sameModel = (a: string, b: string) => keyOf(a) === keyOf(b)

const find = (model: string): Rates | undefined => (Object.hasOwn(TABLE, keyOf(model)) ? TABLE[keyOf(model)] : undefined)

/** A first-party id's family and version: `claude-opus-5-5` → opus, [5, 5]; `claude-sonnet-6` → sonnet, [6, 0]. */
const versionOf = (key: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(key)
  return m ? { family: m[1]!, version: [Number(m[2]), Number(m[3] ?? 0)] as const } : undefined
}

/**
 * A model newer than the table: its family's newest listed model at or below its version, whose pricing a new release
 * most often keeps. Read ratios move between versions within a family, so it is still not the model's own.
 */
const nearest = (model: string): Rates | undefined => {
  const want = versionOf(keyOf(model))
  if (!want) return undefined
  const [major, minor] = want.version
  let best: { rates: Rates; version: readonly [number, number] } | undefined
  for (const [key, rates] of Object.entries(TABLE)) {
    const v = versionOf(key)
    if (!v || v.family !== want.family) continue
    const [a, b] = v.version
    if (a > major || (a === major && b > minor)) continue
    if (!best || a > best.version[0] || (a === best.version[0] && b > best.version[1])) best = { rates, version: v.version }
  }
  return best?.rates
}

/** What a token costs next to an uncached input token: a cache read, a five-minute write, a one-hour write, and output. */
type Ratios = { read: number; write5m: number; write1h: number; output: number; isListed: boolean }

/**
 * The model's ratios to its input price. A model the table lacks takes its family's nearest older one's, or the
 * common ones (reads 0.1, writes 1.25 and 2, output 5), with `isListed` false, so whoever weighs tokens by them can say they are
 * not the model's own.
 */
export function ratiosOf(model: string): Ratios {
  const listed = find(model)
  const t = listed ?? nearest(model)
  if (!t) return { read: READ, write5m: WRITE_5M, write1h: WRITE_1H, output: OUTPUT, isListed: false }
  const of = (n: number) => Math.round((n / t.input) * 1e6) / 1e6
  return { read: of(t.read), write5m: WRITE_5M, write1h: WRITE_1H, output: of(t.output), isListed: listed !== undefined }
}
