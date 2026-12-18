export type DraftRange = { start: number; end: number }
export type DraftClipboardAction = 'copy' | 'cut' | 'paste'

const segmenter = typeof Intl !== 'undefined' && (Intl as typeof Intl & {
  Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => {
    segment: (text: string) => Iterable<{ index: number }>
  }
}).Segmenter
const graphemes = segmenter ? new segmenter(undefined, { granularity: 'grapheme' }) : null

// Native selection is in UTF-16 offsets. Keep UI steps on character boundaries.
export const draftCharacterOffsets = (text: string): number[] => {
  if (graphemes) return [...Array.from(graphemes.segment(text), ({ index }) => index), text.length]
  const offsets = [0]
  for (const char of text) offsets.push(offsets[offsets.length - 1] + char.length)
  return offsets
}

export const draftRangeIndexes = (offsets: number[], range: DraftRange): DraftRange => {
  const index = (offset: number) => {
    const next = offsets.findIndex((boundary) => boundary > offset)
    return next < 0 ? offsets.length - 1 : Math.max(0, next - 1)
  }
  return { start: index(range.start), end: index(range.end) }
}

type Clipboard = { read: () => Promise<string>; write: (text: string) => Promise<unknown> }

export const runDraftClipboardAction = async (
  action: DraftClipboardAction, value: string, range: DraftRange, clipboard: Clipboard,
): Promise<{ value: string; cursor: number; clipped: boolean } | null> => {
  if (action !== 'paste') {
    if (range.start === range.end) return null
    // A failed clipboard write must never delete any text.
    await clipboard.write(value.slice(range.start, range.end))
    if (action === 'copy') return null
    return { value: value.slice(0, range.start) + value.slice(range.end), cursor: range.start, clipped: false }
  }
  const text = await clipboard.read()
  if (typeof text !== 'string' || !text) return null
  const budget = 6000 - (value.length - (range.end - range.start))
  let inserted = text
  if (text.length > budget) {
    // No need to segment a whole clipboard dump when only the first 6,000 fit.
    const compatible = draftCharacterOffsets(text.slice(0, Math.max(0, budget) + 1))
    const end = compatible.reduce((last, offset) => offset <= budget ? offset : last, 0)
    inserted = text.slice(0, end).replace(/[\uD800-\uDBFF]$/, '')
  }
  return {
    value: inserted ? value.slice(0, range.start) + inserted + value.slice(range.end) : value,
    cursor: range.start + inserted.length,
    clipped: text.length !== inserted.length,
  }
}
