// Pure helpers for the Slack transport. No Slack or agent calls here, so they are unit-tested.

/** One agent session per Slack thread. A top-level message starts its own thread. */
export function threadKey(channel: string, ts: string, threadTs?: string): string {
  return `${channel}:${threadTs ?? ts}`
}

/** Drop the bot's own `<@U123>` mention so the agent sees only the request. */
export function stripBotMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, '').replace(/\s+/g, ' ').trim()
}

/**
 * Agents write GitHub markdown; Slack uses mrkdwn. Convert the parts that read
 * badly otherwise: bold, links, headings, strikethrough. Code blocks pass through.
 */
export function toSlackMrkdwn(md: string): string {
  const parts = md.split(/(```[\s\S]*?```)/g)
  return parts
    .map((part) => {
      if (part.startsWith('```')) return part
      return part
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/__(.+?)__/g, '*$1*')
        .replace(/~~(.+?)~~/g, '~$1~')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>')
        .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    })
    .join('')
}

/** Slack caps a message at 40k chars and truncates long ones badly; split on paragraph or line breaks. */
export function chunkForSlack(text: string, max = 3500): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max)
    if (cut < max / 2) cut = rest.lastIndexOf('\n', max)
    if (cut < max / 2) cut = max
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export type ThreadMessage = { user: string; text: string; isBot: boolean }

/**
 * The prompt for one turn. The first turn of a session carries the reply-style note
 * and, if the bot was pulled into an existing thread, the earlier messages, so the
 * agent starts with the same context the person tagging it can see.
 */
export function buildSlackPrompt(opts: {
  text: string
  user: string
  channel: string
  firstTurn: boolean
  history?: ThreadMessage[]
  styleNote?: string
}): string {
  const lines: string[] = []
  if (opts.firstTurn) {
    if (opts.styleNote) lines.push(opts.styleNote, '')
    if (opts.history?.length) {
      lines.push('Earlier messages in this Slack thread:')
      for (const m of opts.history) lines.push(`- ${m.isBot ? '(bot) ' : ''}<@${m.user}>: ${m.text}`)
      lines.push('')
    }
  }
  lines.push(`[slack channel=${opts.channel} user=<@${opts.user}>]`, opts.text)
  return lines.join('\n')
}

/** Comma-separated env list -> set; empty means "no restriction". */
export function parseIdList(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((s) => s.trim()).filter(Boolean))
}

export function allowed(list: Set<string>, id: string): boolean {
  return list.size === 0 || list.has(id)
}
