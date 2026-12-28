export type ReplyLine = {
  text: string
  kind: 'heading' | 'bullet' | 'option' | 'body'
  paragraph: boolean
}

// Keep each logical line in one native selectable Text. Nested selectable
// fragments can wrap independently on WeChat, separating labels from punctuation.
export function replyLines(content: string, streaming = false): ReplyLine[] {
  let source = content.replace(/\r\n?/g, '\n')
    .replace(/([。；）]|\*\*)[ \t]*-[ \t]+(?=\*\*[^*\n]+\*\*)/g, '$1\n- ')
    .replace(/^([ \t]*[-+*])[ \t]*\n[ \t]*(?=\S)/gm, '$1 ')
    .replace(/(^[ \t]*\*\*[A-D]\*\*)[ \t]*\n[ \t]*(?=\S)/gm, '$1 ')
    .replace(/(\*\*)[ \t]*\n[ \t]*([：:，。；])/g, '$1$2')

  // Older replies may contain multiple bold choices in one paragraph.
  // Leave ordinary references (e.g. A/B testing or a single grade) alone.
  const choices = /(?:^|[。？：\n])[ \t]*\*\*A\*\*/.test(source) && source.includes('**B**')
  if (choices) {
    source = source.replace(/([^\n \t])[ \t]*(\*\*[A-D]\*\*)(?=[ \t]|[\u3400-\u9fff])/g, '$1\n$2')
      .replace(/^(\*\*[A-D]\*\*)(?=[\u3400-\u9fff])/gm, '$1 ')
  }
  const lines: ReplyLine[] = []
  let paragraph = false
  for (const raw of source.split('\n')) {
    const line = raw.trim()
    if (!line || /^([-*_])\1{2,}$/.test(line)) {
      paragraph = !!lines.length
      continue
    }
    const bullet = /^[-+*•][ \t]+/.test(line)
    const heading = !bullet && /^(?:#{1,6}\s+|\*\*[^*]+\*\*[：:]?$)/.test(line)
    let text = line.replace(/^#{1,6}\s+/, '').replace(/^[-+*•]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
    if (streaming) text = text.replace(/\*\*/g, '')
    if (!text || text === '-' || (streaming && text === '*')) continue
    const option = text.match(/^([A-D])[.、．:：)）]\s*(.+)$/) ||
      (choices && text.match(/^([A-D])\s+(.+)$/))
    const kind = option ? 'option' : bullet ? 'bullet' : heading ? 'heading' : 'body'
    if (option) text = option[1] + '. ' + option[2]
    else if (bullet) text = '• ' + text
    lines.push({ text, kind, paragraph })
    paragraph = false
  }
  return lines
}

export const replyText = (content: string) => replyLines(content)
  .map(line => (line.paragraph ? '\n' : '') + line.text).join('\n')
