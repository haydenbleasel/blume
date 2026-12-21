---
"blume": patch
---

Keep the theme's prose rules out of `not-prose` subtrees. Tailwind Typography already skips anything under `not-prose`, but Blume's own rules for headings, paragraph and list margins, links, `strong`, `hr`, tables and `<kbd>` reached into them anyway, so a component preview written inline in an MDX page inside `<div class="not-prose">` still picked up docs typography: a badge on every key, margins on its paragraphs and labels, dotted underlines on its links. Those rules now stop at a `not-prose` element, the same way the inline-code pill already did. Blume's own components (`<Steps>`, `<Callout>`, `<Card>`, `<Accordion>`, `<Tabs>`, `<CodeGroup>` and the rest) wrap their chrome in `not-prose` but host real prose, so they mark themselves with `data-blume-component` and the rules keep reaching their content: a key, a paragraph or a link inside a step or a callout looks exactly as before.
