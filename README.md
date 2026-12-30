# pi-telegram-2

A fork of [Mario Zechner's pi-telegram](https://github.com/badlogic/pi-telegram), a Telegram DM bridge for Pi.

## What’s improved over the original
- **Follow terminal work from Telegram.** While connected and paired, the bridge shows typing, forwards visible assistant replies (including progress before tool calls), and reports final errors. It doesn't forward terminal prompts, thinking, or raw tool output.
- **One local session per bot.** A second Pi session is refused before it starts polling. Ownership survives `/reload` and `/new`, including when you start a fresh conversation from Telegram.
- **Use portable and separate Pi profiles.** Configuration and downloads follow Pi's active agent directory.
- **Keep replies intact.** Long messages no longer split Unicode code points, and the bridge sends the final text even when the turn produced no streaming preview.

![Upstream pi-telegram screenshot](screenshot.png)

## Install from a checkout

Requires Node.js 22.19 or later and Pi 1.12 or a later compatible 1.x release. Disable or remove upstream `pi-telegram` first: both versions register the same bridge commands and tool.

```bash
pi install .
```

Or try the fork for a single run from its checkout:

```bash
pi -e ./index.ts
```

## Configure

### Telegram

1. Open [@BotFather](https://t.me/BotFather)
2. Run `/newbot`
3. Pick a name and username
4. Copy the bot token

### pi

Start pi, then run:

```bash
/telegram-setup
```

Paste the bot token when prompted.

The extension stores `telegram.json` in Pi's active agent directory. This is `~/.pi/agent` by default, or the directory selected by `PI_CODING_AGENT_DIR` or `--agent-dir`. If you already configured the bot under the old path, copy the existing file into the active agent directory before connecting. Keep the file private: it contains the bot token.

## Connect a pi session

The Telegram bridge is session-local. Connect it in the Pi session that should own the bot:

```bash
/telegram-connect
```

A second local session using this fork cannot connect to the same bot. On Windows this applies across local Pi installations; on other platforms it applies to sessions sharing the same home directory. It does not coordinate with other hosts or clients that do not use this lock.

The connection survives `/reload` and `/new` in the same Pi process. To move it to a different process or to stop forwarding console replies, disconnect first:

```bash
/telegram-disconnect
```

Run these `/telegram-*` commands in the Pi console, not in the Telegram chat. If a connection is refused, Pi shows a warning and the footer stays `disconnected`. To check the reason again:

```bash
/telegram-status
```

## Pair your Telegram account

After token setup and `/telegram-connect`:

1. Open the DM with your bot in Telegram
2. Send `/start`

The first DM user becomes the allowed Telegram user for the bridge. The extension only accepts messages from that user.

## Usage

Chat with your bot in Telegram DMs.

While the console session is connected and paired, the bot shows Telegram's typing indicator while Pi works on a console prompt. It sends completed assistant text messages (including progress before tool calls) and final model errors, such as a subscription quota limit. Errors that Pi automatically recovers from are not sent. Console prompts, thinking, and raw tool output are not forwarded. Use `/telegram-disconnect` before starting a turn you want to keep local.

### Send text

Send any message in the bot DM. It is forwarded into pi with a `[telegram]` prefix.

### Send images and files

Send images, albums, or files in the DM.

The extension:
- downloads them to `tmp/telegram` under Pi's active agent directory
- includes local file paths in the prompt
- forwards inbound images as image inputs to pi

### Ask for files back

If you ask pi for a file or generated artifact, pi should call the `telegram_attach` tool. The extension then sends those files with the next Telegram reply.

Examples:
- `summarize this image`
- `read this README and summarize it`
- `write me a markdown file with the plan and send it back`
- `generate a shell script and attach it`

### Stop a run

In Telegram, send:

```text
stop
```

or:

```text
/stop
```

That aborts the active pi turn.

### Start a fresh Pi session

Send `/new` (or `/new-session`) in your paired Telegram DM. Pi switches to a blank conversation in the same process, reloads the enabled extensions, and reconnects the Telegram bridge. The previous saved conversation remains available through `/resume` in the terminal. The command is refused while Pi is busy or Telegram messages are queued.

From the terminal, use Pi's built-in `/new` or the bridge's `/new-session`. If the bridge was connected, it stays connected after the switch; if it was disconnected, it stays disconnected. This does not start a parallel Pi process or copy arbitrary in-memory extension state.

### Queue follow-ups

If you send more Telegram messages while pi is busy, they are queued and processed in order.

## Streaming

The extension streams assistant text previews back to Telegram while pi is generating.

It tries Telegram draft streaming first with `sendMessageDraft`. If that is not supported for your bot, it falls back to `sendMessage` plus `editMessageText`.

## Notes

- Replies are sent as normal Telegram messages, not quote-replies
- Long replies are split below Telegram's 4096 character limit
- Outbound files are sent via `telegram_attach`

## Develop or package

```sh
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

Pi loads the TypeScript entry point directly; there is no build step. Tests use a temporary profile and mock Telegram, so they don't need a bot token.

## License

[MIT](LICENSE). See the [original build session](https://pi.dev/session/#14acfe07b7844c8abec55ed9fbddc17f) for the upstream project.
