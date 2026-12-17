# Security policy

## Reporting a vulnerability

Report privately through GitHub Security Advisories: open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue.

Include the affected version, how to reproduce, and the impact. Never include a real token, session file, phone number or message content.

Targets (best effort, this is a volunteer project):

- Acknowledgement within 7 days.
- Assessment and a fix or mitigation plan within 30 days.
- Coordinated disclosure: a fix is released before details are published, and reporters are credited if they wish.

## Scope

In scope: the code in this repository, its default configuration, the Docker image and the service files it generates (authentication, authorization, token handling, path handling in `send_file` and media downloads, request validation in HTTP mode).

Out of scope: vulnerabilities in WhatsApp itself, in Baileys or in other dependencies (report those upstream; we will update), your tunnel or reverse proxy, your MCP client, and denial of service that needs local access.

## Threat model

- **The WhatsApp session is the key to the account.** Whoever holds the files in the data directory can read and send as you. The directory is private to your user; keep it out of backups you do not control and out of images and repositories.
- **The owner token is the only gate in HTTP mode.** Only the owner authorizes the OAuth flow. The token is stored in `<data dir>/owner-token`, never in service files, and never logged. If it leaks, delete the file and restart to generate a new one.
- **Personal self-hosting only.** One installation serves one person's own account, on a machine that person controls. Exposing the server on the internet requires TLS in front of it (a tunnel or a reverse proxy).
- **Shared or hosted deployments are not supported.** Running one instance for several people, or hosting other people's sessions, is outside this project's model. Reports that only apply to such setups are not treated as vulnerabilities.
- Message content is untrusted input: an incoming message can contain instructions aimed at the AI assistant (prompt injection). Use `WAMCP_READ_ONLY=1` and `WAMCP_SEND_DIR` to limit what a compromised conversation can do.
