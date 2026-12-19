import { spawnSync } from "node:child_process"
import assert from 'node:assert/strict'
import test from 'node:test'
import { acpArgs } from '../bridge/acp-client.js'

test('Codex adapter runs directly, including absolute paths with spaces', () => {
  for (const bin of ['codex-acp', '/some dir/bin/codex-acp', 'codex-acp.exe', 'codex-acp.cmd']) {
    assert.deepEqual(acpArgs(bin), [])
  }
})

test('existing ACP CLIs and unknown wrappers retain the acp subcommand', () => {
  for (const bin of ['cursor-agent', '/bin/opencode', 'kimi', 'devin', 'my-codex-acp']) {
    assert.deepEqual(acpArgs(bin), ['acp'])
  }
})


test('daemon startup skips Cursor auth for Codex and rejects cold mode', () => {
  for (const mode of ['acp', 'cold']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "import { ensureCursorSubscriptionAuth } from './bridge/auth.ts'; ensureCursorSubscriptionAuth()",
    ], {
      env: { ...process.env, CDC_AGENT_BIN: '/uninstalled/codex-acp', CDC_AGENT_MODE: mode },
      encoding: 'utf8', timeout: 10000,
    })
    assert.equal(result.status, mode === 'acp' ? 0 : 1, result.stderr)
    if (mode === 'cold') assert.match(result.stderr, /requires CDC_AGENT_MODE=acp/)
  }
})
