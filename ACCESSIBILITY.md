# Accessibility

Blume turns a folder of Markdown into a documentation site. Documentation only helps the people who can read it. A site built with Blume should work for everyone: with a keyboard or a screen reader, zoomed in, with reduced motion, in light or dark mode, and in the reader's own language. The same goes for the people who write those docs and the people who contribute to Blume.

This document covers what we prioritize, what we expect from contributions, how to report a barrier, and what we know doesn't work well yet. It applies to:

- the parts of a site that Blume provides: the layout, navigation, search, theme, and built-in components
- the `blume` command-line tool
- Blume's own docs site, [useblume.dev](https://useblume.dev), and this repository

What you write in your pages is yours: image descriptions, link text, heading order, and colors you set by hand. If a barrier is in one site's content, that site's owner can fix it. If you're not sure whether a problem comes from Blume or from the site's content, report it here anyway and we'll work it out.

_Last reviewed: December 6, 2026._

## Priorities

We aim for [WCAG 2.2](https://www.w3.org/TR/WCAG22/) level AA in everything Blume ships. That's a goal, not a claim. Blume hasn't had a formal accessibility evaluation, so it doesn't claim to conform to any standard.

What we focus on:

- **Keyboard.** Every control should work without a mouse. A "Skip to content" link is the first thing you reach with Tab. On small screens, the navigation drawer closes with Escape and returns focus to the button that opened it. While it's open, Tab can't reach the page behind it. Wide tables can be scrolled with the keyboard.
- **Screen readers.** Pages declare their language and text direction, and icon-only buttons carry a label. Blume's interface text, from button labels to the skip link, is translated into every language Blume supports.
- **Color and contrast.** Each built-in accent color has a light-mode shade and a dark-mode shade, chosen so text meets the WCAG AA contrast ratio of 4.5:1 in both modes. Text on colored buttons switches between white and dark to stay readable.
- **Motion.** When your system asks for reduced motion, Blume turns off smooth scrolling, page transitions, and the fade on highlighted code lines.
- **Language and direction.** Right-to-left languages get a mirrored layout, while code stays left-to-right.
- **Helping authors.** [`blume audit`](https://useblume.dev/docs/cli/audit) flags images without alt text and theme colors that miss the contrast ratio, so authors can catch common problems before they publish.

## Contributor expectations

A change to anything a reader sees or uses (layout, components, theme, styles, or client scripts) should keep these working:

- Use native elements (`<button>`, `<a>`, `<nav>`, headings in order) before reaching for ARIA.
- Make every interactive control reachable and usable with the keyboard, with a visible focus style.
- Give icon-only controls an accessible name, taken from Blume's translated interface strings rather than hardcoded English.
- Give new animations a reduced-motion fallback (`prefers-reduced-motion`).
- Keep new text and fill colors at 4.5:1 contrast against their background in both light and dark mode.
- Give images in docs content alt text, or `alt=""` if they're purely decorative.

Before you open a pull request that changes the UI, run the browser accessibility suite against the docs site:

```bash
cd apps/docs
bunx playwright install   # first run only
bun run test:e2e a11y
```

The suite builds the docs site and checks it with [axe](https://github.com/dequelabs/axe-core) in Chromium. It fails on serious or critical WCAG A and AA problems on key pages, and on text that misses AA contrast in light or dark mode. It also checks that the skip link comes first and that pages render with reduced motion. **CI doesn't run this suite yet**, so a local run is the only automated check before merge.

In the pull request, say what you checked by hand, for example "tabbed through the new menu" or "read the dialog with VoiceOver in Safari." For visual changes, screenshots in both themes help.

## Reporting accessibility issues

If something in Blume, a site built with it, or useblume.dev gets in your way, please tell us. You don't need to know the cause, which guideline it breaks, or whether it counts as an accessibility issue.

To report one, [open an issue](https://github.com/haydenbleasel/blume/issues/new/choose) with "Accessibility" in the title. The bug report template works, and you can skip any field that doesn't apply. Blume is open source, so all reports go through public issues.

If you have them, these details help:

- what you were trying to do
- the page URL, or the command you ran
- what happened, and what you expected to happen
- your browser and operating system
- any assistive technology or settings you use, such as a screen reader, zoom, voice control, high contrast, or reduced motion, with versions if you know them
- your Blume version, if it's your own site

Screenshots and recordings help, but they're optional. You never need to tell us about a disability or explain why you use a setting.

### Severity

Maintainers assign severity during triage, based on how much a barrier stops someone from getting something done. You don't need to choose one.

| Severity | What it means | For example |
| --- | --- | --- |
| Blocker | Someone can't complete a task, and there's no workaround. | Search can't be opened from the keyboard, or a page's content can't be reached with a screen reader. |
| Major | The task is possible but much harder, or only with a workaround. | A button a screen reader announces only as "button," or body text too faint to read in dark mode. |
| Minor | An annoyance that doesn't stop anyone. | An extra Tab stop, or a label that's read out twice. |

### How we respond

- We'll reply on the issue to confirm we've seen it. If we can't reproduce the problem, we'll ask questions.
- If there's a workaround, such as another way to reach the same content or a config change for site owners, we'll share it while we work on a fix.
- We'll post progress on the issue. Blockers take priority over other work.
- Fixes ship in a patch release and appear in the [changelog](packages/blume/CHANGELOG.md). When a fix lands, we'll comment on the issue and ask you to try it. If it doesn't work for you, reply and we'll reopen it.

We don't offer a timeline for fixes.

## Ownership and maintenance

Blume's maintainer, [@haydenbleasel](https://github.com/haydenbleasel), is responsible for accessibility: triaging reports, reviewing changes that affect what readers see and use, and keeping this document accurate.

We review this document at least once a year, and whenever a release changes navigation, layout, or theming in a way that affects what it says. The date at the top shows the last review. If someone else takes over this responsibility, they'll be named here.

## Supported environments

This section lists only what we've tested, so you can tell where support is verified and where it's only intended.

- **Tested automatically:** Chromium at a desktop window size, in light and dark mode, plus one check with reduced motion turned on. The checks cover a few pages of useblume.dev: the home page, `/docs`, `/docs/quickstart`, and `/docs/content/components`.
- **Keyboard:** designed for, but only the skip link is tested automatically.
- **Not yet evaluated:** Firefox, Safari, and mobile browsers; screen readers such as VoiceOver, NVDA, JAWS, and TalkBack; screen magnifiers; voice control; switch access; and Windows high contrast mode. We intend Blume to work with all of them, but we have no test results to point to. Reports from any of these setups are especially welcome.

## Known limitations

- **No formal evaluation.** Nobody has audited Blume against WCAG, and there's no recorded screen reader testing.
- **The browser accessibility checks don't run in CI**, and they cover a few pages of one site in one browser. A problem elsewhere can ship unnoticed until someone reports it.
- **Code colors aren't held to the contrast ratio.** Some syntax-highlighting colors in code blocks and diffs fall below 4.5:1 against their background. The code is still plain text you can select, and the copy button copies the whole sample.
- **Diagrams may not be readable with a screen reader.** Mermaid diagrams are drawn in the browser, and we haven't checked how screen readers announce them. Authors should describe important diagrams in the text around them.
- **Every Markdown table adds a Tab stop**, even when it fits on screen, so keyboard users can scroll the ones that don't. Screen readers don't announce a name for that scroll area.
- **`blume audit` only checks the colors in your theme config.** It doesn't render pages, so it doesn't measure colors written by hand in MDX or `theme.css`.
- **YouTube embeds rely on the video's own captions.** Blume can't add captions to a video that doesn't have them.

There are no open accessibility issues right now. Past reports are on the [issue tracker](https://github.com/haydenbleasel/blume/issues?q=is%3Aissue+accessibility).

## Feedback and improvements

Ideas for making Blume more accessible, or for improving this document, are welcome as [issues](https://github.com/haydenbleasel/blume/issues) or pull requests that edit this file. If a barrier is stopping you right now, use [the reporting process above](#reporting-accessibility-issues) so it gets triaged.
