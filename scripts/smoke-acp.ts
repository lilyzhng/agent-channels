#!/usr/bin/env tsx
// Smoke test for any ACP agent the bridge can drive (CDC_AGENT_BIN: cursor, kimi,
// devin, codex-acp, opencode). No Discord involved. Runs the same AcpSession the daemon uses:
//
//   tsx scripts/smoke-acp.ts                 handshake only (initialize + session/new)
//   tsx scripts/smoke-acp.ts "Reply: pong"   plus one real prompt; prints the reply
//
// Exit 0 = pass, 1 = fail. The prompt costs one model call on the agent's provider.

import { AcpSession } from '../bridge/acp-client.js'

const prompt = process.argv.slice(2).join(' ').trim()
const cwd = process.env.CURSOR_CWD ?? process.cwd()
const bin = process.env.CDC_AGENT_BIN ?? 'cursor-agent'
const t0 = Date.now()
const session = new AcpSession({ cwd, promptTimeoutMs: 180_000 })

try {
  await session.whenReady()
  console.log(`ok  ${bin} ACP handshake (${Date.now() - t0} ms)`)
  if (prompt) {
    const t1 = Date.now()
    const reply = await session.prompt(prompt)
    if (!reply) throw new Error('empty reply')
    console.log(`ok  prompt (${Date.now() - t1} ms): ${reply.slice(0, 300)}`)
  }
  session.destroy()
  process.exit(0)
} catch (e) {
  console.error(`FAIL ${bin}: ${e instanceof Error ? e.message : JSON.stringify(e)}`)
  session.destroy()
  process.exit(1)
}
