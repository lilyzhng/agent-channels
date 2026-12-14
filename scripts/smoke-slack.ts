#!/usr/bin/env tsx
// End-to-end check of the Slack turn loop against a REAL ACP agent (CDC_AGENT_BIN),
// with Slack faked. No Slack tokens needed. Costs four model calls.
//
//   CDC_AGENT_BIN=$(which opencode) tsx scripts/smoke-slack.ts
//
// Checks: (1) a thread remembers its own earlier turn, (2) another thread does not
// see it, (3) after the agent process restarts, the thread re-attaches its session
// (session/load) and still remembers. Exit 0 = pass, 1 = fail.

import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { AcpSession } from '../bridge/acp-client.js'
import { createSlackHandler, SessionStore, type SlackIO } from '../bridge/slack/handler.js'

const cwd = process.env.CURSOR_CWD ?? mkdtempSync(join(tmpdir(), 'smoke-slack-cwd-'))
const storeFile = join(mkdtempSync(join(tmpdir(), 'smoke-slack-state-')), 'slack-sessions.json')
const posts: { threadTs: string; text: string }[] = []
const io: SlackIO = {
  botUserId: 'UBOT',
  post: async (_c, threadTs, text) => { posts.push({ threadTs, text }) },
  threadHistory: async () => [],
  log: (s) => console.log(`  ${s}`),
}
const fails: string[] = []
const last = () => posts[posts.length - 1]?.text ?? ''

function run(acp: AcpSession) {
  return createSlackHandler({
    agent: { openSession: () => acp.openSession(), loadSession: (id) => acp.loadSession(id), prompt: (t, id) => acp.prompt(t, id) },
    io,
    store: new SessionStore(storeFile),
    styleNote: 'Reply in one short line.',
  })
}

let acp = new AcpSession({ cwd, promptTimeoutMs: 180_000 })
let h = run(acp)
await h.enqueue({ channel: 'C1', ts: '100.0', user: 'U1', text: '<@UBOT> Remember this codeword: HERON-42. Reply only OK.' })
console.log(`thread A turn 1 -> ${last()}`)
await h.enqueue({ channel: 'C1', ts: '100.1', threadTs: '100.0', user: 'U1', text: '<@UBOT> What is the codeword? Reply with only the codeword.' })
console.log(`thread A turn 2 -> ${last()}`)
if (!/HERON-42/i.test(last())) fails.push('thread A did not remember its own codeword')
await h.enqueue({ channel: 'C1', ts: '200.0', user: 'U2', text: '<@UBOT> What codeword were you told? If none, reply NONE.' })
console.log(`thread B turn 1 -> ${last()}`)
if (/HERON-42/i.test(last())) fails.push('thread B leaked thread A\'s codeword')

acp.destroy() // simulate a bridge restart: new agent process, same session map on disk
acp = new AcpSession({ cwd, promptTimeoutMs: 180_000 })
h = run(acp)
await h.enqueue({ channel: 'C1', ts: '100.2', threadTs: '100.0', user: 'U1', text: '<@UBOT> After my restart: what is the codeword? Reply with only the codeword.' })
console.log(`thread A after restart -> ${last()}`)
if (!/HERON-42/i.test(last())) fails.push('thread A lost its session after restart')
if (!posts.every((p, i) => p.threadTs === ['100.0', '100.0', '200.0', '100.0'][i])) fails.push('a reply landed in the wrong thread')

acp.destroy()
console.log(fails.length ? `FAIL\n- ${fails.join('\n- ')}` : 'PASS: per-thread memory, isolation, restart re-attach')
process.exit(fails.length ? 1 : 0)
