// Unit tests for the Slack transport. Run: npm test
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { allowed, buildSlackPrompt, chunkForSlack, parseIdList, stripBotMention, threadKey, toSlackMrkdwn } from '../bridge/slack/format.js'
import { createSlackHandler, SessionStore, type Agent, type SlackIO } from '../bridge/slack/handler.js'

test('threadKey: replies share the parent key, top-level messages start their own', () => {
  assert.equal(threadKey('C1', '200.1', '100.1'), 'C1:100.1')
  assert.equal(threadKey('C1', '100.1'), 'C1:100.1')
})

test('stripBotMention removes only the bot mention', () => {
  assert.equal(stripBotMention('<@UBOT> check <@U2> please', 'UBOT'), 'check <@U2> please')
  assert.equal(stripBotMention('<@UBOT>', 'UBOT'), '')
})

test('toSlackMrkdwn converts bold, links, headings, strike; leaves code blocks alone', () => {
  assert.equal(toSlackMrkdwn('**hi** [doc](https://x.io/a) ~~old~~'), '*hi* <https://x.io/a|doc> ~old~')
  assert.equal(toSlackMrkdwn('## Title'), '*Title*')
  assert.equal(toSlackMrkdwn('```\n**raw**\n```'), '```\n**raw**\n```')
})

test('chunkForSlack splits long text on line breaks, keeps short text whole', () => {
  assert.deepEqual(chunkForSlack('short'), ['short'])
  const para = 'a'.repeat(60)
  const chunks = chunkForSlack(Array(10).fill(para).join('\n\n'), 200)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every((c) => c.length <= 200))
  assert.equal(chunks.join('').replace(/\s/g, ''), 'a'.repeat(600))
  assert.deepEqual(chunkForSlack('   '), [])
})

test('buildSlackPrompt: style note and history only on the first turn', () => {
  const history = [{ user: 'U1', text: 'labels look off', isBot: false }]
  const first = buildSlackPrompt({ text: 'why?', user: 'U2', channel: 'C1', firstTurn: true, history, styleNote: 'Be brief.' })
  assert.match(first, /^Be brief\./)
  assert.match(first, /<@U1>: labels look off/)
  const later = buildSlackPrompt({ text: 'and now?', user: 'U2', channel: 'C1', firstTurn: false, history, styleNote: 'Be brief.' })
  assert.doesNotMatch(later, /Be brief|labels look off/)
  assert.match(later, /\[slack channel=C1 user=<@U2>\]\nand now\?$/)
})

test('parseIdList / allowed: empty list allows everyone', () => {
  assert.equal(allowed(parseIdList(''), 'C9'), true)
  assert.equal(allowed(parseIdList('C1, C2'), 'C2'), true)
  assert.equal(allowed(parseIdList('C1,C2'), 'C9'), false)
})

// ---- handler, with a fake agent and fake Slack ----

function fakes(opts: { loadable?: Set<string>; failOn?: string } = {}) {
  let n = 0
  const prompts: { text: string; sessionId?: string }[] = []
  const posts: { channel: string; threadTs: string; text: string }[] = []
  const opened: string[] = []
  const loaded: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const agent: Agent = {
    openSession: async () => { const id = `s${++n}`; opened.push(id); return id },
    loadSession: async (id) => { loaded.push(id); return opts.loadable?.has(id) ?? false },
    prompt: async (text, sessionId) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      prompts.push({ text, sessionId })
      if (opts.failOn && text.includes(opts.failOn)) throw new Error('agent crashed')
      return `**reply** to ${sessionId}`
    },
  }
  const io: SlackIO = {
    botUserId: 'UBOT',
    post: async (channel, threadTs, text) => { posts.push({ channel, threadTs, text }) },
    threadHistory: async () => [{ user: 'U1', text: 'earlier', isBot: false }],
  }
  return { agent, io, prompts, posts, opened, loaded, stats: () => ({ maxInFlight }) }
}

test('handler: one session per thread, replies land in the thread, mrkdwn applied', async () => {
  const f = fakes()
  const h = createSlackHandler({ agent: f.agent, io: f.io, store: new SessionStore() })
  await h.enqueue({ channel: 'C1', ts: '1.0', user: 'U1', text: '<@UBOT> first' })
  await h.enqueue({ channel: 'C1', ts: '1.1', threadTs: '1.0', user: 'U1', text: '<@UBOT> follow-up' })
  await h.enqueue({ channel: 'C1', ts: '2.0', user: 'U2', text: '<@UBOT> other thread' })
  assert.deepEqual(f.opened, ['s1', 's2'])
  assert.deepEqual(f.prompts.map((p) => p.sessionId), ['s1', 's1', 's2'])
  assert.deepEqual(f.posts.map((p) => p.threadTs), ['1.0', '1.0', '2.0'])
  assert.equal(f.posts[0].text, '*reply* to s1')
})

test('handler: tagged mid-thread, the first prompt carries the thread history', async () => {
  const f = fakes()
  const h = createSlackHandler({ agent: f.agent, io: f.io, store: new SessionStore() })
  await h.enqueue({ channel: 'C1', ts: '5.2', threadTs: '5.0', user: 'U2', text: '<@UBOT> what do you think?' })
  assert.match(f.prompts[0].text, /Earlier messages in this Slack thread:\n- <@U1>: earlier/)
})

test('handler: prompts never overlap, even when messages arrive together', async () => {
  const f = fakes()
  const h = createSlackHandler({ agent: f.agent, io: f.io, store: new SessionStore() })
  await Promise.all([1, 2, 3, 4].map((i) => h.enqueue({ channel: 'C1', ts: `${i}.0`, user: 'U1', text: `<@UBOT> m${i}` })))
  while (h.pending) await new Promise((r) => setTimeout(r, 5))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(f.prompts.length, 4)
  assert.equal(f.stats().maxInFlight, 1)
})

test('handler: after a restart, a known thread re-attaches its session', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'slack-store-')), 'sessions.json')
  const f1 = fakes()
  await createSlackHandler({ agent: f1.agent, io: f1.io, store: new SessionStore(file) })
    .enqueue({ channel: 'C1', ts: '1.0', user: 'U1', text: '<@UBOT> hi' })
  // New process: the store reloads from disk and the agent can load s1.
  const f2 = fakes({ loadable: new Set(['s1']) })
  await createSlackHandler({ agent: f2.agent, io: f2.io, store: new SessionStore(file) })
    .enqueue({ channel: 'C1', ts: '1.1', threadTs: '1.0', user: 'U1', text: '<@UBOT> again' })
  assert.deepEqual(f2.loaded, ['s1'])
  assert.deepEqual(f2.opened, [])
  assert.equal(f2.prompts[0].sessionId, 's1')
  assert.doesNotMatch(f2.prompts[0].text, /Earlier messages/)
})

test('handler: if the old session cannot load, a fresh one opens with history', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'slack-store-')), 'sessions.json')
  const f1 = fakes()
  await createSlackHandler({ agent: f1.agent, io: f1.io, store: new SessionStore(file) })
    .enqueue({ channel: 'C1', ts: '1.0', user: 'U1', text: '<@UBOT> hi' })
  const f2 = fakes()
  await createSlackHandler({ agent: f2.agent, io: f2.io, store: new SessionStore(file) })
    .enqueue({ channel: 'C1', ts: '1.1', threadTs: '1.0', user: 'U1', text: '<@UBOT> again' })
  assert.deepEqual(f2.opened, ['s1'])
  assert.match(f2.prompts[0].text, /Earlier messages/)
})

test('handler: an agent failure is reported in the thread and the queue keeps going', async () => {
  const f = fakes({ failOn: 'boom' })
  const h = createSlackHandler({ agent: f.agent, io: f.io, store: new SessionStore() })
  await h.enqueue({ channel: 'C1', ts: '1.0', user: 'U1', text: '<@UBOT> boom' })
  await h.enqueue({ channel: 'C1', ts: '2.0', user: 'U1', text: '<@UBOT> fine' })
  assert.match(f.posts[0].text, /^Sorry, that failed: agent crashed/)
  assert.equal(f.posts[1].text, '*reply* to s2')
})

test('handler: a message that is only the mention is ignored', async () => {
  const f = fakes()
  const h = createSlackHandler({ agent: f.agent, io: f.io, store: new SessionStore() })
  await h.enqueue({ channel: 'C1', ts: '1.0', user: 'U1', text: '<@UBOT>' })
  assert.equal(f.prompts.length, 0)
  assert.equal(f.posts.length, 0)
})
