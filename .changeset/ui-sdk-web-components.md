---
"blume": minor
---

UI SDK web components work in pages. Install `@ui-sdk/web` and `@ui-sdk/core` in your docs project and write `<ui-tabs>`, `<ui-dialog>`, or any other UI SDK tag in MDX or an `.astro` page: Blume reads the tags each page uses from your installed `custom-elements.json` and loads only those components' modules, on that page only. A page without a tag loads none of it, and a site without UI SDK builds exactly as before. In `blume dev`, a tag you add loads on the next update, without a restart.

The components get UI SDK's default look on the pages that use them, placed in Tailwind's `components` layer so Tailwind's reset doesn't strip it and utility classes still win, and their `--ui-*` colors, radius, and mono font follow your Blume theme in light and dark mode. The new `uiSdk` config overrides that: `enabled` (`"auto"` by default, `true` to require the install, `false` to turn it off), `styles` (`"web"`, `"layer"` for the layer only, or `false`), and `theme` (the token mapping, on by default).

`blume validate` reports a UI SDK control with no accessible name (`BLUME_UI_SDK_UNNAMED_CONTROL`). `blume doctor` reports a `ui-*` tag the installed UI SDK doesn't define, `@ui-sdk/web` and `@ui-sdk/core` on different versions, a version outside the supported range, and `@ui-sdk/react` with React older than 19. A build fails with the install command when `@ui-sdk/core` is missing. `blume eject` carries the per-page loading over to the ejected app.
