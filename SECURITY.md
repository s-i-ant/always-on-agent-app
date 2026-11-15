# Security

## Threat model

**Treat a sign-in to AAA as a shell on the computer it runs on.** A signed-in device can
read and write files in the workspace, call the MCP tools you've allowed, and run whatever
tools Claude decides to run, all as that computer's user and on that user's Claude sign-in.

**AAA is built for one operator.** Exactly one identity is allowed in.

**In scope**
- Anyone who can reach the listening port or the proxy in front of it
- A hostile web page open in the operator's browser (cross-site requests, framing)
- Password guessing against the password provider
- Forged identity headers and tokens
- A compromised MCP server or a prompt-injected tool result

**Out of scope**
- Multi-user separation; there is none
- Protecting the operator from their own instructions to Claude
- Anything that needs local shell access on the host, which is already game over
- Compromise of the identity provider itself (Tailscale, Cloudflare)

## What the app trusts, and what it never sees

- **Your Claude credentials never pass through it.** AAA drives the unmodified `claude`
  binary through Anthropic's official Claude Agent SDK. Claude Code manages its own
  sign-in, and AAA holds no Anthropic credential of its own.
- **Nothing is hosted for you.** The app, your files and your conversations stay on your
  computer. AAA itself contacts outside services for two things only: delivering Web Push
  notifications and, with Cloudflare Access, fetching Cloudflare's signing keys. Claude
  Code talks to Anthropic the same way it does at a terminal.
- **It trusts one identity.** The one the access provider vouches for, matched against the
  single `AAA_ALLOWED_USER`, or whoever knows the password.

## Authentication

**Three providers, and start-up refuses any configuration that would weaken them.**
`AAA_AUTH_PROVIDER` picks one.

| Provider | Identity comes from | What makes it safe | Enforced at start-up |
|---|---|---|---|
| `tailscale` | `Tailscale-User-Login`, injected by `tailscale serve` | The proxy is the only route in, and the tailnet is private | Loopback bind; one allowed identity |
| `cloudflare-access` | The RS256 JWT in `Cf-Access-Jwt-Assertion`, verified against Cloudflare's published keys (`aud`, `iss`, `exp`, `nbf` checked; algorithm pinned) | Only Cloudflare can mint a valid token; the email header alone is never trusted | Loopback bind; team domain, AUD and one allowed identity set |
| `password` | The app's own sign-in | scrypt hash (N=2^17, r=8, p=1); hashed 256-bit session tokens in an HttpOnly, Secure, SameSite=Strict cookie; sliding expiry; lockout | TLS (direct or via a declared proxy) whenever the bind isn't loopback; a password is set |

### Protections for every provider

- **Cross-site requests are refused.** An identity proxy authenticates any request the
  browser sends, including one a hostile page triggers with a plain form post. Any
  non-GET request whose `Origin` doesn't match the host is rejected.
- **The app can't be framed** (`X-Frame-Options: DENY`, `frame-ancestors 'none'`), so it
  can't be overlaid to steer taps.
- **One identity.** Header providers compare the verified identity with the single
  `AAA_ALLOWED_USER`, not merely its presence.

### Password provider specifics

- **Lockout:** 5 failed sign-ins per client in 15 minutes locks that client out for the
  rest of the window; 20 across all clients locks sign-in for everyone. Lockout state is in
  memory.
- **Changing the password** (`npm run set-password`) revokes every session, including on
  a running server.
- **On an open internet port, one password guards a shell.** It's supported, but prefer
  Tailscale or Cloudflare Access where you can.

### Never use `tailscale funnel`

Funnel publishes the service to the public internet. The app would refuse that traffic,
because it carries no identity header, but the port would still be public. Use
`tailscale serve`, and check:

```bash
tailscale serve status    # every line must read (tailnet only)
tailscale funnel status   # expect no active funnels
```

## Secrets at rest

| File | Mode | Contents |
|---|---|---|
| `data/vapid-keys.json` | `600` | Web Push signing keys |
| `data/push-subscriptions.json` | `600` | Device push endpoints |
| `data/auth.json` | `600` | Password provider: scrypt hash of the password |
| `data/auth-sessions.json` | `600` | Password provider: SHA-256 of each session token, never the token |
| `data/session-names.json` | default | Chat names and per-chat settings; not secret |
| `.env` | set it to `600` | Configuration; may include TLS key paths |

`data/` and `.env` are gitignored. **`vapid-keys.json` must persist**: regenerating it
silently invalidates every push subscription.

## Hardening beyond the defaults

- Prefer `tailscale` or `cloudflare-access` over an internet-facing `password` deployment
- `AAA_PROMPT_FOR_MCP=1`: ask before every MCP call
- Narrow `AAA_ALLOWED_MCP_SERVERS` to named tools instead of `*`. A whole-server pattern
  such as `mcp__example_Mail__*` covers reading mail *and* sending and deleting it
- Keep `AAA_EXTRA_DIRS` empty unless you need it
- Remove the cron tools from `ALLOWED_BUILTIN_TOOLS` in `config.js` if you don't want Claude
  scheduling work
- `AAA_MAX_BUDGET_USD`: a per-turn ceiling, if you're billed per token
- `AAA_SESSION_TTL_DAYS`: shorten it for a password deployment on an open port

## Reporting a vulnerability

**Anything exploitable: report it privately.** Use GitHub's private vulnerability reporting
on the repository (**Security**, **Report a vulnerability**), not a public issue. Anything
already public or low severity can go in a GitHub issue.

Say what an attacker would need: network position, credentials, prior access. A finding
that presumes local shell access on the host is outside the threat model.

This is a personal project with one maintainer; expect best-effort response times.
