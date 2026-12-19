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
