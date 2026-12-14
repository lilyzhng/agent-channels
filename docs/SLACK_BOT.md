# Slack setup

`npm run bridge:slack` connects any ACP agent (Cursor, Kimi, Devin, OpenCode) to Slack.
@mention the bot in a channel, or DM it; it replies in the thread.

```
Slack @bot  →  bridge (Socket Mode)  →  <CDC_AGENT_BIN> acp  →  reply in the same thread
```

- **Socket Mode:** the machine only connects out to Slack. No public URL, works inside a company network.
- **One agent session per Slack thread.** A follow-up in the thread continues the same context; other threads don't see it. If the bot is first tagged mid-thread, the earlier messages go into its first prompt.
- **Survives restarts:** the thread-to-session map is saved in `$CDC_STATE_DIR/slack-sessions.json`, and the bridge re-attaches with ACP `session/load` (OpenCode supports it). If an agent can't load a session, the thread starts a fresh one with the thread history.
- **Serial:** one prompt at a time across all threads, same as the Discord bridge. Fine for a team channel; a busy workspace would need several agent processes.

## 1. Create the Slack app

At https://api.slack.com/apps → **Create New App** → **From a manifest**, paste:

```yaml
display_information:
  name: Agent
features:
  bot_user:
    display_name: agent
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read   # @mentions in channels
      - chat:write          # reply in threads
      - channels:history    # read the thread when tagged mid-thread (public channels)
      - groups:history      # same, private channels
      - im:history          # DMs
      - reactions:write     # 👀 on messages it picked up
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
  socket_mode_enabled: true
```

Then:
1. **Basic Information → App-Level Tokens → Generate**, scope `connections:write`. This is `SLACK_APP_TOKEN` (`xapp-...`).
2. **Install App** to the workspace (a workspace admin may need to approve). The Bot User OAuth Token is `SLACK_BOT_TOKEN` (`xoxb-...`).
3. Invite the bot to its channel: `/invite @agent`.

## 2. Configure and run

```bash
export CDC_STATE_DIR=~/.agent-channels/slack-mybot
mkdir -p $CDC_STATE_DIR
cat > $CDC_STATE_DIR/.env <<'EOF'
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_ALLOWED_CHANNELS=C0123456789
EOF
chmod 600 $CDC_STATE_DIR/.env

export CDC_AGENT_BIN=$(which opencode)   # or kimi / agent / devin
export CURSOR_CWD=/path/to/agent/workspace   # where AGENTS.md lives
npm run bridge:slack
```

| Variable | Meaning |
|---|---|
| `SLACK_BOT_TOKEN` | `xoxb-...`, required |
| `SLACK_APP_TOKEN` | `xapp-...` with `connections:write`, required |
| `SLACK_ALLOWED_CHANNELS` | Comma-separated channel IDs. Empty = any channel the bot is in |
| `SLACK_ALLOWED_USERS` | Comma-separated user IDs. Empty = anyone who can reach the bot |
| `CDC_SLACK_STYLE` | Note sent on each thread's first turn. Default: short replies, Slack formatting |
| `CURSOR_AGENT_TIMEOUT_MS` | Per-prompt timeout, default 20 minutes |

Channel ID: open the channel → channel name → bottom of the About tab.

## 3. Always on

Run it under systemd like the Discord bridge (`examples/systemd/`), with `ExecStart` pointing at
`npm run bridge:slack` and `Restart=always`. If the agent process dies mid-turn, the bridge drops it
and starts a fresh one on the next message.

## Check it without Slack

```bash
CDC_AGENT_BIN=$(which opencode) npm run smoke-slack   # real agent, fake Slack: memory, isolation, restart
npm test                                              # unit tests, no agent needed
```

## Safety

The bridge auto-approves the agent's permission prompts, as the Discord bridge does. On a shared
or company machine, restrict what the agent can do in the agent's own config (for OpenCode,
`permission` in `opencode.json`), and set `SLACK_ALLOWED_CHANNELS`.
