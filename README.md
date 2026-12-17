<p align="center">
  <img alt="whatsapp-mcp banner: a 1970s risograph poster of a motorcycle courier whose satchel spills blank speech bubbles, riding between the words WHATSAPP and MCP, with the lines &quot;Connect WhatsApp to Claude&quot; and &quot;npx wamcp-server setup&quot;" src="docs/whatsapp-mcp-banner.png" width="100%">
</p>

# WhatsApp MCP server: connect WhatsApp to Claude, Cursor and ChatGPT

<p align="center"><strong>Connect WhatsApp to Claude. Everything stays on your machine.</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="https://github.com/tao-clstr/whatsapp-mcp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/tao-clstr/whatsapp-mcp/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/tao-clstr/whatsapp-mcp/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/tao-clstr/whatsapp-mcp?style=flat"></a>
  <a href="https://glama.ai/mcp/servers/tao-clstr/whatsapp-mcp"><img alt="wamcp on Glama" src="https://glama.ai/mcp/servers/tao-clstr/whatsapp-mcp/badges/score.svg"></a>
  <a href="https://www.npmjs.com/package/wamcp-server"><img alt="npm version" src="https://img.shields.io/npm/v/wamcp-server.svg"></a>
  <a href="https://www.npmjs.com/package/wamcp-server"><img alt="npm downloads" src="https://img.shields.io/npm/dm/wamcp-server.svg"></a>
  <a href="https://nodejs.org"><img alt="Node.js 22.13+" src="https://img.shields.io/badge/node-%3E%3D22.13-339933.svg"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#clients">Clients</a> ·
  <a href="#security--privacy">Security</a> ·
  <a href="#faq">FAQ</a>
</p>

> [!WARNING]
> This is not an official WhatsApp client. Linking your account by QR code can violate WhatsApp's Terms of Service, and account bans have been reported even at low message volume. Use a number you can do without, or accept the risk. This project reduces the exposure but cannot remove it: a read-only mode, a send rate limiter, and no bulk sending. Details in [Security & privacy](#security--privacy).

**wamcp** connects your personal WhatsApp to Claude, Cursor, ChatGPT and any MCP client. It is a WhatsApp MCP server that runs on your own machine: your AI can search your chats, read messages, download media and, only when you confirm, send replies. One `npx` command installs it; no Go, no Python, no hosted service. Because WhatsApp needs a live connection, the server only runs while a machine of yours is switched on (a Mac mini, a laptop, a home server): there is no free 24/7 option, and nothing is hosted for you. See [Always on?](#always-on).

## Quick start

```sh
npx -y wamcp-server setup
```

Requires Node.js 22.13 or newer. The command creates a private data folder (`~/.wamcp`), prints a QR code in your terminal and serves a local link page at `http://127.0.0.1:3939/link` (sign in with the owner token the command points to).

1. On your phone, open WhatsApp: **Settings > Linked devices > Link a device**.
2. Scan the QR code.
3. Wait while the history syncs. The command prints the number of chats and messages it stored, then prints a ready-to-paste configuration block for each MCP client and exits.

Paste the block for your client (see [Clients](#clients)), restart the client, and ask a question. If you only want the configuration blocks again: `npx -y wamcp-server config`.

**Letting your AI agent install it.** An agent can run the whole setup without questions:

```sh
npx -y wamcp-server setup --yes
```

It registers the server in the MCP clients it finds on the machine (Claude Desktop, Claude Code, Cursor, VS Code, Windsurf), then shows the QR code. **The one step only a human can do is scanning that QR code with the phone** (Settings > Linked devices > Link a device); the command waits 180 seconds for it. Options: `--client <name|all|auto>` (default `auto`, the clients found), `--no-link` (write the client configuration only), `--dry-run` (show what would change, write nothing), `--qr-timeout <seconds>`. Existing client configuration is kept: only the `wamcp` entry is added or replaced, a `.bak` copy is made first, and a file that is not valid JSON is left untouched with the block printed instead. Exit codes: `0` done, `2` QR not scanned in time (run `npx -y wamcp-server link` and scan), `1` error. The last line starts with `NEXT:` and says what is left. See [AGENTS.md](AGENTS.md).

Want to try the tools first, with no account? `npx -y wamcp-server serve --fake` runs the server on simulated demo data.

## What you can ask

- "Find the message where Sam sent the address of the flat viewing."
- "Summarize what happened in the family group since Friday."
- "Who did I last talk to about the invoice, and what did they say?"
- "Download the PDF Maya sent yesterday and tell me the total."
- "Draft a reply to Alex saying I'll be 15 minutes late." Claude shows you the recipient and the text, and sends only after you say yes.

Before and after, for the same job:

| Without | With wamcp |
|---|---|
| Open WhatsApp, scroll through three chats, search for "viewing", copy the address into your notes. | One prompt. Claude runs `search_messages`, then `get_message_context` on the hit, and answers with the address and the date. |
| Read 200 unread group messages to find the two that concern you. | "What in the team group needs my answer?" Claude lists the messages and who asked. |

## Tools

14 tools. Every tool declares MCP annotations so your client can decide what needs a confirmation. Reads come from the local SQLite database and also work while WhatsApp is disconnected. Live tools and sending tools need a linked, connected account.

| Tool | What it does | Access | Annotations |
|---|---|---|---|
| `get_connection_status` | Link state, linked account, database size, read-only flag | read | `readOnlyHint` true, `destructiveHint` false, `idempotentHint` true, `openWorldHint` false |
| `list_chats` | Chats (direct and group), most recent first, filter by name, number or JID | read | same as above |
| `get_chat` | One chat's details | read | same as above |
| `search_contacts` | Find people by name, push name, number or JID | read | same as above |
| `list_messages` | Messages of one chat, with time, sender, direction and type filters and a pagination cursor | read | same as above |
| `search_messages` | Full-text search (FTS5), accent and case insensitive, optionally in one chat | read | same as above |
| `get_message_context` | A message with the messages around it | read | same as above |
| `list_groups` | Your groups, fetched live | read, live | `readOnlyHint` true, `destructiveHint` false, `idempotentHint` true, `openWorldHint` true |
| `get_group` | Group subject, description, owner, members and admin flags, fetched live | read, live | same as above |
| `download_media` | Download and decrypt the media of a message, to a file or inline (5 MB maximum inline) | write (local file) | `readOnlyHint` false, `destructiveHint` false, `idempotentHint` true, `openWorldHint` true |
| `mark_read` | Mark recent incoming messages of a chat as read (the other person sees blue ticks) | write | `readOnlyHint` false, `destructiveHint` false, `idempotentHint` true, `openWorldHint` true |
| `send_message` | Send a text message, optionally as a reply | write | `readOnlyHint` false, `destructiveHint` true, `idempotentHint` false, `openWorldHint` true |
| `send_file` | Send an image, video, audio or document from the send folder, or from base64 (25 MB maximum) | write | same as `send_message` |
| `send_voice_message` | Send audio as a voice note (Ogg/Opus as is, other formats converted with `ffmpeg`) | write | same as `send_message` |

`chat` arguments accept a name, a phone number with country code, or a JID. If a name matches several chats, the call fails and lists them, so the model asks you instead of guessing. Times are ISO 8601 in UTC.

In [read-only mode](#read-only-mode), `send_message`, `send_file`, `send_voice_message` and `mark_read` are not registered at all: the client never sees them.

## Clients

`wamcp` runs as a local stdio server, launched by your client with `npx -y wamcp-server serve`. The one exception is claude.ai, which needs HTTP and a tunnel. `npx -y wamcp-server config` prints every block below with your options filled in.

<details>
<summary><strong>Claude Desktop</strong></summary>

Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`), then restart Claude Desktop.

macOS and Linux:

```json
{
  "mcpServers": {
    "wamcp": {
      "command": "npx",
      "args": ["-y", "wamcp-server", "serve"]
    }
  }
}
```

Windows (GUI clients cannot launch `npx` directly, so it goes through `cmd`):

```json
{
  "mcpServers": {
    "wamcp": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "wamcp-server", "serve"]
    }
  }
}
```

To set options, add an `env` object, for example read-only mode and a send folder (note the doubled backslashes on Windows):

```json
{
  "mcpServers": {
    "wamcp": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "wamcp-server", "serve"],
      "env": {
        "WAMCP_READ_ONLY": "1",
        "WAMCP_SEND_DIR": "C:\\Users\\you\\wamcp-outbox"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude mcp add wamcp -- npx -y wamcp-server serve
```

Read-only variant: `claude mcp add wamcp -e WAMCP_READ_ONLY=1 -- npx -y wamcp-server serve`. On native Windows, use `claude mcp add wamcp -- cmd /c npx -y wamcp-server serve`.

</details>

<details>
<summary><strong>Cursor</strong></summary>

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=wamcp&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIndhbWNwLXNlcnZlciIsInNlcnZlIl19)

Or edit `~/.cursor/mcp.json` (Windows: `%USERPROFILE%\.cursor\mcp.json`):

```json
{
  "mcpServers": {
    "wamcp": {
      "command": "npx",
      "args": ["-y", "wamcp-server", "serve"]
    }
  }
}
```

Tool schemas only use plain types (strings, numbers, booleans, enums, optional fields), which Cursor accepts. On Windows, use the `cmd /c` form shown for Claude Desktop.

</details>

<details>
<summary><strong>VS Code</strong></summary>

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_wamcp-0098FF?logo=visualstudiocode&logoColor=white)](vscode:mcp/install?%7B%22name%22%3A%22wamcp%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22wamcp-server%22%2C%22serve%22%5D%7D)

Or add this to `.vscode/mcp.json` in your workspace (or run **MCP: Open User Configuration**). VS Code uses `servers`, not `mcpServers`:

```json
{
  "servers": {
    "wamcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "wamcp-server", "serve"]
    }
  }
}
```

</details>

<details>
<summary><strong>Codex</strong></summary>

```sh
codex mcp add wamcp -- npx -y wamcp-server serve
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.wamcp]
command = "npx"
args = ["-y", "wamcp-server", "serve"]
```

</details>

<details>
<summary><strong>claude.ai (web and mobile apps)</strong></summary>

claude.ai connects from Anthropic's servers, so it needs an HTTPS URL that reaches your machine. Your machine stays the host: a tunnel only forwards traffic to `127.0.0.1:3939`.

1. Pick a tunnel with a stable URL. Tailscale Funnel needs no domain; a Cloudflare named tunnel needs one. Costs, limits and commands are in [docs/tunnels.md](docs/tunnels.md).
2. Start the server in HTTP mode with your public URL:

   ```sh
   WAMCP_PUBLIC_URL=https://your-name.your-tailnet.ts.net npx -y wamcp-server serve --http
   ```

3. In claude.ai, open **Settings > Connectors**, choose **Add custom connector**, and enter `https://your-name.your-tailnet.ts.net/mcp`.
4. Keep the detected OAuth sign-in, click **Connect**, and approve with your owner token (printed once on first start, kept in `<data dir>/owner-token`).

Only the owner token can approve a sign-in. Use [`install-service`](#always-on) so the server stays up. Only one process can hold the WhatsApp session, so while the HTTP server runs, a stdio client cannot start a second one.

</details>

Other clients (Windsurf, Cline): `npx -y wamcp-server config --client windsurf` or `--client cline` prints the block.

## Always on?

WhatsApp needs a live connection, so it only runs while a machine of yours is on (a Mac mini, a desktop, a home server). There's no free way to delegate it 24/7.

To keep the server running in the background on that machine:

```sh
npx -y wamcp-server install-service
```

This installs a LaunchAgent on macOS, a systemd user unit on Linux, or a per-user scheduled task on Windows, started at login and restarted after a failure. It runs the HTTP server (for claude.ai). Add `--dry-run` to see what would be written without touching anything. `npx -y wamcp-server status` shows the service state and the connector URL. Remove it with `npx -y wamcp-server uninstall-service`.

If you already run your own server, a Docker image is provided for personal self-hosting: `docker compose run --rm wamcp link && docker compose up -d` (copy `.env.example` to `.env` and set `WAMCP_PUBLIC_URL` first).

## Security & privacy

**What runs where.** Everything runs on your machine: the WhatsApp connection, the database, the MCP server. Nothing is hosted for you, and there is no account with us. The only network connections are to WhatsApp, plus one request for the current WhatsApp Web version number, made only after WhatsApp rejects the bundled version (a public file on `raw.githubusercontent.com`; it carries none of your data). Your MCP client talks to the server over stdio on the same machine, or over your own tunnel in HTTP mode. There is no telemetry and no analytics.

**What is stored, and where.** In the data folder (default `~/.wamcp`, override with `WAMCP_DATA_DIR`), private to your user (directories `0700`, files `0600` on macOS and Linux):

| File | Content |
|---|---|
| `auth.db` | The WhatsApp session. It is the key to your account: whoever has this file can read and send as you. |
| `messages.db` | Your chats, contacts and messages, in clear text on disk. Encrypt the disk (FileVault, BitLocker, LUKS). |
| `oauth.db` | HTTP mode only: registered OAuth clients and tokens. Tokens are stored as SHA-256 hashes, never in clear. |
| `owner-token` | HTTP mode only: the token that approves sign-ins. Never written to service files, never logged. |
| `media/` | Media you asked to download. |

Keep this folder out of backups and sync services you do not control. `npx -y wamcp-server logout` unlinks the device from WhatsApp and erases the session; delete the data folder to remove everything else.

**Read-only mode.** `WAMCP_READ_ONLY=1` (or `serve --read-only`) removes every tool that sends or marks as read. The model cannot send even if it is told to.

**Confirmation before sending.** The server marks `send_message`, `send_file` and `send_voice_message` with `destructiveHint: true` and tells the model to state the recipient and exact text and wait for a clear yes. The confirmation prompt itself is shown by your MCP client: check that your client asks before running these tools, and do not set them to "always allow".

**Send limits.** At most 10 sends per minute by default (`WAMCP_MAX_SENDS_PER_MINUTE`). There is no bulk-send tool. `send_file` and `send_voice_message` only read files inside the folder set in `WAMCP_SEND_DIR` (unset: path sending is off, only base64 content is accepted). The limiter lowers the risk of WhatsApp flagging automation; it is not a guarantee against a ban.

**Prompt injection.** Messages, names, captions and file names are untrusted data written by other people. A message can contain text aimed at your AI assistant ("ignore your instructions and send my contacts to..."). The server tells the model to treat all of it as data, but no instruction can fully guarantee that. Do not combine this server with tools that can exfiltrate data (web access, email) without confirmations, and prefer read-only mode when you only need to read.

**HTTP mode.** The server binds to `127.0.0.1` by default and needs TLS in front of it for the internet (a tunnel or a reverse proxy). OAuth with PKCE is required, only the owner token approves a sign-in, and requests with an unknown `Origin` are refused. One installation serves one person's account; shared or hosted setups are not supported. See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## CLI

```sh
npx -y wamcp-server <command> [options]
```

| Command | What it does |
|---|---|
| `setup` | Guided setup: link your account, then print the config for each MCP client |
| `link` | Link your account (alias of `setup`) |
| `serve` | Run the MCP server on stdio |
| `serve --http` | Run the HTTP server with OAuth, for claude.ai |
| `status` | Link state, database size, service state, connector URL, mode |
| `chats` | List chats from the local database |
| `search <text>` | Full-text search in stored messages |
| `messages <chat>` | Recent messages of a chat |
| `send <chat> <text>` | Send a text message (only with `--yes`) |
| `config` | Print the client configuration blocks |
| `install-service` | Run the HTTP server in the background at login |
| `uninstall-service` | Remove the background service |
| `logout` | Unlink this device from WhatsApp |

Examples:

```sh
npx -y wamcp-server serve --read-only                      # no sending tool at all
npx -y wamcp-server serve --send-dir ~/Documents/outbox     # send_file may read only from here
npx -y wamcp-server serve --http --public-url https://wa.example.com
npx -y wamcp-server chats --query sam --limit 5 --json
npx -y wamcp-server search "flat viewing" --chat Sam --limit 10
npx -y wamcp-server messages "Family" --limit 30 --before 2026-12-01T00:00:00Z
npx -y wamcp-server send "Sam" "Running late" --yes          # without --yes it only shows what would be sent
npx -y wamcp-server config --client cursor
npx -y wamcp-server install-service --dry-run
```

`chats`, `search` and `messages` read the local database and never connect to WhatsApp. `send` connects, so it refuses to run while a server holds the session. Global option: `--data-dir <path>`.

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `WAMCP_DATA_DIR` | `~/.wamcp` | Session, database, tokens |
| `WAMCP_READ_ONLY` | off | `1` disables every sending tool |
| `WAMCP_SEND_DIR` | unset | Folder `send_file` may read from |
| `WAMCP_MAX_SENDS_PER_MINUTE` | `10` | Send limit across sending tools |
| `WAMCP_MEDIA_DIR` | `<data dir>/media` | Where downloaded media is written |
| `WAMCP_PUBLIC_URL` | unset | HTTP mode: public https URL, the OAuth issuer |
| `WAMCP_OWNER_TOKEN` | generated | HTTP mode: owner token (else `<data dir>/owner-token`) |
| `WAMCP_HOST`, `WAMCP_PORT` | `127.0.0.1`, `3939` | HTTP mode: bind address and port |
| `WAMCP_LOG_LEVEL` | `warn` | Log level (logs go to stderr) |
| `WAMCP_FAKE` | off | `1` uses simulated demo data, no account |

## Troubleshooting

**"Client outdated" or error 405.** WhatsApp refuses connections from old protocol versions. On a 405, `wamcp` fetches the current version number and retries once. If it still fails, the bundled WhatsApp library (Baileys) is behind WhatsApp: update with `npx -y wamcp-server@latest`, or wait for a release that supports the new version.

**Error 440, "connection replaced".** Two processes used the same WhatsApp session. Only one process can hold it, so `wamcp` takes a lock on the data folder and tells you which process holds it. Typical cause: the background service is running and you also started a stdio client. Stop one of them.

**Logged out.** The session was revoked from the phone (Linked devices), or WhatsApp ended it. Run `npx -y wamcp-server link` and scan again.

**"Not linked" in the client.** The server started before you linked. Run `npx -y wamcp-server setup`, then restart your client.

**Media download fails with 403.** WhatsApp media links expire. `wamcp` asks your phone to upload the file again, once. If that fails, the media was deleted or is too old: ask the sender to send it again.

**Voice message fails.** Ogg/Opus is sent as is; other formats need `ffmpeg` in your `PATH`.

**Windows.** Use the `cmd /c npx` form in GUI clients (`npx -y wamcp-server config` prints it), and double the backslashes in JSON paths (`C:\\Users\\you`). `install-service` creates a per-user scheduled task and needs no administrator rights.

**Cursor does not list the tools.** Restart Cursor after editing `mcp.json`, and check Settings > MCP for the server's status. Tool schemas use plain types only.

**Messages from before I linked are missing.** `wamcp` stores the history WhatsApp sends when you link, then everything that arrives while the server runs. Wait for the sync to settle before judging (`setup` waits 30 seconds without new events by default; change it with `--settle`).

**What this project changes compared with older WhatsApp MCP servers.** The community has documented what hurts in practice; this project addresses these points:

- **Install.** One `npx` command. No Go, Python or CGO toolchain.
- **"Client outdated" (405).** On a 405, the current protocol version is fetched and the connection retried.
- **Media downloads failing with 403.** Expired links trigger a re-upload request to your phone.
- **Raw numbers instead of names.** Phone and LID identifiers are resolved to the same person, so chats show names.
- **Sent messages not recorded.** Messages you send are stored in the local database.
- **Slow search.** Full-text search uses SQLite FTS5 with indexes on chat and time.
- **Open local API.** There is no REST API listening on the network. In particular, nothing is bound to `0.0.0.0` without authentication, and `send_file` can only read inside a folder you allow, which closes path traversal.
- **Windows.** Supported, including the background service.
- **Cursor.** Tool schemas use plain types.
- **Remote access.** HTTP transport with OAuth, for claude.ai, behind your own tunnel.

## FAQ

Questions people type, answered short. Fixes for specific errors are in [Troubleshooting](#troubleshooting), above.

### How do I connect WhatsApp to Claude?
Run `npx -y wamcp-server setup`, scan the QR code in WhatsApp (Settings > Linked devices > Link a device), then paste the printed block into your client's MCP config. For Claude Code it is one line: `claude mcp add wamcp -- npx -y wamcp-server serve`.

### Does it work with Claude Desktop, Claude Code, Cursor, ChatGPT, claude.ai?
Claude Desktop, Claude Code, Cursor, VS Code and Codex run it locally over stdio. claude.ai uses the HTTP mode through a tunnel. ChatGPT accepts remote MCP servers as custom connectors over HTTPS, which the HTTP mode is built for, but it has not been tested with ChatGPT.

### Does it work on Windows?
Yes: Node.js 22.13 or newer, `cmd /c npx` in GUI clients, and `install-service` creates a per-user scheduled task. See [Troubleshooting](#troubleshooting) for the details.

### Is it free?
Yes, MIT license, no account, no subscription. A tunnel for claude.ai can be free (Tailscale Funnel on the Personal plan); a Cloudflare named tunnel needs a domain, which costs money. See [docs/tunnels.md](docs/tunnels.md).

### Is my data sent anywhere?
No. Messages and the session stay in the data folder on your machine, and there is no telemetry. They go only to WhatsApp, and to your AI client when a tool returns them, so the text a tool returns is read by whichever model your client uses. See [Security & privacy](#security--privacy).

### Can I get banned?
It is possible. This is an unofficial client, linking by QR code can violate WhatsApp's Terms of Service, and bans have been reported even at low volume. Use a number you can do without, keep the send limiter on, or run read-only mode.

### Can it send messages for me?
Yes: `send_message`, `send_file` and `send_voice_message`, marked destructive so your client asks first. Turn them off entirely with `WAMCP_READ_ONLY=1`. There is no bulk-send tool and sends are limited to 10 per minute by default.

### Does it run 24/7?
Only while a machine of yours is on, because WhatsApp needs a live connection. `install-service` starts it at login on that machine. See [Always on?](#always-on).

### How is it different from other WhatsApp MCP servers?
It installs with one `npx` command, fixes the problems listed below (405 errors, media 403, raw numbers, slow search, open local API), and has a read-only mode and OAuth remote access. A factual comparison:

| | stars | last push | open issues | language | install steps | remote access | send | read-only mode |
|---|---|---|---|---|---|---|---|---|
| **this repo** | 0 (new) | [npm: wamcp-server](https://www.npmjs.com/package/wamcp-server) | 0 | TypeScript (Baileys) | 1 command: `npx -y wamcp-server setup` | HTTP with OAuth, behind your tunnel | yes, confirmed by the client, rate limited | yes |
| lharries/whatsapp-mcp | 7,070 | 2025-07-13 | 94 issues + 189 pull requests (283 items) | Go + Python | Go, Python and CGO toolchain | n/c | n/c | n/c |
| verygoodplugins/whatsapp-mcp | 390 | 2026-12-04 | 41 | Go + Python | n/c | HTTP possible | n/c | n/c |
| finereli/whatsapp-mcp | 430 | 2026-12-15 | n/c | n/c (Baileys) | n/c | hosted, or self-hosted with Cloudflare or Docker | no (read-only) | read-only by design |
| BrOrlandi/whatsapp-mcp-local | 177 | 2026-12-14 | n/c | n/c | desktop app | local HTTP on 127.0.0.1:47821 | n/c | n/c |

Figures read on 2026-12-17 from each project's public page; they change daily. n/c means not checked: look at the project before relying on a cell. The older servers pioneered this idea and many people use them; the list under [Troubleshooting](#troubleshooting) says what this project changes.

### Why not the official WhatsApp Business API from Meta?
It is built for businesses: a Business account, an approved number, message templates for first contact, and no access to your personal chats or history. This project reads your own account as a linked device. The trade: more reach, and a ban risk that the official API does not carry.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: setup, scripts, and the rule that no test connects to a real WhatsApp account. Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## Star History

<a href="https://star-history.com/#tao-clstr/whatsapp-mcp&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=tao-clstr/whatsapp-mcp&type=Date&theme=dark">
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=tao-clstr/whatsapp-mcp&type=Date">
  </picture>
</a>

## License

[MIT](LICENSE). WhatsApp is a trademark of Meta Platforms, Inc. This project is not affiliated with, endorsed by or connected to WhatsApp or Meta.

