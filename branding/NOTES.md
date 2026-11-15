# Branding notes

What each asset uses, and the decisions behind them. `BRIEF.md` is the source of truth;
this file records how it was applied. Preview everything in `index.html`.

## Direction: E1

Chosen from three rounds of options (11 mocks in total).

- **Split ground.** Paper (`#f7f4ee`) on the left carries the type. A cobalt (`#2747c9`)
  panel on the right carries the faint "AAA" peaks drawn from the icon's own geometry.
- **Devices straddle the seam.** A desktop browser window sits across the paper/cobalt
  edge, with a phone beside it on the cobalt. This keeps hard rule 6: more than one form
  factor wherever a device appears, and never phone-only.
- **Wordmark in Literata 600**, the face the app uses for chat titles. Inter was tried
  (variant E4) and set aside: the serif is what makes it read as this app rather than a
  generic launch.
- **Light first.** The social card and video cards are light only. Only the README banner,
  wordmark and lockup ship dark versions: those are the places the brief names a theme
  switch or where the asset sits on someone else's background.

## Decisions from review

- **Not phone-only.** The owner uses the app on the desktop, and the updated brief says
  the same. Copy and devices say "every device", never "your phone".
- **No "better".** The owner asked for a "better interface" claim but not at any legal
  risk. "Alternative" says the same without a comparison. Nothing names Anthropic's apps
  (hard rule 1: don't undercut the "Not affiliated" notice).
- **The three-line tag** (`taglines.md`) is the owner's wording, tightened:
  "user interface" became "interface", and "available on all of your devices" became
  "Use it on every device." The 8-word limit was waived for the graphics only;
  `taglines.md` still offers 8-word options.
- **No "Open source · MIT · Self-hosted" line on the social card or banner.** The owner
  didn't want it there; GitHub already shows the licence. It appears only on the video
  end card, where the brief requires it, in grey, not blue.
- **One story on both screens.** Desktop: a chat ("Fix flaky login test") with its
  Decisions, Heads-up and Steps beside it, which are the brief's lead use cases. Phone:
  the same chat waiting for approval to run `npm test`. The sidebar groups chats by
  project, and includes a "Notes" project so it doesn't look developer-only (the brief's
  widened audience).

## Fonts

- **Used:** Inter and Literata only, both from `public/fonts/` (SIL OFL 1.1).
- **Outlined:** every SVG has its text converted to paths, so none needs the fonts installed.
- **Variable instances:**
  - Inter at `wght` 400, 500 and 600.
  - Literata at `wght` 400 and 600.
  - Optical size (`opsz`) set to the font size, as a browser does with `font-optical-sizing: auto`.
- **Shaping:** HarfBuzz, with kerning and ligatures on.
- **Monospace:** the app uses a system monospace face for code, but that isn't an OFL font
  from the list. `npm test` on the phone is therefore set in Inter.

## Colours

All of these are the app's own tokens from `public/app.css`, except where noted.

| Role | Light | Dark |
|---|---|---|
| Background | `#f7f4ee` | `#161513` |
| Surface | `#fffdf9` | `#1f1e1b` |
| Surface 2 | `#efe9de` | `#2a2824` |
| Text | `#1d1c19` | `#ece8df` |
| Muted text | `#625e55` | `#a39e93` |
| Accent | `#2747c9` | `#9fb2ff` |
| Text on accent | `#ffffff` | `#0f1a45` |
| Border | `#e4dfd3` | `#34322c` |
| Warning (Heads-up, Approve) | `#8a5a0c` | `#e3ae55` |
| Cobalt panel and icon (both themes) | `#2747c9` | `#2747c9` |
| Icon foreground, peaks | `#fffdf9` | `#fffdf9` |

Four colours exist only in the branding, not in `app.css`:

- **Window dots:** `#d9d3c6` (light) and `#3d3a33` (dark).
- **Phone frame:** `#0f1a45` (the dark theme's text-on-accent colour) in light, and `#0b0b0a` with a `#34322c` edge in dark.
- **Shadows:** `#0f1a45` at 28% (light) and `#05081a` at 55% (dark).
- **Video gradient stops:** `#1e39a8` and `#3653d4`, either side of the brand cobalt (`tokens.css`).

**Contrast:**
- Muted text on the background is 5.9:1 in light (`#625e55` on `#f7f4ee`) and above 7:1 in dark.
- The peaks are decoration at 6–10% opacity and carry no meaning.

## Assets

### 1. `wordmark-light.svg`, `wordmark-dark.svg`
- **Content:** "Always-on Agent App", Literata 600, 64 px, tracking −0.015 em.
- **Colours:** `#1d1c19` (light) and `#ece8df` (dark).
- **Background:** transparent.
- **Bounds:** the viewBox is the text's ink bounds plus 4 px of padding.

### 2. `lockup-light.svg`, `lockup-dark.svg`
- **Content:** the icon at 96 px, a 26 px gap, then the wordmark at 54 px. The wordmark's cap height is centred on the icon.
- **Icon:** the same tile in both themes. Its geometry is copied exactly from `tools/make-icons.js`: three As drawn as round-capped strokes, legs 7 and bars 6 in its 0–100 box, corner radius 20.

### 3. `social-preview.svg` → `social-preview.png`
- **Size:** 1280×640; the PNG is about 116 KB, under the 1 MB limit.
- **Layout:** the type column starts 88 px from the left edge. The cobalt panel starts at x = 860. The desktop window is at 88% of its 600×380 drawing; the phone is at 96%.
- **Safe area:** nothing important sits in the outer 40 px. The peaks and the panel edge run to the border, but they're decoration.

### 4. `readme-banner-light.svg/.png`, `readme-banner-dark.svg/.png`
- **Size:** 1600×400.
- **Type:** the lockup on one line, with the tag below it (its first line kept on one line at this width).
- **Devices:** the same window and phone, in each theme's own colours.
- **Dark version:** the cobalt panel stays `#2747c9`, the icon's colour, rather than shifting to the dark accent.
- **README use:**
  ```html
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="branding/readme-banner-dark.png">
    <img alt="Always-on Agent App: an alternative interface for Claude Code" src="branding/readme-banner-light.png">
  </picture>
  ```

### 5. `video-title.svg`, `video-end.svg`
- **Size:** 1920×1080.
- **Title card:** the social layout at 1.5× (icon 126 px, wordmark 90 px), with the devices at 130% and 140%.
- **End card:** the lockup (icon 128 px, wordmark 80 px) and "Open source · MIT · Self-hosted" (Inter 500, 34 px, muted), centred on the paper area. The cobalt panel on the right matches the title card, so the two cards bookend the video.

### 6. `video-background.svg`, `tokens.css`
- **Size:** 1920×1080.
- **Gradient:** a 160° cobalt linear gradient (`#1e39a8` → `#2747c9` at 55% → `#3653d4`), with a paper glow at 6% opacity (radius 900 px, centred 30% across and 20% down).
- **Peaks:** faint (6%), in the bottom-right corner, kept low so they sit behind the device frames.
- **CSS match:** the SVG's gradient line is computed the way CSS computes `linear-gradient(160deg, …)`. So `var(--aaa-video-background)` from `tokens.css` draws the same backdrop live; `index.html` shows the two side by side.
- **Peaks are SVG-only:** they aren't in the tokens.

### 7. `taglines.md`
- **Content:** five options of 8 words or fewer, with the pick marked: "An alternative interface for Claude Code."
- **Graphics tag:** also records the three-line tag used on the graphics.

### 8. `index.html`
- **Loads nothing remote:** fonts come from `../public/fonts/` by relative path, and the page uses only `tokens.css`.
- **Theme:** auto, light or dark. The choice is remembered in `localStorage`, and the page still works where storage is blocked.

## How the assets were made

- **Tooling was one-off and isn't committed** (hard rule 4: no new dependencies).
  - **Text outlines:** a Python script, using fontTools to read the `.woff2` files and uharfbuzz to shape the text into paths.
  - **PNGs:** the machine's Chromium (via Playwright) rendered each SVG at its exact size, with no fonts loaded, which also proves the outlines need none.
- **Editing later:**
  - **Copy changes:** these need the text re-outlined. Any tool that converts text to paths works (Figma, Illustrator or Inkscape: Object to Path), using Inter and Literata from `public/fonts/`.
  - **Colour or position changes:** a text editor is enough. The files are hand-readable SVG with no embedded images.

## Checks run

Search every SVG for each of these; the results are below:

- `<text` and `font-family`: none found.
- `http`: one match per file, the `xmlns="http://www.w3.org/2000/svg"` namespace. Every SVG file has to declare it to render, and it fetches nothing.
- Old and current account names, the repo URL and personal names: none found.
