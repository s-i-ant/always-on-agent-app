# Fonts

Self-hosted so the app makes no third-party request from the phone. Each is
licensed under the SIL Open Font License 1.1; the full licence ships beside it.

| File | Font | Source | Licence |
|---|---|---|---|
| `literata.woff2`, `literata-italic.woff2` | Literata (variable, latin subset, weights 300–800) — Claude's replies, the default | [googlefonts/literata](https://github.com/googlefonts/literata), via the Google Fonts CSS API (Chrome user-agent build) | `LICENSE-literata.txt` |
| `inter.woff2` | Inter (variable, latin subset) — the interface | [rsms/inter](https://github.com/rsms/inter), via the Google Fonts CSS API | `LICENSE-inter.txt` |
| `atkinson.woff2` | Atkinson Hyperlegible Next | [googlefonts/atkinson-hyperlegible-next](https://github.com/googlefonts/atkinson-hyperlegible-next) | `LICENSE-atkinson.txt` |
| `plex.woff2` | IBM Plex Sans (variable, Latin 1) | IBM's own `IBM Plex Sans Var-Roman-Latin1.woff2` from [`@ibm/plex-sans-variable`](https://www.npmjs.com/package/@ibm/plex-sans-variable) 0.2.0, unmodified | `LICENSE-plex.txt` |
| `grotesk.woff2` | Space Grotesk | [floriankarsten/space-grotesk](https://github.com/floriankarsten/space-grotesk) | `LICENSE-grotesk.txt` |

IBM Plex declares the Reserved Font Name "Plex", so its file is shipped exactly
as IBM publishes it. Replace it only with another unmodified IBM file.

Literata: take the build Google serves to a Chrome user agent. The one served
to Safari mis-spaces after "g" ("chang ed") in Chromium-based browsers.
