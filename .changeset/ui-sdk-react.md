---
"blume": minor
---

UI SDK's React components work in islands and examples. Install `@ui-sdk/react` and `@ui-sdk/core`, and Blume turns UI SDK on by itself, as it does for `@ui-sdk/web`: the `ui-sdk` layer goes below Tailwind's, and the components' `--ui-*` tokens follow your Blume theme in light and dark mode.

UI SDK's default look loads only on the pages that render a UI SDK React component: a page that renders an `islands/` or `components.ts` component that imports `@ui-sdk/react`, or that imports one itself, directly or through local modules. Every other page stays as it was. `<Component>` preview frames carry the default look and the theme mapping themselves, so an example built on `@ui-sdk/react` needs no `examples.css`. In `blume dev`, every `@ui-sdk/react` entry is pre-bundled when the server starts. `uiSdk.styles` and `uiSdk.theme` apply to React components and frames too, and `blume eject` keeps it all working in the ejected app.
