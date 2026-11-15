# Always-on Agent App (AAA)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="branding/readme-banner-dark.png">
  <img alt="Always-on Agent App: an alternative interface for Claude Code" src="branding/readme-banner-light.png">
</picture>

**An alternative interface for Claude Code, organised around what needs you.**

Every chat takes its place in a chronological thread under its project. Beside it sits one
shared list of what the agent needs from you: decisions to make, steps only you can take,
and anything you should know.

AAA keeps everything Claude Code can do, shell and all, and puts a thoughtful interface
around it on whatever screen is in front of you.

![AAA on the desktop: a chat, and beside it a Decision with a recommendation, a Heads-up and the next Step](docs/images/desktop-chat.png)

---

## Features

**Remove the human bottleneck.** A transcript shows you what the agent did. AAA leads with
what it needs from you, so you can answer, approve and move on.

- **See what needs you, while the agent keeps working.** Claude raises what it needs through AAA's
  built-in tools. Decisions arrive with options and a recommendation, and you answer with a
  tap. Heads-up flags what you should know. Steps
  hold what only you can do, with the commands ready to copy. The Inbox gathers every
  question and approval from every chat.
- **Long projects stay in order.** Chats form a chronological thread under their project,
  and the built-in handover starts each one from a summary of where the last left off. A side question becomes a
  one-off: it gets the project's brief without joining the thread.
- **One interface, every screen.** Desktop, tablet and phone get the same features, not a
  cut-down mobile view. Your open chats follow you between devices.
- **Private by design.** Claude Code runs where your code, notes and MCP tools already
  live. No third-party server sits in the middle: your prompts go to Anthropic, as they do
  from Claude Code anywhere, and AAA never reads, stores or relays your Claude credentials.
- **Your files on any device.** Browse the workspace, upload a file from your phone,
  and pull down a whole folder as a zip.
- **A message box built for long prompts.** Markdown formats as you type, so a long brief
  stays readable, and `@` finds files and folders as you type their names.
- **Diagrams that render.** Mermaid diagrams appear in the conversation, with a
  full-screen viewer.
- **Know before the context runs out.** A warning as the context window fills, and one tap
  to hand over to a fresh chat.
- **Chats that describe themselves.** Each chat gets a suggested description after its first
  reply, refined as it goes.
- **Clear, readable type.** An uncluttered interface, with a choice of font for
  Claude's replies.

## How it works

**Your devices reach AAA through the access provider you choose. Everything else runs on
your computer.**

![How AAA works: your phone, tablet or desktop connects over HTTPS through access control (Tailscale, Cloudflare Access or a password) to the AAA server on your computer, which runs one Claude Code process per chat through the Claude Agent SDK, working in your code, notes and MCP servers](docs/images/how-it-works.png)

Every chat is an ordinary Claude Code session in the usual transcript store. Start it in
the app and resume it in a terminal with `claude --resume <id>`, or the other way round.

## Choosing a model

**AAA runs your own Claude Code, the official way.** It drives the `claude` binary installed
and signed in on your computer, through Anthropic's official
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk). You sign in
through Anthropic's own flow, the same as at a terminal.

- **Your Claude plan:** use the models your subscription includes.
- **An API key:** set `ANTHROPIC_API_KEY` in `.env` and pay per token. Anthropic's
  documentation says products built on the Agent SDK should use API key authentication, so
  this is the conservative option.
- **Per chat:** pick the model, effort level and permission mode under the message box.

## Get started

**[Install guide](docs/install.md):** from a bare Linux machine to the app on every device,
through Tailscale. Cloudflare Access and the app's own password sign-in are covered too.

**Linux today.** macOS and Windows are not yet tested.

| | |
|---|---|
| Node.js | 24 or later |
| Claude Code | Installed and signed in |
| OS | Linux (developed on Ubuntu; uses systemd and `/proc`) |
| iOS | 16.4 or later for notifications; earlier versions work without them |
| Access | Tailscale, a Cloudflare account, or a TLS certificate, depending on the provider |

## Security model

**Treat a sign-in to AAA as a shell on your computer.** The defaults are built around that:

- **The access provider is the perimeter.** Tailscale and Cloudflare Access bind loopback
  only, and start-up refuses anything else. The password provider won't leave loopback
  without TLS.
- **Cross-site requests and framing are blocked**, so another site can't act through your
  signed-in browser.
- **MCP servers you allow are allowed whole**, including their write and delete
  operations. Name individual tools in `AAA_ALLOWED_MCP_SERVERS`, or set
  `AAA_PROMPT_FOR_MCP=1` to be asked every time.
- **Permission mode defaults to `auto`.** Anything Claude Code's auto-mode classifier
  doesn't approve comes to you as a prompt. Change the default with
  `AAA_DEFAULT_PERMISSION_MODE`.

Threat model and reporting: [SECURITY.md](SECURITY.md).

## Documentation

| Document | Contents |
|---|---|
| [docs/install.md](docs/install.md) | Install, access providers, updating and troubleshooting |
| [docs/user-guide.md](docs/user-guide.md) | What everything in the app does, with screenshots |
| [docs/configuration.md](docs/configuration.md) | Every `AAA_*` setting |
| [SECURITY.md](SECURITY.md) | Threat model, what the app trusts, reporting |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release |
| [CLAUDE.md](CLAUDE.md) | Implementation notes: every non-obvious decision and the defect behind it |

## Contributing

Bug reports and ideas are welcome as
[issues](https://github.com/s-i-ant/always-on-agent-app/issues). Pull requests aren't
accepted yet.

## Please note

**Not affiliated with Anthropic.** Always-on Agent App is an independent project. It is not
built, endorsed or supported by Anthropic. "Claude" and "Claude Code" are Anthropic's
trademarks, used here only to say what this app runs.

## Licence

[MIT](LICENSE) © s-i-ant
