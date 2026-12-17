# Contributing

Thanks for helping. This project is a local-first MCP server for your own WhatsApp account. It never hosts anyone's session, and neither should a contribution.

## Setup

Requires Node.js 22.13 or newer.

```sh
git clone <your fork>
cd wamcp
npm ci
```

## Scripts

| Script | What it does |
|---|---|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest |
| `npm run check` | Lint, typecheck and tests |

## Code structure

- `src/types.ts` is the shared contract (`WhatsAppClient`, `MessageStore`, `Config`). Change it by adding, not by altering signatures.
- `src/whatsapp/` is the only place that imports Baileys. Everything else talks to the `WhatsAppClient` interface.
- `src/service.ts` renders and installs the background service (LaunchAgent, systemd user unit).
- `src/client-config.ts` renders the configuration blocks for MCP clients.
- `src/brand.ts` holds the product name: do not hard-code it elsewhere.

## Tests

Tests run against the simulated WhatsApp layer (`FakeWhatsAppClient`) and an in-memory or temporary store.

**Rule: no test connects to a real WhatsApp account or to WhatsApp servers.** Never call `makeWASocket` in a test. HTTP tests listen on `127.0.0.1` with port `0`. Service tests inject a fake file system and a fake `exec`: nothing may call `launchctl` or `systemctl` for real.

Do not commit session files, databases, tokens, phone numbers or real message content, including in fixtures.

## Style

- TypeScript strict, ESM, imports with the `.js` extension.
- No dead code, no commented-out code.
- Code, comments and user-facing messages are in English.

## Commits and pull requests

- Short imperative subject line (`Fix media download on Windows`), details in the body if needed.
- One logical change per pull request. Fill in the pull request template.
- CI must pass on Node 22 and 24 on Linux, macOS and Windows.
