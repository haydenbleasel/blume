---
"blume": patch
---

Content components now pass `data-agent-*` and `aria-*` attributes through to their outer element. Mark a `<Callout>`, `<Tab>`, `<Card>`, `<Steps>`, `<Tree.Folder>`, `<Color>`, `<YouTube>`, or another content component with `data-agent-hidden`, `data-agent-secret`, or `data-agent-confirm` for agents that drive the browser, or name it with `aria-label`. ARIA a component sets itself, like a tab panel's `aria-labelledby`, stays the component's, and a mark set to `false` is left off. These attributes also no longer raise `BLUME_UNKNOWN_PROP` on a component without children. Type tables, `<ParamField>`, `<ResponseField>`, `<GithubInfo>`, `<Component>`, `<Diff>`, `<Icon>`, and `<Operation>` don't take them; wrap one in an element that carries the mark. A `<CodeBlock>` without `code` puts its children in a `<div>` that carries them.
