# Changelog

Notable changes to Always-on Agent App. Format follows
[Keep a Changelog](https://keepachangelog.com/); releases follow
[Semantic Versioning](https://semver.org/).

## [1.0.1] — 2026-12-01

### Fixed
- **A checklist inside a step no longer turns into extra steps.** When Claude wrote a step,
  decision or Heads-up whose details contained `- [ ]` or `- [x]` lines, each of those lines
  came back as a separate step the next time the list was read. They now stay in the body
  where they were written.

## [1.0.0] — 2026-12-01

**First public release.** The app was previously a private, single-deployment project. The
`vNN` entries below (client build stamps) are its history up to v53, reconstructed from
the development log; the private builds after that (v54 to v102) are summarised in this
entry rather than listed one by one.

### Added
- **Projects** (off until you switch it on in Settings → Projects, which creates the
  folders). A project is a folder in your projects folder, with its `CLAUDE.md` as the
  brief, plus the chain of chats about it: Part 1, Part 2 and so on, and one-off chats
  beside the chain. The project page shows the chain with each part's last line, edits it
  (drag to reorder, make a part a one-off chat and back, remove), and starts the next part.
  **New chat in chain** starts fresh or with a handover from the previous part. Loose chats
  working in a project's folder are offered "Add to X?", with **Always** to file that
  folder's chats automatically. A finished project moves to the archive folder and keeps
  its chats. `AAA_PROJECTS_DIR` / `AAA_ARCHIVE_DIR` turn it on from configuration instead.
  **+ New** creates a project folder with a starter brief, or adopts an existing folder; a
  project page's ⋯ renames, links to another folder, merges into another project, archives,
  or removes it from the app (the folder is never deleted). Optional `AAA_PROJECT_DOMAINS`
  gives new folders a numbered prefix (`01--garden-planner`).
- **Project status**: On track, At risk, Off track, On hold or Complete, with a one-line
  note, kept in the brief's `**Status:**` line so an edit made in any editor shows in the
  app. Cards show it as a pill, and a new chat in the project is told the status.
- **Steps** — a build runbook you and Claude share, beside the chat. Claude writes the steps
  you need to do yourself (commands in copyable code blocks) through built-in tools that
  refuse to change a step you've ticked; you tick them off, and your next message tells
  Claude what you ticked. One list per project (or per chat outside a project), so a new
  chat in the chain picks up where the last left off. Replaces the per-chat task list.
  Opens at the next step, with the done ones folded. On a project page the Steps pane
  is the project's own.
- **Decisions and Heads-up beside Steps.** Claude raises a choice only you can make as a
  Decision (options with trade-offs, recommended first) and carries on with whatever
  doesn't depend on it; you answer with a tap or in your own words, in the pane or the
  Inbox, and your answer reaches Claude with your next message. Heads-up holds what you
  should know but needn't act on (an unverified inference, a risk, a side effect, a limit),
  with "Got it". A filter bar shows one type at a time.
- **Inbox** — every question and approval waiting on you, across all chats, answered in
  place, plus chats with unread replies. Read state syncs across devices.
- **Live-preview message box** (CodeMirror 6, bundled): Markdown formats as you type,
  markers hidden off the caret line; what is sent is exactly what you typed. Falls back to a
  plain text box if the editor can't load, and Settings → Developer says why.
- **Replies render** highlights (`==text==`), wikilinks and callouts.
- **Wide screens** (iPad and desktop): three columns — navigation (Inbox, Projects, Chats,
  Agents) with a quick switcher of open chats, the chat, and an inspector (Steps,
  Activity, Plan). Each destination opens as a hub of tiles. Either side column hides.
- **Agents** — one card per scheduled agent with its health (Healthy, Overdue, Paused, Moved,
  No runs yet), and a page per agent with its recent runs, schedule and prompt files.
  Optional `elsewhere` field in the agents file for an agent now run on another host.
- **Which folder a chat is working in**, inferred from its tool calls, shown in the chat
  list and the header; tap it to open the folder.
- **Mermaid diagrams** in replies, plans, steps and agent results, with a full-screen viewer
  (pinch or trackpad zoom, drag, keyboard). The Mermaid bundle is loaded only when needed.
- **Live sync**: a `/api/sync-events` stream tells every open app when shared state moves
  or a turn ends elsewhere, so a chat closed on one device leaves the others in under a
  second.
- **Drag to reorder** open chats, Pinned, Projects, a project's one-off chats and both Inbox
  sections, by a visible grip or press-and-hold; orders are shared across devices.
- **Resizable side columns** on wide screens (drag the inner edge; double-tap resets).
- **Timestamps on every message**, **download a folder as a zip**, and a **background
  banner with Stop** for a command still running after a turn.
- **Open chats sync across devices** with your preferences (reading font, status signals,
  new-chat defaults); pins, renames and archives made elsewhere appear without a refresh.
- **Friendly default chat names**: a Haiku call names each chat after its first turn and
  again at its third.
- **Copy button under every message**, user and assistant, copying the Markdown source.
- **Quick tips** for the message box (`/`, `@`, attach and paste, the send key for this
  device), from a link on a blank chat or ⋯ → Quick tips.
- **Settings redesigned** as grouped cards, with Notifications and a **Developer** page
  (session ID, build and viewport diagnostics, installation health, layout outlines).
- **Access providers**, chosen with `AAA_AUTH_PROVIDER`:
  - `tailscale` — the original identity-header model, unchanged in behaviour.
  - `cloudflare-access` — verifies Cloudflare Access's signed JWT (RS256, keys by `kid`,
    `aud`/`iss`/`exp` checked). The email header alone is never trusted.
  - `password` — built-in sign-in with scrypt-hashed password, hashed session tokens,
    per-client and global lockout, and `npm run set-password`. Optional direct HTTPS via
    `AAA_TLS_CERT`/`AAA_TLS_KEY`.
- Start-up refuses an incomplete or unsafe configuration and lists every problem at once:
  header providers off loopback, a password provider without TLS off loopback, more than
  one allowed identity, invalid Projects folder names.
- Cross-site request guard on every state-changing request, and anti-framing headers.
- `tools/check-auth.js` — self-check for the access providers.
- `.env` support (Node's built-in parser) and `.env.example`.
- `THIRD_PARTY_NOTICES.md` for the bundled editor, Mermaid (with every bundled package's
  licence in `public/vendor/mermaid.LICENSES.txt`) and fonts.

### Changed
- Renamed to **Always-on Agent App** (AAA), with a cobalt accent and an icon of three overlapping As.
- **Notebook look**: warm paper and near-black ink, Literata for Claude's replies and Inter
  for the interface, every text colour checked against WCAG (body text 7:1 in both themes).
- **The chat screen**: one header, your messages as ruled quotes, each turn's tool work
  folded into one line, model / effort / permissions as chips inside the message box, and
  the context meter as a popover with Continue, Save handover and Branch.
- **Open chats are cards**, not a strip of tabs; × closes one, drag to reorder.
- **Faster**: lists paint from memory and refresh behind; recent chats are cached on the
  device; API JSON and static files are gzipped and revalidated with ETags (the chat list
  went from 280 KB to 45 KB, and to a 304 when unchanged).
- **Enter adds a line on every device** and continues lists; Shift+Enter or Ctrl/Cmd+Enter
  sends from a keyboard. On a phone no key sends: the send button does.
- **The app loads from the device first**: modules are served as versioned URLs with an
  import map, the service worker serves the shell from its cache and picks up a new build
  within seconds (reloading at once, or offering "Updated — tap to reload" mid-task).
- **Tables use the full width** of the chat column and wrap inside cells instead of hiding
  columns behind a scrollbar.
- **Project dialogs** (new, rename, link, merge, status, remove) share one layout, and the
  project page's ⋯ is a popover.
- **Slash commands show their output.**
- All host-specific settings moved to `AAA_*` environment variables: workspace, Claude
  binary, extra directories, MCP allowlist, upload directory, generated-file prefix,
  scheduled-agent registry (`AAA_AGENTS_FILE`), push contact, Projects folders.
- Chat renames reach Claude Code through the Agent SDK's `renameSession()` (a
  `custom-title`, as the terminal's `/rename` writes). Clearing a name writes the chat's
  default title to the terminal too.
- Push device keys work under any provider: the tailnet IP under Tailscale, otherwise a
  per-install ID. "Claude replied" notifications wait for a chat to come to rest, so
  background agents finishing one by one no longer send one each.
- "Vault" is now "workspace" throughout the UI and API (`workspaceDir`).
- IBM Plex Sans is now IBM's own unmodified Latin-1 file; full OFL licences ship for every
  font.

### Fixed
- **Only the first of several questions was shown** when Claude asked more than one at once.
  Every question now shows, multi-select works, and one button sends all the answers.
- **Answers to Claude's questions arrive as a real answer**, not a refusal.
- **Enter sent a half-typed `@` mention** instead of picking the suggestion.
- **Earlier tool calls vanished** from the live view while Claude was working.
- **A closed chat came back** after a server restart.
- **"Agent running" stuck on a chat** after a background shell's late completion notice.
- **Switching back to a chat** lands where you left it, or at the unanswered question or the
  start of an unread reply.
- **iPad**: code blocks no longer catch vertical swipes; a long paste in the message box
  scrolls instead of being cut off.
- **Fresh installs** register the service worker; the service worker serves its cached shell
  when the server answers 5xx during a restart.
- **Downloads** fall back to a plain download when the share sheet refuses a file type.
- **A message could be sent several times** after a network drop; it now sends once, and a
  failed send gives the text back.
- **Steps, Decisions and Heads-up went blank** after a failed save; the list stays on screen.
- **Closed chats came back** on launch or after a device switch, and a chat already on the
  device could show stale content.
- **The message box**: Tab indents list items, there's always a way below a code block, a
  quote ends on an empty line, and task lists continue as tasks.
- **A dialog could be left on screen** with nothing to close it after navigating away.
- **Empty "Untitled chat" entries** from the model-list check no longer appear.
- **A chat opened on a second device mid-turn showed the turn twice.** The messages
  already in the transcript are no longer replayed.
- **A rename made on one device didn't reach another** while the chat there was working
  or waiting on you. It now does, unless you're editing the name on that device.
- **A message could be lost by stopping a turn before Claude replied.** Shift or Cmd/Ctrl+Return
  with an empty box stopped the turn, and so did a second tap of Send (by then the Stop
  button) straight after sending. Only the button stops a turn now, a tap within 1.5 s of
  sending is ignored, and a Stop before the reply starts puts your message back in the box.

### Removed
- **Listen (speak aloud) button** — unused; replaced by the per-message Copy button.
- **Groups** — replaced by Projects.
- **Per-chat task lists** ("My tasks") — replaced by Steps.
- `SYNC_NAMES_TO_CLAUDE_CODE` — renaming always syncs now, through a supported API.

## [v53] — 2026-09-28

### Fixed
- **Push devices piled up with every reinstall.** Seven registrations for two devices
  (iPhone, iPad). A reinstall issues a new token, and Apple kept accepting pushes to the old
  ones, so the drop-on-rejection never fired.
  - Subscriptions are now keyed by **tailnet device**, from the `X-Forwarded-For` address
    Tailscale Serve sets. Registering from a device replaces that device's older entry.
  - The app re-registers once per launch, so a reinstall cleans up as soon as it opens.
  - Non-tailnet or missing addresses fall back to the old endpoint-only behaviour.

### Added
- Settings lists registered devices by machine name (from `tailscale whois`) with the
  date each was last seen.
- One log line per push send, with Apple's rejection reason per failed device.

## [v52] — 2026-09-27

### Fixed
- **A chat looked idle while a background agent ran, and Claude's follow-up was lost.**
  Measured live with the SDK:
  - The turn ended at Claude's first `result`.
  - The consumer then dropped everything with no current run: the subagent's traffic
    and Claude's unprompted follow-up when the agent finished. The follow-up only
    appeared after a reload.
  - Separately, `Session.ask()` denied any permission request with no foreground turn,
    so a background agent needing approval was refused outright.
- **Server:**
  - Background agents are tracked from `background_tasks_changed`.
  - A **background run** owns their traffic. Its id is handed over in the finishing
    turn's `done` payload as `backgroundRunId`, so there's no polling.
  - It's **promoted** to a real turn when Claude follows up.
  - Your messages are never blocked by an agent.
  - Sessions aren't reaped while an agent runs.
  - Background agents' permission prompts reach the phone.
- **Client:**
  - A second stream slot per chat, with the follow-up in its own bubble.
  - A new **agent running** status: tab dot (hollow ring), chat list and a light header
    tint. It isn't blurred.
  - Working → agent is silent. The follow-up's finish fires Done and the auto-scroll.
  - Agent cards are re-linked after loading from disk; previously a reloaded chat ignored
    every live card update.
- Verified live on a test server:
  - A background agent end to end, with nothing dropped against the transcript.
  - A message mid-agent, answered in 1.7 s.
  - A foreground agent unchanged (one `result`, which settles the old "several results"
    comment).
  - A session surviving a 15 s idle timeout for 47 s while its agent ran.
  - `/api/status` listing the background run.
  - A background agent's permission prompt arriving on the background run.
  - Chaining across two follow-ups, when a subagent pushed its own command into the
    background.

## [v51] — 2026-09-27

### Fixed
- **Turn arrows skipped your last message.** `jumpTurn` first picked "the turn you're in",
  then stepped from it. At the bottom of a long reply, Up went one turn too far and Down
  did Up's job. It now decides by position alone:
  - Up goes to the nearest turn above where you are.
  - Down goes to the nearest turn below, then to the bottom of the chat past the last turn.
  - At the bottom, Down does nothing.
  - Reaching the bottom resumes following the stream.

### Added
- **Scroll to Claude's reply when it finishes** (Settings → Scrolling, on by default). On
  the working → idle edge it lands on the start of the final answer, the same target as
  Read reply. It's independent of the status-signal switches. A turn stopped while a prompt
  was open doesn't count as finishing.

## [v50] — 2026-09-27

### Fixed
- **Loaded skills appeared as if the user had typed them.** The Skill tool injects the skill
  file as a user-role record flagged `isMeta: true`, and the transcript loader rendered it as
  a user bubble. The live stream was never affected; only chats read from disk were.
- `isMeta` user records are never typed by the user. Measured across 300 transcripts, the
  104 found are handled as follows:

  | Kind | Count | Now |
  |---|---|---|
  | Skill and command bodies | 23 | Collapsed **Skill loaded · name** card. Name from the Skill call via `sourceToolUseID`, else the `Base directory` path |
  | Messages from other Claude sessions | 28 | Collapsed card |
  | Continuations, safety notices, `/context` output | 10 | Collapsed **System message** card |
  | Caveats | 33 | Dropped (empty after tag stripping) |
  | Image size notes | 10 | Dropped (the image is in the real message) |

- The Skill tool call now shows its skill name. Export to vault writes one line per loaded
  skill instead of its body. The boot reattach path now uses `hydrateMessages` rather than
  a divergent copy.
- Verified against the old loader over the same 300 transcripts:
  - 71 user bubbles removed, every one injected text.
  - No typed message lost, no assistant text changed, no ordering change.
  - One title improved: a chat previously titled with the skill header now takes the first
    typed message.

## [v49] — 2026-09-27

### Changed
- **The blur's "working" label is now a centred card**, replacing the small pill at the top.
  It shows animated dots, "Claude is working", and "Tap anywhere to watch", and fades in.
  It's a real element rather than a CSS `::after`, so it can have two styled lines. It keeps
  `pointer-events: none`, so the tap still reaches the transcript and lifts the blur.
  Reduced motion stops the dots and the fade.

## [v48] — 2026-09-27

### Added
- **Tap to watch a blurred chat.** With "Blur the chat while working" on, a "Working — tap
  to watch" label sits over the blur, and a tap lifts it for the rest of the turn.
  - The tap is caught in the capture phase, so it only reveals and doesn't also press a
    button underneath.
  - It stays revealed through prompts and mid-turn comments. Steering doesn't reset it;
    only sending a fresh message does.
  - Per conversation.
- **Drag to reorder tabs.**
  - **Touch:** hold a tab for 350 ms, then drag. A touch that moves first is treated as a
    scroll, so swiping the strip still works.
  - **Mouse:** drags on movement.
  - Dragging near either edge scrolls the strip. The new order is saved.
  - A non-passive `touchmove` guard stops the strip scrolling under the drag. Status
    repaints wait until the drop.
  - Hidden tabs keep their position relative to their neighbours.

## [v47] — 2026-09-27

### Fixed
- **The Done alert covered a question you were answering.** "Let me answer in my own words"
  focuses the composer, then Claude asks in plain text and ends its turn a few seconds
  later. That working → idle edge fired the full-screen Done overlay on top of the answer,
  every time. The Done alert is now skipped while a text field has focus. The header tint
  still changes. Action required still interrupts, because a new prompt needs you even
  mid-sentence.

## [v46] — 2026-09-27

### Added
- **Tabs for open chats.** A strip under the header lists every chat you've opened or
  started, browser-style, each with a status dot:
  - **Waiting on you:** steady red.
  - **Working:** pulsing.
  - **New reply:** solid.
  - **Idle:** hollow.

  Tap to switch; × closes the tab (the chat itself is untouched and reopens from the
  drawer). Busy tabs have no ×, because running chats are always given a tab and would come
  straight back. The strip hides below two tabs.

  Tabs persist per device in `localStorage` and are capped at 10. Adding an 11th evicts the
  oldest idle tab, never the current, a busy or an unread one. The blank chat created on
  every load only shows while it's on screen, the same rule the drawer uses. A restored tab
  whose transcript is gone is dropped when tapped. Repaints ride the existing
  `refreshSessions` / `refreshSessionsIfOpen` calls, so no new event wiring was needed.

## [v45] — 2026-09-27

### Added
- **Go to prompt** on the Action required alert. It scrolls to the oldest unanswered
  permission, question or plan card, which is the one holding the turn up since the SDK
  asks one at a time. It shares the target-on-tap approach with Read reply.

## [v44] — 2026-09-27

### Added
- **Plan feedback.** "Keep planning" now opens a notes box (optional, 2,000 characters)
  instead of sending straight away. The notes go to the model with the rejection, so it
  revises and re-presents the plan in one round trip rather than asking what to change.
  Verified live: a note to rename the file and add a verify step came back as a revised
  plan with both. The draft is kept on the message, so a repaint doesn't wipe it.
- **Read reply** on the Done alert. It scrolls to the start of the human-readable reply:
  the text of the last assistant bubble after your last message. Earlier bubbles in the
  turn (tool calls, reasoning, narration) are skipped. The target is found on tap, not when
  the alert appears, so it survives a transcript re-read. The alert stays up 8s instead of
  4s when the button is offered.

## [v43] — 2026-09-27

### Fixed
- **Plan approval showed no plan.** The `ExitPlanMode` prompt went through the generic
  permission card, which shows `summariseToolInput` — a 300-character JSON excerpt. Real
  plans run 5–25k characters (measured across 11 transcripts). The prompt now carries the
  full plan (`kind: 'plan'`), rendered as markdown in a scrollable card with **Approve plan**
  / **Keep planning**. "Always" is omitted so one approval can't pre-approve later plans.
  Keep planning tells the model to stay in plan mode and ask what to change. If `plan` is
  empty, the plan file is read as a fallback, but only from `~/.claude/plans/`.
- **Chat list said "working…" while Claude waited on a question or permission.** Rows keyed
  off `c.streaming`, which stays true while a prompt is open. They now follow `runStatus`,
  the same state behind the header tint, and show **waiting on you** with a steady dot in
  the waiting colour. An open drawer refreshes when a prompt arrives or is answered.

## [v42] — 2026-09-26

### Added
- Run status signals, toggleable in Settings: header tint by status, optional blur while
  working, optional done / action-required alert. One derived state drives all three.

## [v41] — 2026-09-23

### Fixed
- **Chats could stop updating and stay frozen on the user's own message.** A finished run's
  replay buffer expired while the phone slept; the reconnect hit a 404, which `EventSource`
  treats as fatal. Conversations now re-read from the transcript when a stream dies, when a
  reconnect exceeds its deadline, and on return to the foreground. `RUN_TTL_MS` raised from
  15 to 60 minutes.

### Changed
- Long chats render only the last 60 messages, with a control to load earlier. The fetch was
  never the bottleneck — 1,654 messages arrive in 0.15s; building that many nodes was the cost.
- Loading indicator shown before the fetch starts.

## [v40] — 2026-09-23

### Added
- Model catalogue discovered at runtime instead of hardcoded, including `best`, `opusplan`
  and the `[1m]` wide-context variants that were missing entirely.
- Each model shows the exact version its alias resolves to.

### Fixed
- `windowFor()` ignored a `[1m]` suffix, measuring a 1M-token context against 200k.

## [v39] — 2026-09-23

### Fixed
- **Context figure reported 978%.** `result.usage` is cumulative across a turn's API
  requests, not the last one — the second wrong source shipped for this value. Now reads the
  last assistant message, matching the figure served on open.

## [v38] — 2026-09-22

### Added
- Fable to the model picker, verified on the account before listing.

### Fixed
- **Settings did not stick.** Transcript history outranked explicit choices, so a chosen
  permission mode reverted on every open. Precedence is now chosen → transcript → app →
  default.

## [v37] — 2026-09-21

### Changed
- The context banner can be summoned at any level by tapping the header figure, not only
  above 80% — which had made "Save to vault" unreachable in normal use.
- Header context figure given a real hit area.

## [v36] — 2026-09-21

### Fixed
- Code block copy failed on iPhone but not iPad: a sub-44px target over a scrollable region,
  plus a clipboard call that could lose its gesture. Hit area enlarged, copy given its own
  synchronous handler with an `execCommand` fallback.

## [v35] — 2026-09-20

### Added
- Save a conversation handover to the working directory.
- Dismissible context banner with tap-to-restore.
- Device management for push, with "this device only" after a reinstall.

### Fixed
- **Send needed two taps.** Blur dropped a keyboard class, the composer grew by the
  safe-area inset, and the button moved out from under the finger before the click.

## [v34] — 2026-09-20

### Added
- Context-window warning with a one-tap handover to a fresh chat.
- Notifications titled with the chat name rather than a generic phrase.

### Fixed
- Context derived server-side so it is correct on open, not only after a message.

## [v32] — 2026-09-20

### Added
- Notification preferences: per-type toggles, mute, quiet hours. Server-side, because the
  server decides whether to send.

## [v31] — 2026-09-20

### Added
- **Web Push.** Turn completion, permission requests, questions and failures. Suppressed
  while the app is open and streaming.

## [v30] — 2026-09-19

### Changed
- Reading typography: self-hosted variable fonts, larger transcript, reworked heading scale.
  Font selectable in Settings.

## [v29] — 2026-09-19

### Added
- `@` can reference a folder, not only a file.

## [v28] — 2026-09-12

### Fixed
- **Model, effort and permissions were device-global**, so a chat opened elsewhere showed
  that device's preferences. They now belong to the conversation.

## [v27] — 2026-09-09

### Fixed
- **Sonnet could not be selected at all** — the hardcoded fallback model collided with it,
  which is fatal at startup. Fallback now off by default and guarded.
- Startup failures left the thinking indicator spinning.

### Changed
- Plan usage (5-hour and weekly windows) surfaced from the API. Banners carry severity.

## [v26] — 2026-09-03

### Fixed
- **One `claude` process leaked per conversation** — seven live after a day. Sessions are now
  reaped after 20 minutes idle, capped at four.
- The live-sessions panel reported idle sessions as running, and included the app's own.

## [v25] — 2026-09-02

### Fixed
- `AskUserQuestion` rendered as a permission prompt with raw JSON. Now shows the real options.

## [v24] — 2026-09-02

### Added
- **Interactive permission prompts.** Approve or deny a tool call from the phone.

### Changed
- Default permission mode from `acceptEdits` to `auto`, matching Claude Code.

## [v23] — 2026-09-02

### Changed
- **Migrated to the Claude Agent SDK.** One process per conversation rather than per message:
  second-turn latency 4,602 ms → 1,510 ms.

### Added
- Mid-turn steering, conversation forking, run-as-agent, live task view.

## [v22] — 2026-09-02

### Added
- Installation health check in Settings.

### Fixed
- Pasted code was invisible in both themes (1.05:1 and 1.00:1 contrast) and overflowed the
  screen.

## [v21] — 2026-09-02

### Fixed
- **Subagent work was attributed to the main assistant** and its result rendered as a message
  the user never sent. Now shown as nested cards. Subagent tokens added to usage statistics.

---

## Earlier

v1–v20 covered the initial build: streaming chat with reconnection, session drawer, markdown
rendering, file browse and upload, speak-aloud, chat management, the agents screen, usage
statistics, and the model/effort/permissions run bar. Reconstructed history before v21 is
incomplete.
