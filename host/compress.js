/**
 * Deterministic, model-free text compression.
 *
 * Two rules, because the text this produces ends up inside a provider-cached
 * prompt:
 *   1. SAME INPUT -> SAME OUTPUT: no clock, no randomness, no locale, no model.
 *   2. IDEMPOTENT: compress(compress(x)) === compress(x). A second pass that
 *      rewrote its own output would make the injected prefix drift on every
 *      assembly, and every cache hit downstream dies with it.
 *
 * Conservative about meaning: only repetition is folded (blank runs, identical
 * lines, same-shape log lines keeping the first as the sample). Code fences are
 * never touched — three `}` in a row are syntax, not noise.
 */

/** `foo (×3)` -> {body:'foo',count:3}; a line without a marker has count 1. */
export function splitCount(line) {
  const match = /^(.*?)\s*\((?:×|x)(\d+)\)$/.exec(String(line ?? ''))
  if (!match) return { body: String(line ?? ''), count: 1 }
  const count = Number(match[2])
  return Number.isFinite(count) && count > 1 ? { body: match[1], count } : { body: match[1], count: 1 }
}

const withCount = (body, count) => (count > 1 ? `${body} (×${count})` : body)

const rstrip = (line) => line.replace(/[ \t]+$/, '')

/** What a line looks like once its volatile parts (digits, long hex ids) turn into `#`. */
export function lineShape(body) {
  return String(body ?? '')
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\d+/g, '#')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

const FENCE = /^\s*(?:\`\`\`|~~~)/

const countLines = (text) => (text ? text.split('\n').length : 0)

function statsOf(before, after, counts) {
  const inputChars = before.length
  const outputChars = after.length
  return {
    inputChars,
    outputChars,
    savedChars: inputChars - outputChars,
    ratio: inputChars ? Number((outputChars / inputChars).toFixed(4)) : 1,
    inputLines: countLines(before),
    outputLines: countLines(after),
    blanks: counts?.blanks ?? 0,
    duplicates: counts?.duplicates ?? 0,
    folds: counts?.folds ?? 0,
  }
}

/**
 * Compress repeated text without a model.
 *
 * @param {string} input
 * @param {{maxRun?: number}} [options] maxRun bounds one folded group (default 400)
 * @returns {{text: string, stats: object}} text is the ORIGINAL whenever compression does not help.
 */
export function compressText(input, options = {}) {
  const original = String(input ?? '')
  if (!original.trim()) return { text: original, stats: statsOf(original, original) }
  const maxRun = Number.isFinite(options.maxRun) ? Math.max(2, options.maxRun) : 400
  const lines = original.replace(/\r\n?/g, '\n').split('\n').map(rstrip)
  const out = []
  const counts = { blanks: 0, duplicates: 0, folds: 0 }
  let inFence = false
  let blankPending = 0
  let run = null

  const emitRun = () => {
    if (!run) return
    const { body, count, same, lines: runLines } = run
    if (same && count > 1) {
      out.push(withCount(body, count))
      counts.duplicates += count - 1
    } else if (!same && count >= 3) {
      // Same shape, different volatile parts: keep the first line as the sample.
      out.push(withCount(body, count))
      counts.folds += count - 1
    } else {
      for (const line of runLines) out.push(line)
    }
    run = null
  }
  const emitBlank = () => {
    if (blankPending <= 0) return
    if (out.length) {
      out.push('')
      counts.blanks += blankPending - 1
    }
    blankPending = 0
  }

  for (const line of lines) {
    if (FENCE.test(line)) {
      emitRun()
      emitBlank()
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      emitRun()
      emitBlank()
      out.push(line)
      continue
    }
    if (!line.trim()) {
      emitRun()
      blankPending += 1
      continue
    }
    emitBlank()
    const { body, count } = splitCount(line)
    const masked = lineShape(body)
    if (run && run.lines.length < maxRun && (body === run.body || masked === run.mask)) {
      if (body !== run.body) run.same = false
      run.count += count
      run.lines.push(line)
    } else {
      emitRun()
      run = { body, count, mask: masked, same: true, lines: [line] }
    }
  }
  emitRun()
  const text = out.join('\n')
  const compressed = text.length < original.length ? text : original
  return { text: compressed, stats: statsOf(original, compressed, counts) }
}

/** Squeeze one directory entry into a single line. Deterministic and lossless about the id. */
export function formatDirectoryEntry(entry, options = {}) {
  const id = String(entry?.id ?? '').trim()
  const title = String(entry?.title ?? '').replace(/\s+/g, ' ').trim()
  const summary = String(entry?.summary ?? '').replace(/\s+/g, ' ').trim()
  const tags = Array.isArray(entry?.tags) ? entry.tags.filter(Boolean).map((t) => String(t).trim()) : []
  if (!options.compact) return `- [${id}]${title ? ` ${title}` : ''} — ${summary}${tags.length ? ` (${tags.join(', ')})` : ''}`
  const max = Number.isFinite(options.summaryChars) ? Math.max(8, options.summaryChars) : 48
  const short = summary.length > max ? `${summary.slice(0, max - 1)}…` : summary
  return `- [${id}]${title ? ` ${title}` : ''}${short ? ` — ${short}` : ''}`
}
