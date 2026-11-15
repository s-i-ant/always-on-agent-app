# Configuration

**Every setting is an environment variable prefixed `AAA_`.** Put them in a `.env` file beside
`server.js` (start from [`.env.example`](../.env.example)), in the systemd unit, or in the
shell. Real environment variables win over `.env`.

**Nothing unsafe starts.** If anything required is missing or unsafe, the server refuses to
start and lists every problem at once.

## Required

| Variable | What it is |
|---|---|
| `AAA_WORKSPACE_DIR` | The directory Claude Code works in: its files, `CLAUDE.md`, skills and sessions. Must exist. |
| `AAA_AUTH_PROVIDER` | `tailscale`, `cloudflare-access` or `password`. See [install.md](install.md). |

## Access

| Variable | Provider | Default | Notes |
|---|---|---|---|
| `AAA_ALLOWED_USER` | tailscale, cloudflare-access | — | **Required.** The one identity allowed in: a Tailscale login or the email Cloudflare Access verified. A single value only; a list is refused. |
| `AAA_CF_TEAM_DOMAIN` | cloudflare-access | — | **Required.** `yourteam.cloudflareaccess.com`. |
| `AAA_CF_AUD` | cloudflare-access | — | **Required.** The Application Audience (AUD) tag of your Access application. |
| `AAA_TLS_CERT`, `AAA_TLS_KEY` | password | — | PEM certificate chain and key. When both are set the app serves HTTPS itself. |
| `AAA_BEHIND_TLS_PROXY` | password | `0` | Set `1` when a reverse proxy terminates TLS in front of the app. Also makes the sign-in lockout use `X-Forwarded-For`. |
| `AAA_SESSION_TTL_DAYS` | password | `30` | How long a sign-in lasts without use. |

The password itself is set with `npm run set-password`, which stores an scrypt hash in
`data/auth.json`. Changing it signs out every device.

### Rules enforced at start-up

| Situation | Result |
|---|---|
| No provider, or an unknown one | Refused |
| `tailscale` or `cloudflare-access` with `AAA_HOST` other than loopback | Refused: header trust is only safe when the proxy is the sole route in |
| `tailscale` or `cloudflare-access` with TLS files set | Refused: the proxy terminates TLS |
| `password` off loopback with neither TLS files nor `AAA_BEHIND_TLS_PROXY=1` | Refused: the password would cross the network in the clear |
| `password` with no password set | Refused |
| `AAA_ALLOWED_USER` containing a comma | Refused |

## Network

| Variable | Default | Notes |
|---|---|---|
| `AAA_HOST` | `127.0.0.1` | Change only for the password provider with TLS. |
| `AAA_PORT` | `3120` | `PORT` is also honoured, so a test instance can run beside a deployed one. |

## Claude Code

| Variable | Default | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | none | Not an `AAA_` setting: Claude Code's own. Set it here and the `claude` the app starts bills this key instead of your Claude plan. This is the conservative option under Anthropic's terms; see the README's [Choosing a model](../README.md#choosing-a-model). Keep `.env` at mode `600`. |
| `AAA_CLAUDE_BIN` | first `claude` on `PATH`, then `~/.local/bin/claude` | The installed Claude Code. The SDK is installed without its bundled CLI, so the app and your terminal always run the same version. |
| `AAA_DEFAULT_PERMISSION_MODE` | `auto` | Claude Code's own default. `auto` escalates anything its classifier won't vouch for. |
| `AAA_EXTRA_DIRS` | none | Comma-separated directories every run may write to. Writes outside the workspace and these need approval. |
| `AAA_ALLOWED_MCP_SERVERS` | none | Comma-separated tool patterns allowed without a prompt, e.g. `mcp__github__*`. **A whole-server wildcard covers write and delete operations.** Name individual tools to narrow it. |
| `AAA_PROMPT_FOR_MCP` | `0` | `1` ignores the allowlist, so every MCP call prompts. Safer, noisier. |
| `AAA_MAX_BUDGET_USD` | `0` (off) | Per-turn dollar ceiling, enforced by the SDK. On a subscription the cost figure is notional, which is why it's off by default. |
| `AAA_FALLBACK_MODEL` | none (off) | Model to switch to when the chosen one is overloaded. Off because it silently overrides your choice. |
| `AAA_SESSION_IDLE_MS` | `1200000` (20 min) | How long a conversation's process survives unused. The next message resumes from disk. |
| `AAA_MAX_LIVE_SESSIONS` | `4` | Concurrent conversation processes; the longest-idle one is closed. |

`--allowedTools` is variadic and swallows the next operand, so patterns are passed as **one
comma-separated value**. That's handled for you; it matters only if you change `lib/runs.js`.

## Files

| Variable | Default | Notes |
|---|---|---|
| `AAA_UPLOAD_DIR` | `uploads` | Where uploads, saved handovers and exported chats land, relative to the workspace. |
| `AAA_GENERATED_PREFIX` | none | Prefix for files the app writes on Claude's behalf, e.g. `gen--`, so they stand out for review. Also applies to Steps lists saved into the workspace. |
| `AAA_TODOS_DIR` | `data/chat-tasks/` | Home of **Steps** lists, one Markdown file per chat, or per project (`project--<id>.md`). Outside the workspace by design; a chat's own list can be saved into a workspace folder from its Steps pane. |

Hidden entries (`.git`, `.obsidian`, `.trash`, `.DS_Store`) are never listed or served.

## Projects (optional)

Projects group chats into a chain about one piece of work. Each project is a folder in a
projects folder in your workspace; its `CLAUDE.md` is the brief Claude reads first.

**Off by default.** Turn it on in **Settings → Projects**: the app asks for two folder names,
creates both in the workspace, and remembers the choice in `data/settings.json`. Turning it
off hides Projects again without deleting anything.

To set it from configuration instead (the switch is then locked on):

| Variable | Default | Notes |
|---|---|---|
| `AAA_PROJECTS_DIR` | none (off) | Folder whose subfolders are projects, relative to the workspace and one level deep, e.g. `projects`. The app does not create it when set this way. |
| `AAA_ARCHIVE_DIR` | `<AAA_PROJECTS_DIR>-archive` | Where finished projects move. Their chats stay attached. Must differ from `AAA_PROJECTS_DIR`. |
| `AAA_PROJECT_DOMAINS` | none | Optional numbered prefixes for new project folders, as `CODE=Label` pairs separated by commas, e.g. `01=Personal,02=Work`. When set, **+ New** asks which one and names the folder `01--garden-planner`; when unset, the folder is the name alone (`garden-planner`). Codes are 1–3 digits. Applies whether Projects is switched on in Settings or by `AAA_PROJECTS_DIR`. |

Folder names may not contain `/` or start with `.`; start-up refuses invalid names.

## Scheduled agents (optional)

If you run Claude Code agents on systemd timers in the same workspace, the Agents view shows
their schedules and recent runs. Runs are detected from the transcripts without any setup;
a registry adds what a transcript can't tell.

`AAA_AGENTS_FILE` points at a JSON array:

```json
[
  {
    "name": "Reporter",
    "aliases": ["Report Agent"],
    "detect": ["You are Reporter"],
    "units": ["reporter-daily", "reporter-weekly"],
    "listener": "reporter-listener",
    "prompts": ["prompts/reporter-core.md"]
  }
]
```

| Field | Meaning |
|---|---|
| `name` | Display name. Required. |
| `aliases` | Other headings the agent's prompt uses, mapped onto `name`. |
| `detect` | Prompt prefixes, for agents whose prompt doesn't start `# <Name> — Core Prompt`. |
| `units` | `systemd --user` timer units. Name them so the last hyphen-segment reads well alone (`reporter-daily` → "Daily"). |
| `listener` | A long-running unit to show status for. |
| `prompts` | Prompt files, relative to the workspace. |
| `elsewhere` | Where the agent runs now, if not on this host (e.g. `"laptop"`). With every unit disabled, the agent shows as **Moved** rather than **Paused**. |

## Push notifications

| Variable | Default | Notes |
|---|---|---|
| `AAA_PUSH_CONTACT` | `AAA_ALLOWED_USER` if it's an email | Contact sent to push services (an email or `https://` URL). Required for push under the password provider. |

## Fixed in code

These live in [`config.js`](../config.js) and rarely need changing:

| Setting | Value | Notes |
|---|---|---|
| `RUN_TTL_MS` | 60 min | How long a finished run's replay buffer is kept for a phone that was asleep. |
| `MAX_BUFFERED_EVENTS` | 20,000 | Per run; older history is truncated, live subscribers unaffected. |
| `MAX_RUNS` | 50 | Finished runs are evicted oldest-first. |
| `PERMISSION_TIMEOUT_MS` | 10 min | How long a prompt waits before denying. Generous because the phone may be locked. |
| `MAX_UPLOAD_BYTES` | 25 MB | Upload ceiling. |
| `ALLOWED_BUILTIN_TOOLS` | Cron and task tools | Removing the `Cron*` entries stops Claude scheduling autonomous work. |
| `DATA_DIR` | `data/` beside the app | The app's own state. Never inside the transcript store. |
