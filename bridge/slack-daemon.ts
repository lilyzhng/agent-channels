#!/usr/bin/env tsx
/**
 * Slack bridge: @mention the bot in Slack -> warm ACP agent session -> reply in the thread.
 *
 * Socket Mode, so the machine only makes outbound connections (no public URL needed).
 * Same agents as the Discord bridge (CDC_AGENT_BIN: cursor, kimi, devin, opencode),
 * always in ACP mode. One agent session per Slack thread; see bridge/slack/handler.ts.
 *
 * Env (real env wins over $CDC_STATE_DIR/.env):
 *   SLACK_BOT_TOKEN        xoxb-...  required
 *   SLACK_APP_TOKEN        xapp-...  required (Socket Mode, scope connections:write)
 *   SLACK_ALLOWED_CHANNELS comma-separated channel ids; empty = any channel the bot is in
 *   SLACK_ALLOWED_USERS    comma-separated user ids; empty = anyone who can reach the bot
 *   CURSOR_CWD             agent workspace (default: cwd)
 *   CDC_SLACK_STYLE        reply-style note sent on each thread's first turn (optional)
 */

import { App, LogLevel } from '@slack/bolt'
import { join } from 'path'

import { loadStateEnv } from '../shared/env.js'
import { STATE_DIR } from '../shared/paths.js'
import { AcpSession } from './acp-client.js'
import { ensureCursorSubscriptionAuth } from './auth.js'
import { allowed, parseIdList } from './slack/format.js'
import { createSlackHandler, SessionStore, type SlackInbound } from './slack/handler.js'

loadStateEnv()
process.env.CDC_AGENT_MODE = 'acp' // the Slack bridge only runs warm ACP sessions
ensureCursorSubscriptionAuth()

const BOT_TOKEN = process.env.SLACK_BOT_TOKEN
const APP_TOKEN = process.env.SLACK_APP_TOKEN
if (!BOT_TOKEN || !APP_TOKEN) {
  process.stderr.write(`slack-bridge: SLACK_BOT_TOKEN and SLACK_APP_TOKEN required (env or ${join(STATE_DIR, '.env')})\n`)
  process.exit(1)
}

const CWD = process.env.CURSOR_CWD ?? process.cwd()
const CHANNELS = parseIdList(process.env.SLACK_ALLOWED_CHANNELS)
const USERS = parseIdList(process.env.SLACK_ALLOWED_USERS)
const STYLE = process.env.CDC_SLACK_STYLE
  ?? 'Your replies are posted to Slack. Keep them short and lead with the answer. Use Slack formatting.'
const PROMPT_TIMEOUT_MS = Number(process.env.CURSOR_AGENT_TIMEOUT_MS ?? 1_200_000)

const app = new App({ token: BOT_TOKEN, appToken: APP_TOKEN, socketMode: true, logLevel: LogLevel.WARN })
const log = (s: string) => process.stderr.write(`${s}\n`)

// One agent process; if it dies, the next turn respawns it and sessions re-attach via session/load.
let acp: AcpSession | null = null
function agent(): AcpSession {
  if (!acp) {
    log(`slack-bridge: starting ${process.env.CDC_AGENT_BIN ?? 'cursor-agent'} acp in ${CWD}`)
    acp = new AcpSession({ cwd: CWD, promptTimeoutMs: PROMPT_TIMEOUT_MS })
  }
  return acp
}
const store = new SessionStore(join(STATE_DIR, 'slack-sessions.json'))

async function main(): Promise<void> {
  const auth = await app.client.auth.test()
  const botUserId = auth.user_id as string
  log(`slack-bridge: connected as ${auth.user} (${botUserId}) in ${auth.team}`)

  const handler = createSlackHandler({
    agent: {
      openSession: () => agent().openSession(),
      loadSession: (id) => agent().loadSession(id),
      prompt: async (text, id) => {
        try {
          return await agent().prompt(text, id)
        } catch (err) {
          // A dead or wedged agent process: drop it so the next turn starts a fresh one.
          acp?.destroy()
          acp = null
          throw err
        }
      },
    },
    store,
    styleNote: STYLE,
    io: {
      botUserId,
      log,
      post: async (channel, threadTs, text) => {
        await app.client.chat.postMessage({ channel, thread_ts: threadTs, text, unfurl_links: false })
      },
      ack: async (channel, ts) => {
        await app.client.reactions.add({ channel, timestamp: ts, name: 'eyes' })
      },
      threadHistory: async (channel, threadTs, beforeTs) => {
        const r = await app.client.conversations.replies({ channel, ts: threadTs, limit: 50 })
        return (r.messages ?? [])
          .filter((m) => m.ts !== beforeTs && m.text)
          .map((m) => ({ user: m.user ?? m.bot_id ?? 'unknown', text: m.text ?? '', isBot: Boolean(m.bot_id) }))
      },
    },
  })

  const accept = (m: SlackInbound): boolean => {
    if (!allowed(CHANNELS, m.channel)) { log(`slack-bridge: ignored channel ${m.channel}`); return false }
    if (!allowed(USERS, m.user)) { log(`slack-bridge: ignored user ${m.user}`); return false }
    return true
  }

  // @mention in a channel the bot was invited to.
  app.event('app_mention', async ({ event }) => {
    if (!event.user || (event as { bot_id?: string }).bot_id) return
    const m: SlackInbound = { channel: event.channel, ts: event.ts, threadTs: event.thread_ts, user: event.user, text: event.text ?? '' }
    if (accept(m)) void handler.enqueue(m)
  })

  // Direct messages to the bot: no mention needed. Channel messages arrive via app_mention.
  app.message(async ({ message }) => {
    const msg = message as { channel_type?: string; subtype?: string; bot_id?: string; user?: string; channel: string; ts: string; thread_ts?: string; text?: string }
    if (msg.channel_type !== 'im' || msg.subtype || msg.bot_id || !msg.user) return
    const m: SlackInbound = { channel: msg.channel, ts: msg.ts, threadTs: msg.thread_ts, user: msg.user, text: msg.text ?? '' }
    if (accept(m)) void handler.enqueue(m)
  })

  await app.start()
  log('slack-bridge: listening (Socket Mode)')
}

main().catch((err) => {
  log(`slack-bridge: fatal: ${err instanceof Error ? err.stack : String(err)}`)
  process.exit(1)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { acp?.destroy(); process.exit(0) })
}
