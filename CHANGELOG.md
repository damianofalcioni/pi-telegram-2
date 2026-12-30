# Changelog

## 0.1.0-fork.1

First standalone fork release, based on `badlogic/pi-telegram` 0.1.0.

- Use Pi’s active profile for Telegram configuration and downloads.
- Mirror completed terminal assistant messages and final errors to the paired Telegram DM.
- Preserve the connection across `/reload` and `/new`; start a fresh session from Telegram with `/new` or `/new-session`.
- Queue Telegram prompts until Pi settles, keep Unicode code points intact when splitting replies, and send final text even without a streaming preview.
- Target Pi 1.12 with the current Pi and TypeBox package names.
- Refuse a second local Pi session for the same bot before polling. Retain ownership across `/reload` and `/new`; disconnecting or exiting releases it.
- Show connect and disconnect feedback. When ownership prevents a connection, keep the footer `disconnected` and explain the refusal in the warning and `/telegram-status`.
- Keep Telegram replies routed through Pi’s automatic provider retries, and report a provider error only if the run ultimately fails.
