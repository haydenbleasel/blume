---
"blume": minor
---

Agentic browsers can read and drive the UI SDK components on your pages. On a page that uses a UI SDK tag, Blume registers UI SDK's `snapshot`, `act`, and `query` tools next to its own WebMCP tools, through whichever model context the browser exposes, and takes them off again when the reader moves to a page without components. The bridge module loads only on those pages.

A person stays in charge of what matters. An agent can read the page and use any control freely, but a step on a control marked `data-agent-confirm` waits until the reader chooses Allow in a Blume dialog, shown in the page's language, that says what the control does. Deny, Escape, closing the dialog, or leaving the page refuses the step, and only a real click or key press counts as Allow. Set `agents.uiSdk.confirm: "deny"` to refuse every marked step without asking, or `agents.uiSdk.tools: false` to keep the tools off; turning off `agents.webmcp` turns them off too.
