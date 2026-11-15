# Brand brief: Always-on Agent App (AAA)

Launch branding for the v1.0.0 public release. This brief is the source of truth;
the assets it asks for go in this folder.

## What the product is

A self-hosted, open-source (MIT) console for Claude Code. It runs Claude Code on your
own computer and gives you one client for it on every screen you use: a desktop browser,
an iPad or a phone. Streaming replies, permission prompts you can answer from any
device, push notifications, and a shared **Steps** runbook beside each chat.

Working positioning line, final wording to come: *Claude Code stays where your files
are, and you pick it up from whichever screen is in front of you.*

**It is not only a mobile app.** Its owner uses it on the desktop all the time. Mobile
is the sharpest demonstration of what it does, not the category it belongs to.

**Audience:** anyone who wants to use Claude Code this way: developers, and people who
run their notes or agents on their own computer or a server. Don't make it look developer-only. The launch is
on GitHub, so the README is the landing page.

**What people will want it for:**

- Every chat kept in a thread, grouped by project.
- A clear view of what a chat with an agent needs from you: decisions to make, things
  to know, and steps to take.
- A better interface for Claude Code, on whichever screen is in front of you.

**Tone:** calm, precise, developer-grade, in the register of Linear, Raycast or
Tailscale. Not playful, and never looking like an official Anthropic product.

## Fixed: don't change

| Item | Value | Where it lives |
|---|---|---|
| Name | Always-on Agent App. Short form **AAA** | |
| Icon | Three overlapping paper-white "A"s on cobalt, no dot | `tools/make-icons.js` (geometry), `public/icons/` (PNGs), `reference/icon-512.png` |
| Accent, light theme | `#2747c9` on background `#f7f4ee`, surface `#fffdf9` | `public/app.css`, the light-theme block |
| Accent, dark theme | `#9fb2ff` on background `#161513`, surface `#1f1e1b` | `public/app.css`, the `:root` block |
| Icon foreground | `#fffdf9` (paper) | `tools/make-icons.js` |
| Fonts | Inter (UI), Literata (reading), Space Grotesk, IBM Plex Sans, Atkinson Hyperlegible Next, all SIL OFL 1.1 | `public/fonts/` and its `README.md` |

The app as it looks today: `reference/app-1180-light.png` (iPad and desktop) and
`reference/app-390-dark.png` (phone). The first is as much the product as the second.

## Hard rules

1. **No Anthropic or Claude logos, and no Claude orange or terracotta.** "Claude Code"
   may appear only as plain text describing what the app runs, for example "for
   Claude Code". The README carries a "Not affiliated with Anthropic" notice, and the
   branding must not undercut it.
2. **No GitHub username, repo URL or personal name** in any asset, so nothing needs
   redoing if the account or repo moves.
3. **Only the OFL fonts listed above.** In every shipped SVG, convert text to paths, so
   the files render the same without the fonts installed.
4. **No external dependencies added to the app.** Don't change `package.json`, `public/`
   or `server.js`. Any build script for these assets lives in `branding/` and uses only
   Node built-ins, or is a one-off you run and don't commit.
5. **Every asset is original work**: no stock imagery or third-party illustrations.
6. **Never brand it as mobile-only.** No "mobile app" or "for your phone" as the
   description, and no tagline that only makes sense on a phone. Where a device appears,
   show more than one form factor (for example a desktop browser with a phone beside it).

## Deliverables

| # | File(s) | Size | Notes |
|---|---|---|---|
| 1 | `wordmark-light.svg`, `wordmark-dark.svg` | Vector | "Always-on Agent App" in type |
| 2 | `lockup-light.svg`, `lockup-dark.svg` | Vector | Icon plus wordmark, horizontal |
| 3 | `social-preview.png` (plus its `.svg` source) | 1280×640, under 1 MB | GitHub's social card: icon, name, a tagline, optionally the app on a desktop and a phone together. Keep important content out of the outer 40 px, which crops on some platforms |
| 4 | `readme-banner-light.svg/.png`, `readme-banner-dark.svg/.png` | 1600×400 | Top of the README, switched with `<picture>` and `prefers-color-scheme` |
| 5 | `video-title.svg`, `video-end.svg` | 1920×1080 | For the launch video. The title card shows the name and tagline. The end card says "Open source · MIT · Self-hosted" |
| 6 | `video-background.svg` plus `tokens.css` | 1920×1080 | The backdrop behind floating device frames (desktop browser and phone) in a Screen Studio-style demo video. Put the gradient values in `tokens.css` as CSS custom properties, so the video can draw them live |
| 7 | `taglines.md` | Text | 3–5 tagline options, 8 words or fewer each, with your pick marked |
| 8 | `index.html` | | A single page that previews every asset above in light and dark, for review |

Write PNGs at exactly the sizes stated, and give every PNG an SVG source in this folder.

## Done when

- Every file in the table exists in `branding/`, at its stated size.
- The hard rules hold. Check rules 1–3 by opening every SVG and searching for `<text`, `font-family`, `http` and the old account name.
- `index.html` opens locally and shows every asset.
- `branding/NOTES.md` lists, for each asset, the colours and fonts used and any decision worth knowing.
