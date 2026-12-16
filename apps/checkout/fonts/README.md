# Fonts

The checkout and dashboard self-host three typefaces (no third-party font
requests; the page CSP allows fonts from `'self'` only):

| Family | Use | Weights | Source (npm, copied at build) | License |
|---|---|---|---|---|
| Inter | interface text | 400, 500, 600 | `@fontsource/inter` | [OFL-Inter.txt](OFL-Inter.txt) |
| Space Grotesk | amounts, headings | 500, 600 | `@fontsource/space-grotesk` | [OFL-SpaceGrotesk.txt](OFL-SpaceGrotesk.txt) |
| JetBrains Mono | addresses, sats, ids | 400, 500 | `@fontsource/jetbrains-mono` | [OFL-JetBrainsMono.txt](OFL-JetBrainsMono.txt) |

All three are licensed under the SIL Open Font License 1.1. Only the Latin
subset in WOFF2 is shipped. `scripts/build.mjs` copies the files (and these
license texts) to `dist/static/fonts/`; `public/fonts.css` declares them.
