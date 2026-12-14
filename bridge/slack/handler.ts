// The Slack turn loop, independent of the Slack SDK so it can be tested with fakes.
//
// Serial by design: AcpSession keeps one reply buffer per process, so only one
// prompt may be in flight. Each Slack thread maps to its own agent session, so
// threads do not share context, and the map is persisted so a bridge restart
// re-attaches (session/load) instead of starting every thread from scratch.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'

import { buildSlackPrompt, chunkForSlack, stripBotMention, threadKey, toSlackMrkdwn, type ThreadMessage } from './format.js'

export type SlackInbound = {
  channel: string
  ts: string
  threadTs?: string
  user: string
  text: string
}

export interface Agent {
  openSession(): Promise<string>
  loadSession(sessionId: string): Promise<boolean>
  prompt(text: string, sessionId?: string): Promise<string>
}

export interface SlackIO {
  botUserId: string
  post(channel: string, threadTs: string, text: string): Promise<void>
  /** Earlier messages in the thread, oldest first, excluding `beforeTs` itself. */
  threadHistory(channel: string, threadTs: string, beforeTs: string): Promise<ThreadMessage[]>
  /** Best-effort "seen it" signal (e.g. an emoji reaction). */
  ack?(channel: string, ts: string): Promise<void>
  log?(line: string): void
}

export class SessionStore {
  private map: Record<string, string> = {}
  /** Sessions opened or re-attached by this process. */
  private live = new Set<string>()

  constructor(private file?: string) {
    if (file && existsSync(file)) {
      try { this.map = JSON.parse(readFileSync(file, 'utf8')) } catch { this.map = {} }
    }
  }

  get(key: string): string | undefined { return this.map[key] }
  isLive(sessionId: string): boolean { return this.live.has(sessionId) }
  markLive(sessionId: string): void { this.live.add(sessionId) }

  set(key: string, sessionId: string): void {
    this.map[key] = sessionId
    this.live.add(sessionId)
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(this.map, null, 1))
  }
}

export function createSlackHandler(opts: {
  agent: Agent
  io: SlackIO
  store: SessionStore
  styleNote?: string
}) {
  const { agent, io, store } = opts
  const queue: SlackInbound[] = []
  let busy = false
  const log = (s: string) => io.log?.(s)

  /** Returns the thread's session id and whether this is its first turn. */
  async function sessionFor(key: string): Promise<{ id: string; fresh: boolean }> {
    const known = store.get(key)
    if (known && store.isLive(known)) return { id: known, fresh: false }
    if (known && (await agent.loadSession(known))) {
      store.markLive(known)
      log(`slack: re-attached session ${known} for ${key}`)
      return { id: known, fresh: false }
    }
    const id = await agent.openSession()
    store.set(key, id)
    log(`slack: new session ${id} for ${key}`)
    return { id, fresh: true }
  }

  async function handle(msg: SlackInbound): Promise<void> {
    const thread = msg.threadTs ?? msg.ts
    const key = threadKey(msg.channel, msg.ts, msg.threadTs)
    const text = stripBotMention(msg.text, io.botUserId)
    if (!text) return
    try {
      const { id, fresh } = await sessionFor(key)
      const history = fresh && msg.threadTs
        ? await io.threadHistory(msg.channel, msg.threadTs, msg.ts).catch(() => [])
        : undefined
      const prompt = buildSlackPrompt({
        text, user: msg.user, channel: msg.channel, firstTurn: fresh, history, styleNote: opts.styleNote,
      })
      const reply = (await agent.prompt(prompt, id)).trim()
      for (const part of chunkForSlack(toSlackMrkdwn(reply || '(no reply)'))) {
        await io.post(msg.channel, thread, part)
      }
    } catch (err) {
      const why = err instanceof Error ? err.message : JSON.stringify(err)
      log(`slack: turn failed for ${key}: ${why}`)
      await io.post(msg.channel, thread, `Sorry, that failed: ${why.slice(0, 300)}`).catch(() => {})
    }
  }

  async function drain(): Promise<void> {
    if (busy) return
    busy = true
    try {
      while (queue.length) await handle(queue.shift()!)
    } finally {
      busy = false
    }
  }

  return {
    /** Queue a message and drain the queue if it is idle. A call made while busy returns right away; the running drain picks the message up. */
    async enqueue(msg: SlackInbound): Promise<void> {
      queue.push(msg)
      await io.ack?.(msg.channel, msg.ts).catch(() => {})
      await drain()
    },
    get pending(): number { return queue.length },
  }
}
