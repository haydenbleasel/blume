---
"blume": patch
---

Warn when `@tailwindcss/vite` picks up a Vite 5 from elsewhere in the repo, which fails the build with `createIdResolver is not a function`. `blume dev` and `blume build` name both Vite versions and the one to pin, and `blume doctor` reports it as an error.
