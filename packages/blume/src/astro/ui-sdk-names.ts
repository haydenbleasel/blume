import { HTMLElement, parse } from "node-html-parser";

import type { Diagnostic } from "../core/types.ts";
import { lineAndColumn, mdxNamingMarkup } from "./ui-sdk.ts";
import type { UiSdkPageSource } from "./ui-sdk.ts";

/**
 * `blume validate`'s check that every UI SDK control on a page has an
 * accessible name: the name screen readers announce, and the one browser
 * agents find a control by. It mirrors shadscan's `ui-sdk-controls-named`
 * rule for the web tags, so a Blume site and a shadscan scan agree on which
 * controls fail. The parts and how each is named come from UI SDK's own
 * docs, by way of that rule's overlay (reviewed against 0.1.0-beta.24):
 *
 * - items and tabs are named by their visible text only;
 * - buttons (triggers, closes, toggles) by visible text, or when they have
 *   none, `aria-label` or a `title` on the native button inside (UI SDK's own
 *   name computation reads `title` too, where shadscan's rule doesn't);
 * - a tab list by `aria-label`;
 * - dialog and drawer content by its title part, or `aria-label`;
 * - form controls by a field label, a `<label>`, their label part, or
 *   `aria-label` on the control or the input inside it.
 *
 * A title, label, or label part names a control only when it shows text: an
 * empty `<ui-dialog-title>` leaves its dialog unnamed.
 */

/** Items and tabs: named only by their visible text. */
const ITEM_PARTS = new Set([
  "ui-autocomplete-item",
  "ui-combobox-item",
  "ui-command-item",
  "ui-listbox-item",
  "ui-menu-checkbox-item",
  "ui-menu-item",
  "ui-menu-radio-item",
  "ui-segmented-control-item",
  "ui-select-item",
  "ui-tabs-tab",
  "ui-tree-item",
  "ui-trigger-menu-item",
]);

/** Buttons: named by visible text, or `aria-label` when there is none. */
const TEXT_PARTS = new Set([
  "ui-alert-dialog-close",
  "ui-alert-dialog-trigger",
  "ui-button",
  "ui-collapsible-trigger",
  "ui-dialog-close",
  "ui-dialog-trigger",
  "ui-drawer-close",
  "ui-drawer-trigger",
  "ui-menu-trigger",
  "ui-popover-close",
  "ui-popover-trigger",
  "ui-toast-close",
  "ui-toggle",
  "ui-toolbar-button",
]);

/** Lists: named by `aria-label` only. */
const LIST_PARTS = new Set(["ui-tabs-list"]);

/** Content parts and the title part inside each that names it. */
const CONTENT_PARTS = new Map([
  ["ui-alert-dialog-content", "ui-alert-dialog-title"],
  ["ui-dialog-content", "ui-dialog-title"],
  ["ui-drawer-content", "ui-drawer-title"],
]);

/** Form controls, each with the label part that can name it from inside, if any. */
const FIELD_PARTS = new Map<string, string | null>([
  ["ui-autocomplete", "ui-autocomplete-label"],
  ["ui-checkbox", null],
  ["ui-color-picker", null],
  ["ui-combobox", "ui-combobox-label"],
  ["ui-date-input", null],
  ["ui-date-picker", null],
  ["ui-file-input", null],
  ["ui-input", null],
  ["ui-listbox", null],
  ["ui-number-input", null],
  ["ui-otp-input", null],
  ["ui-password-input", null],
  ["ui-radio-group", null],
  ["ui-rating", null],
  ["ui-segmented-control", null],
  ["ui-select", "ui-select-label"],
  ["ui-slider", null],
  ["ui-switch", null],
  ["ui-textarea", null],
  ["ui-time-input", null],
  ["ui-token-input", null],
]);

/** Inner parts whose text (a file trigger's) names the control they sit in. */
const NAMING_TEXT_PARTS = new Set(["ui-file-input-trigger"]);

const NAME_ATTRIBUTES = ["aria-label", "aria-labelledby"];

const hasNameAttribute = (element: HTMLElement): boolean =>
  NAME_ATTRIBUTES.some(
    (name) => (element.getAttribute(name) ?? "").trim() !== ""
  );

const tagOf = (element: HTMLElement): string =>
  element.rawTagName?.toLowerCase() ?? "";

const ancestors = function* ancestors(
  element: HTMLElement
): Generator<HTMLElement> {
  let parent = element.parentNode;

  while (parent?.rawTagName) {
    yield parent;
    parent = parent.parentNode;
  }
};

/**
 * The mark that keeps a region from agents. Named, not inlined: the parsed
 * elements are node-html-parser's, which have no `dataset`.
 */
const AGENT_HIDDEN = "data-agent-hidden";

/** Whether the element or an ancestor is kept from screen readers and agents. */
const isHidden = (element: HTMLElement): boolean =>
  [element, ...ancestors(element)].some(
    (node) =>
      node.getAttribute("aria-hidden") === "true" ||
      node.hasAttribute(AGENT_HIDDEN)
  );

/**
 * The text an element shows: its text and the `alt` of its images, without
 * anything hidden from assistive tech, or inside `skip` (the control a
 * wrapping label holds, which isn't the label's text). An MDX expression
 * (`{label}`) is text that can't be read here, so it counts as a name.
 */
const visibleText = (element: HTMLElement, skip?: HTMLElement): string => {
  const parts: string[] = [];

  for (const node of element.childNodes) {
    if (node.nodeType === 3) {
      parts.push(node.rawText);
    } else if (
      node instanceof HTMLElement &&
      node !== skip &&
      node.getAttribute("aria-hidden") !== "true"
    ) {
      parts.push(
        tagOf(node) === "img"
          ? (node.getAttribute("alt") ?? "")
          : visibleText(node, skip)
      );
    }
  }

  return parts.join("").trim();
};

/** Whether any of the elements shows text (see {@link visibleText}). */
const anyShowsText = (elements: HTMLElement[]): boolean =>
  elements.some((element) => visibleText(element) !== "");

/** What's inside an element and not hidden, which is all that can name it. */
const shownWithin = (element: HTMLElement, selector: string): HTMLElement[] =>
  element.querySelectorAll(selector).filter((child) => !isHidden(child));

/**
 * Whether the native button or link inside a button part has a `title`,
 * which names it when it has no text or ARIA name.
 */
const titledWithin = (element: HTMLElement): boolean =>
  shownWithin(element, "button, a").some(
    (child) => (child.getAttribute("title") ?? "").trim() !== ""
  );

/**
 * Whether the element or anything shown inside it carries
 * `aria-label`/`aria-labelledby`: a hidden icon's label names nothing.
 */
const namedWithin = (element: HTMLElement): boolean =>
  hasNameAttribute(element) ||
  shownWithin(element, "*").some((child) => hasNameAttribute(child));

/**
 * The ids a page's `<label for>` (or `ui-label for`) elements point at, for
 * the labels that show text.
 */
const labeledIds = (root: HTMLElement): Set<string> =>
  new Set(
    root
      .querySelectorAll("label, ui-label")
      .filter((label) => visibleText(label) !== "")
      .map((label) => label.getAttribute("for") ?? "")
      .filter(Boolean)
  );

const hasLabeledId = (element: HTMLElement, ids: Set<string>): boolean =>
  [element, ...element.querySelectorAll("[id]")].some((node) =>
    ids.has(node.getAttribute("id") ?? "")
  );

/** A field control's name: a field label, a `<label>`, a label part, or ARIA. */
const fieldNamed = (
  element: HTMLElement,
  labelPart: string | null,
  ids: Set<string>
): boolean =>
  namedWithin(element) ||
  hasLabeledId(element, ids) ||
  (labelPart !== null && anyShowsText(element.querySelectorAll(labelPart))) ||
  anyShowsText(element.querySelectorAll([...NAMING_TEXT_PARTS].join(", "))) ||
  [...ancestors(element)].some((parent) => {
    const tag = tagOf(parent);

    return tag === "label" || tag === "ui-label"
      ? visibleText(parent, element) !== ""
      : tag === "ui-field" &&
          anyShowsText(parent.querySelectorAll("ui-field-label, ui-label"));
  });

/** What an unnamed control needs, or null when it has a name. */
const missingName = (element: HTMLElement, ids: Set<string>): string | null => {
  const tag = tagOf(element);

  if (ITEM_PARTS.has(tag)) {
    return visibleText(element) === "" ? "visible text" : null;
  }

  if (TEXT_PARTS.has(tag)) {
    return visibleText(element) === "" &&
      !namedWithin(element) &&
      !titledWithin(element)
      ? "visible text, or an `aria-label` on its button when it shows only an icon"
      : null;
  }

  if (LIST_PARTS.has(tag)) {
    return hasNameAttribute(element) ? null : "an `aria-label`";
  }

  const title = CONTENT_PARTS.get(tag);

  if (title) {
    return anyShowsText(element.querySelectorAll(title)) ||
      hasNameAttribute(element)
      ? null
      : `a \`<${title}>\`, or an \`aria-label\``;
  }

  const labelPart = FIELD_PARTS.get(tag);

  if (labelPart !== undefined) {
    return fieldNamed(element, labelPart, ids)
      ? null
      : "a `<ui-field-label>` in its `<ui-field>`, a `<label>`, or an `aria-label` on its input";
  }

  return null;
};

/** Self-closing custom elements, which the HTML parser would otherwise leave open. */
const SELF_CLOSING =
  /<(?<tag>[a-z][\d.a-z-]*-[\d.a-z-]*)(?<attributes>(?:\s[^<>]*?)?)\/>/gu;

/**
 * Every UI SDK control on the pages with no accessible name, one warning per
 * control at its line. Controls inside `aria-hidden` or `data-agent-hidden`
 * regions are left out: nothing reads them.
 */
export const unnamedUiSdkControlDiagnostics = (
  pages: readonly UiSdkPageSource[]
): Diagnostic[] =>
  pages.flatMap((page) => {
    const markup = mdxNamingMarkup(page.source);

    if (!markup.includes("<ui-")) {
      return [];
    }

    // Expanding a self-closing tag moves what follows it on its line, but
    // adds no line, so each control's line is still where the author wrote it.
    const html = markup.replaceAll(
      SELF_CLOSING,
      "<$<tag>$<attributes>></$<tag>>"
    );

    const root = parse(html, { comment: false });
    const ids = labeledIds(root);

    return root.querySelectorAll("*").flatMap((element) => {
      const needs = isHidden(element) ? null : missingName(element, ids);
      const tag = tagOf(element);

      return needs
        ? [
            {
              code: "BLUME_UI_SDK_UNNAMED_CONTROL",
              file: page.file,
              line: lineAndColumn(html, element.range[0]).line,
              message: `<${tag}> in ${page.route} has no accessible name, so screen readers and browser agents can't tell what it is.`,
              severity: "warning" as const,
              suggestion: `Give it ${needs}.`,
            },
          ]
        : [];
    });
  });
