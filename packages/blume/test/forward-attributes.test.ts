import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { join } from "pathe";

import {
  forwardAttributes,
  forwardedOfKind,
  isForwardedAttribute,
} from "../src/components/forward-attributes.ts";
import { BUILTIN_CHILD_PROPS } from "../src/core/builtin-tags.ts";

describe("isForwardedAttribute", () => {
  it("matches agent marks and ARIA attributes, nothing else", () => {
    for (const name of [
      "data-agent-hidden",
      "data-agent-secret",
      "data-agent-confirm",
      // A misspelled mark passes, so the agent bridge can warn about it.
      "data-agent-confim",
      "aria-label",
      "aria-describedby",
    ]) {
      expect({ forwarded: isForwardedAttribute(name), name }).toStrictEqual({
        forwarded: true,
        name,
      });
    }

    for (const name of [
      "data-agent",
      "data-agent-",
      "data-agentic",
      "data-blume-tab-panel",
      "aria",
      "aria-",
      "aria-Label",
      "role",
      "title",
      "class",
      "onclick",
    ]) {
      expect({ forwarded: isForwardedAttribute(name), name }).toStrictEqual({
        forwarded: false,
        name,
      });
    }
  });
});

describe("forwardAttributes", () => {
  it("keeps the three agent marks as an author writes them in MDX", () => {
    // `<Callout data-agent-hidden>` hands the component `true`.
    expect(
      forwardAttributes({
        "data-agent-confirm": "Deletes the project",
        "data-agent-hidden": true,
        "data-agent-secret": "",
        title: "Recovery codes",
        type: "warning",
      })
    ).toStrictEqual({
      "data-agent-confirm": "Deletes the project",
      "data-agent-hidden": "",
      "data-agent-secret": "",
    });
  });

  it("drops a mark set to false, which would still mark the element", () => {
    expect(
      forwardAttributes({
        "data-agent-hidden": false,
        "data-agent-secret": null,
        "data-agent-confirm": undefined,
      })
    ).toStrictEqual({});
  });

  it("writes ARIA booleans and numbers as their strings", () => {
    expect(
      forwardAttributes({
        "aria-busy": false,
        "aria-hidden": true,
        "aria-label": "Install steps",
        "aria-level": 2,
        "data-agent-step": 3,
      })
    ).toStrictEqual({
      "aria-busy": "false",
      "aria-hidden": "true",
      "aria-label": "Install steps",
      "aria-level": "2",
      "data-agent-step": "3",
    });
  });

  it("leaves out values an attribute can't carry", () => {
    expect(
      forwardAttributes({
        "aria-label": { text: "x" },
        "aria-owns": ["a", "b"],
        "data-agent-confirm": () => "x",
      })
    ).toStrictEqual({});
  });

  it("never replaces the ARIA a component computes", () => {
    expect(
      forwardAttributes(
        {
          "aria-describedby": "my-hint",
          "aria-label": "Docs",
          "data-agent-confirm": "Opens another site",
        },
        ["aria-describedby"]
      )
    ).toStrictEqual({
      "aria-label": "Docs",
      "data-agent-confirm": "Opens another site",
    });
  });

  it("forwards nothing for props without these attributes", () => {
    expect(forwardAttributes({})).toStrictEqual({});
    expect(forwardAttributes({ cols: 2, title: "Cards" })).toStrictEqual({});
  });
});

describe("forwardedOfKind", () => {
  const forwarded = forwardAttributes({
    "aria-label": "Source",
    "data-agent-confirm": "Opens the folder",
    "data-agent-hidden": true,
    name: "src",
  });

  it("keeps only the agent marks", () => {
    expect(forwardedOfKind(forwarded, "mark")).toStrictEqual({
      "data-agent-confirm": "Opens the folder",
      "data-agent-hidden": "",
    });
  });

  it("keeps only the ARIA attributes", () => {
    expect(forwardedOfKind(forwarded, "aria")).toStrictEqual({
      "aria-label": "Source",
    });
  });
});

const source = (tag: string): string =>
  readFileSync(
    join(import.meta.dir, "../src/components/content", `${tag}.astro`),
    "utf-8"
  );

/**
 * Every built-in that shows its children, plus the trees, Update, and
 * Changelog, passes
 * the attributes through. `.astro` files aren't type-checked or linted, so
 * this pins that each computes the attributes and spreads them; the built
 * output is checked in `configured-integrations.test.ts`.
 */
describe("content components", () => {
  const FORWARDING = [
    ...BUILTIN_CHILD_PROPS.keys(),
    "Changelog",
    "Color",
    "ColorItem",
    "ColorRow",
    "FileTree",
    "Tree",
    "TreeFile",
    "Update",
    "YouTube",
  ].toSorted();

  it("computes and spreads the forwarded attributes", () => {
    for (const tag of FORWARDING) {
      const text = source(tag);

      expect({
        computes: text.includes("const forwarded = forwardAttributes("),
        spreads: text.includes("{...forwarded}"),
        tag,
      }).toStrictEqual({ computes: true, spreads: true, tag });
    }
  });

  it("reserves the ARIA a component sets on its outer element", () => {
    // The tabs script labels each panel with its tab.
    expect(source("Tab")).toContain(
      'forwardAttributes(Astro.props, ["aria-labelledby"])'
    );

    // An external link points at the new-tab hint.
    for (const tag of ["Card", "Tile"]) {
      expect(source(tag)).toContain("Object.keys(newTabAttrs(href))");
    }

    // A color's copy button is named by its copy label.
    expect(source("ColorItem")).toContain(
      'forwardAttributes(Astro.props, ["aria-label"])'
    );
    // The tree script sets each item's level.
    expect(source("TreeFile")).toContain(
      'forwardAttributes(Astro.props, ["aria-level"])'
    );
  });

  it("names a tab list with its label, and keeps the marks on the outer element", () => {
    const tabs = source("Tabs");

    // The naming ARIA is spread on the element with role="tablist" only.
    expect(tabs).toMatch(/"tablist"\s*\}\s*\{\.\.\.listNames\}/u);
    expect(tabs.match(/\{\.\.\.listNames\}/gu)).toHaveLength(1);
    // The dropdown has no list role, so its select takes the name.
    expect(tabs).toContain('list.getAttribute("aria-label")');
  });

  it("wraps a CodeBlock's children only when they carry an attribute", () => {
    // Without `code`, the children render with no element of their own, so
    // the wrapper appears only when something is forwarded to it.
    const block = source("CodeBlock");

    expect(block).toContain(
      "const wrapChildren = Object.keys(forwarded).length > 0;"
    );
    expect(block).toMatch(/<div \{\.\.\.forwarded\}>\s*<slot \/>/u);
    expect(block).toMatch(/\) : \(\s*<slot \/>\s*\)/u);
  });

  it("describes a tooltip's trigger with its tip and any authored description", () => {
    const tooltip = source("Tooltip");

    // The authored description is reserved off the outer element, and joins
    // the tip's id on the focusable trigger.
    expect(tooltip).toContain(
      'forwardAttributes(Astro.props, ["aria-describedby"])'
    );
    expect(tooltip).toMatch(/aria-describedby=\{describedBy\}/u);
  });

  it("puts a folder's marks on its wrapper and its ARIA on its row", () => {
    const folder = source("TreeFolder");

    expect(folder).toContain(
      'const forwarded = forwardAttributes(Astro.props, [\n  "aria-expanded",\n  "aria-level",\n]);'
    );
    // Both the openable and the fixed folder spread each.
    expect(folder.match(/role="none"\n\s+\{\.\.\.marks\}/gu)).toHaveLength(2);
    expect(folder.match(/role="treeitem"\n\s+\{\.\.\.aria\}/gu)).toHaveLength(
      2
    );
  });
});
