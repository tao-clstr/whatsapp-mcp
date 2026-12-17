# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - Unreleased

### Added

- First release: an MCP server for your own WhatsApp account, built on Baileys, running entirely on your machine.
- 14 tools: `get_connection_status`, `list_chats`, `get_chat`, `search_contacts`, `list_messages`, `search_messages`, `get_message_context`, `list_groups`, `get_group`, `download_media`, `send_message`, `send_file`, `send_voice_message`, `mark_read`. Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and a typed output schema.
- Local SQLite message store with full-text search (FTS5, accent and case insensitive) and indexes on chat and time.
- Stdio transport by default; Streamable HTTP transport (`serve --http`) with OAuth (PKCE required), approved by an owner token, for claude.ai through a tunnel.
- CLI: `setup`, `link`, `serve`, `status`, `chats`, `search`, `messages`, `send`, `config`, `install-service`, `uninstall-service`, `logout`.
- Background service installers: macOS LaunchAgent, systemd user unit, Windows scheduled task.
- Read-only mode (`WAMCP_READ_ONLY=1`) that removes every sending tool from the server.
- Send rate limiter (`WAMCP_MAX_SENDS_PER_MINUTE`, default 10) and a send directory (`WAMCP_SEND_DIR`) that limits which files `send_file` can read.
- Names resolved for both phone and LID identifiers, so chats show names and numbers instead of raw identifiers.
- Media download with an automatic re-upload request when the link has expired (HTTP 403, 404, 410).
- On a "client outdated" (405) rejection, the latest WhatsApp Web version is fetched and the connection retried.
- Single-instance lock on the data directory, to prevent the 440 "connection replaced" disconnect.
- Docker image and Compose file for personal self-hosting, `server.json` for the official MCP registry, Homebrew formula template.
- Documentation: tunnel options for claude.ai (`docs/tunnels.md`), `SECURITY.md`, `CONTRIBUTING.md`.

[Unreleased]: https://github.com/tao-clstr/whatsapp-mcp/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/tao-clstr/whatsapp-mcp/releases/tag/v0.1.0
