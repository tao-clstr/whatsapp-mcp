# Reaching claude.ai: tunnel options

claude.ai connects to a custom connector from Anthropic's servers, so the HTTP mode of this server must be reachable on the public internet over HTTPS (port 443). Your machine stays the host: a tunnel only forwards traffic to `127.0.0.1:3939`. Pick a tunnel that gives you a **stable URL**, because the URL is also the OAuth issuer (`WAMCP_PUBLIC_URL`) and you register it once in claude.ai.

All facts below were read in the official documentation on 2026-12-17. Prices and limits change: check the linked pages before relying on them. No tunnel was started and no account was created to write this page.

## Summary

| Option | Cost | Stable URL | Needs your own domain | Verdict |
|---|---|---|---|---|
| Tailscale Funnel | Free Personal plan ($0, non-commercial use, up to 6 users) | Yes, `<machine>.<tailnet>.ts.net` | No | Simplest without a domain |
| Cloudflare named tunnel | Tunnel included in the Zero Trust Free plan ($0); a domain is not free | Yes, your hostname | Yes (a website added to Cloudflare) | Best if you already own a domain |
| Cloudflare quick tunnel (`trycloudflare.com`) | Free | No, changes at every start | No | Not suitable |
| ngrok | Free account includes one static dev domain | Yes, `<name>.ngrok-free.dev` | No | Alternative |

## Tailscale Funnel

Sources: <https://tailscale.com/kb/1223/funnel>, <https://tailscale.com/pricing>

- Cost: Funnel is available on all plans (page says "all plans"); it is in beta. The Personal plan is $0 "free forever" for non-commercial use, up to 6 users. The pricing page did not show clearly whether Funnel is listed under Personal, so confirm in the plan comparison.
- URL: stable, a name in your tailnet domain such as `https://<machine>.<tailnet>.ts.net`. Funnel only works with DNS names in your tailnet domain, over TLS.
- Limits: public ports 443, 8443 and 10000 only; "non-configurable bandwidth limits" (no figures given). The page contains no acceptable-use policy.
- Prerequisites: Tailscale 1.38.3 or later, MagicDNS enabled, HTTPS enabled for the tailnet, and the `funnel` node attribute allowed for you in the tailnet policy (default policy grants it to `autogroup:member`).
- macOS caveat from the docs: Funnel needs the open-source variant of the Tailscale client; the App Store and Standalone apps can only share ports, not files or directories. Verify that your variant supports `tailscale funnel` before choosing this path.
- Other caveats: a new URL can take up to 10 minutes to resolve; certificate requests can hit Let's Encrypt rate limits.

Install: see <https://tailscale.com/download> (macOS, Linux, Windows). Then sign in with `tailscale up`.

Expose 127.0.0.1:3939:

```sh
tailscale funnel 3939
```

The first run opens a page to approve Funnel for your tailnet. The command prints the public `https://....ts.net` URL.

## Cloudflare named tunnel

Sources: <https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/>, <https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/>, <https://www.cloudflare.com/plans/zero-trust-services/>

- Cost: the Zero Trust Free plan lists "App connector (tunnels)" as included, $0, up to 50 users. A domain is required and registering one costs money (not covered by the pages above).
- URL: stable, a hostname on your domain.
- Prerequisite: to publish an application you must first add a website (your domain) to Cloudflare. If your server sits behind a strict firewall it must reach Cloudflare on port 7844.

Install `cloudflared`:

```sh
brew install cloudflared                 # macOS
```

Linux: use the package repository at <https://pkg.cloudflare.com/> or the `.deb` from the cloudflared GitHub releases. Windows: the `.msi` from the same releases page.

Create and run, from the dashboard (Networking > Tunnels):

1. Create a tunnel, name it, and copy the install command the dashboard shows for your OS.
2. Run it on your machine. It ends in a token; the equivalent manual form is `cloudflared tunnel run --token <TUNNEL_TOKEN>`, and as a service `sudo cloudflared service install <TOKEN>`.
3. Open the tunnel's Routes tab, Add route, Published application: choose a subdomain and your domain, and set the Service URL to `http://localhost:3939`.

Treat the token like a password: anyone holding it can run your tunnel.

## Cloudflare quick tunnel (trycloudflare.com)

Source: <https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/>

```sh
cloudflared tunnel --url http://localhost:3939
```

Free, no account, but the docs state "The hostname changes each time you create a Quick Tunnel", "no uptime guarantee", a limit of 200 in-flight requests, no Server-Sent Events, and "Quick Tunnels are for testing and development". Because the URL is the OAuth issuer and must be re-registered in claude.ai after every restart, this is not suitable for regular use.

## ngrok (one line)

Source: <https://ngrok.com/docs/universal-gateway/domains/>. Free accounts get one static dev domain (`<assigned-name>.ngrok-free.dev`) that survives restarts; the page did not mention bandwidth limits or an interstitial page, so check those before relying on it. Command: `ngrok http 3939`.

## Add the URL to claude.ai

Source: <https://claude.com/docs/connectors/custom/add-unlisted> (the label has moved between versions; this is the current wording).

1. Start the server with your public URL: `WAMCP_PUBLIC_URL=https://<your-url> wamcp serve --http`.
2. Open the Connectors page of claude.ai (<https://claude.ai/customize/connectors>).
3. Select **Add**, then **Add custom connector**.
4. Enter your URL with the MCP path (for example `https://<your-url>/mcp`) and a name, then click **Continue**.
5. Keep the sign-in option marked **Detected** (OAuth), then click **Add**.
6. Click **Connect** and approve the sign-in with your owner token.

On Team and Enterprise plans an Owner adds the connector in Organization settings > Connectors instead.

## Recommendation

For someone without a domain, **Tailscale Funnel** is the simplest: free Personal plan, a stable `*.ts.net` HTTPS URL with certificates handled for you, and one command (`tailscale funnel 3939`). Check first that your Tailscale install variant supports Funnel (see the macOS caveat). If Funnel does not fit, ngrok's free static dev domain is the next-easiest stable URL. Choose the Cloudflare named tunnel when you already own a domain. Do not use a quick tunnel.
