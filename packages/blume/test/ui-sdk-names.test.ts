import { describe, expect, it } from "bun:test";

import { unnamedUiSdkControlDiagnostics } from "../src/astro/ui-sdk-names.ts";

/** The unnamed controls on one page, as `[tag, line]` pairs. */
const unnamed = (source: string): [string, number | undefined][] =>
  unnamedUiSdkControlDiagnostics([
    { file: "/docs/a.mdx", route: "/a", source },
  ]).map((diagnostic) => [
    diagnostic.message.slice(1, diagnostic.message.indexOf(">")),
    diagnostic.line,
  ]);

describe("unnamedUiSdkControlDiagnostics", () => {
  it("passes a page with no UI SDK tags without parsing it", () => {
    expect(unnamed("# Plain\n\n<div><button></button></div>\n")).toEqual([]);
  });

  it("names items and tabs only by their visible text", () => {
    expect(
      unnamed(
        [
          '<ui-tabs-list aria-label="Settings">',
          '  <ui-tabs-tab value="a"><button>Account</button></ui-tabs-tab>',
          '  <ui-tabs-tab value="b"><button aria-label="Ignored"></button></ui-tabs-tab>',
          "</ui-tabs-list>",
          '<ui-menu-item value="x"><img alt="Rename" /></ui-menu-item>',
          '<ui-menu-item value="y">{label}</ui-menu-item>',
        ].join("\n")
      )
    ).toEqual([["ui-tabs-tab", 3]]);
  });

  it("names buttons by text, or by aria-label when they show only an icon", () => {
    expect(
      unnamed(
        [
          "<ui-dialog-trigger><button>Open</button></ui-dialog-trigger>",
          '<ui-dialog-close><button aria-label="Close"><svg aria-hidden="true"></svg></button></ui-dialog-close>',
          '<ui-menu-trigger><button><svg aria-hidden="true"><text>x</text></svg></button></ui-menu-trigger>',
          '<ui-toggle aria-labelledby="bold-label"><button></button></ui-toggle>',
          '<ui-popover-trigger><button aria-label="  "></button></ui-popover-trigger>',
        ].join("\n")
      )
    ).toEqual([
      ["ui-menu-trigger", 3],
      ["ui-popover-trigger", 5],
    ]);
  });

  it("names a tab list only by aria-label", () => {
    expect(
      unnamed(
        '<ui-tabs-list>\n  <ui-tabs-tab value="a"><button>A</button></ui-tabs-tab>\n</ui-tabs-list>\n<ui-tabs-list aria-labelledby="h"></ui-tabs-list>\n'
      )
    ).toEqual([["ui-tabs-list", 1]]);
  });

  it("names a button by a title on its native button too", () => {
    expect(
      unnamed(
        [
          '<ui-button><button title="Save"><svg aria-hidden="true"></svg></button></ui-button>',
          '<ui-toolbar-button><a href="/x" title="Bold"></a></ui-toolbar-button>',
          '<ui-button><button title="  "></button></ui-button>',
          // The wrapper displays as `contents`, so its title names nothing.
          '<ui-button title="Save"><button></button></ui-button>',
        ].join("\n")
      )
    ).toEqual([
      ["ui-button", 3],
      ["ui-button", 4],
    ]);
  });

  it("names dialog content by its title part, or aria-label", () => {
    expect(
      unnamed(
        [
          "<ui-dialog-content hidden>",
          "  <ui-dialog-title>Project</ui-dialog-title>",
          "</ui-dialog-content>",
          '<ui-drawer-content aria-label="Filters"></ui-drawer-content>',
          "<ui-alert-dialog-content></ui-alert-dialog-content>",
          "<ui-dialog-content><ui-dialog-title>{title}</ui-dialog-title></ui-dialog-content>",
          "<ui-dialog-content><ui-dialog-title> </ui-dialog-title></ui-dialog-content>",
        ].join("\n")
      )
    ).toEqual([
      ["ui-alert-dialog-content", 5],
      ["ui-dialog-content", 7],
    ]);
  });

  it("names form controls by a field label, a label, a label part, or ARIA", () => {
    expect(
      unnamed(
        [
          "<ui-field>",
          "  <ui-field-label>Email</ui-field-label>",
          "  <ui-input><input /></ui-input>",
          "</ui-field>",
          "<label>Notify <ui-switch><button></button></ui-switch></label>",
          '<ui-checkbox><button id="terms"></button></ui-checkbox><label for="terms">Terms</label>',
          "<ui-select><ui-select-label>Fruit</ui-select-label></ui-select>",
          '<ui-slider><ui-slider-thumb aria-label="Volume"></ui-slider-thumb></ui-slider>',
          "<ui-file-input><ui-file-input-trigger><button>Browse</button></ui-file-input-trigger></ui-file-input>",
          "<ui-field><ui-textarea><textarea></textarea></ui-textarea></ui-field>",
          "<ui-combobox><input /></ui-combobox>",
          "<ui-file-input><ui-file-input-trigger><button></button></ui-file-input-trigger></ui-file-input>",
          '<ui-radio-group id="unlabeled"></ui-radio-group>',
        ].join("\n")
      )
    ).toEqual([
      ["ui-textarea", 10],
      ["ui-combobox", 11],
      ["ui-file-input", 12],
      ["ui-radio-group", 13],
    ]);
  });

  it("names form controls only by labels that show text", () => {
    expect(
      unnamed(
        [
          "<ui-field><ui-field-label></ui-field-label><ui-input><input /></ui-input></ui-field>",
          "<label><ui-switch><button>On</button></ui-switch></label>",
          '<ui-checkbox><button id="news"></button></ui-checkbox><label for="news"> </label>',
          "<ui-select><ui-select-label></ui-select-label></ui-select>",
          "<ui-field><ui-field-label>{label}</ui-field-label><ui-input><input /></ui-input></ui-field>",
          "<ui-label>Size <ui-slider><ui-slider-thumb></ui-slider-thumb></ui-slider></ui-label>",
        ].join("\n")
      )
    ).toEqual([
      ["ui-input", 1],
      ["ui-switch", 2],
      ["ui-checkbox", 3],
      ["ui-select", 4],
    ]);
  });

  it("reads no name off a hidden icon inside a button", () => {
    expect(
      unnamed(
        [
          '<ui-dialog-close><button><svg aria-hidden="true" aria-label="Close"></svg></button></ui-dialog-close>',
          '<ui-dialog-trigger><button><span aria-hidden="true"><a title="Open"></a></span></button></ui-dialog-trigger>',
          '<ui-dialog-trigger><button aria-label="Open"><svg aria-hidden="true"></svg></button></ui-dialog-trigger>',
        ].join("\n")
      )
    ).toEqual([
      ["ui-dialog-close", 1],
      ["ui-dialog-trigger", 2],
    ]);
  });

  it("reads a code span's text as a name, but no tag in it", () => {
    expect(
      unnamed(
        [
          '<ui-tabs-list aria-label="`Settings`"></ui-tabs-list>',
          "<ui-dialog-trigger><button>`Open`</button></ui-dialog-trigger>",
          "<ui-dialog-content><ui-dialog-title>`config.ts`</ui-dialog-title></ui-dialog-content>",
          "<ui-field><ui-field-label>`--port`</ui-field-label><ui-input></ui-input></ui-field>",
          "Write `<ui-dialog-trigger></ui-dialog-trigger>` for a trigger.",
        ].join("\n")
      )
    ).toEqual([]);
  });

  it("skips controls kept from screen readers and agents, and code", () => {
    expect(
      unnamed(
        [
          '<div aria-hidden="true"><ui-dialog-trigger><button></button></ui-dialog-trigger></div>',
          "<section data-agent-hidden><ui-toggle><button></button></ui-toggle></section>",
          "```html",
          "<ui-toggle><button></button></ui-toggle>",
          "```",
        ].join("\n")
      )
    ).toEqual([]);
  });

  it("reads a self-closing part as an empty one, on its own line", () => {
    const diagnostics = unnamedUiSdkControlDiagnostics([
      {
        file: "/docs/a.mdx",
        route: "/a",
        source: "<ui-tabs-list />\n\n<ui-alert-dialog-content/>\n",
      },
    ]);

    expect(diagnostics.map((diagnostic) => diagnostic.line)).toEqual([1, 3]);
    expect(diagnostics[0]).toEqual({
      code: "BLUME_UI_SDK_UNNAMED_CONTROL",
      file: "/docs/a.mdx",
      line: 1,
      message:
        "<ui-tabs-list> in /a has no accessible name, so screen readers and browser agents can't tell what it is.",
      severity: "warning",
      suggestion: "Give it an `aria-label`.",
    });
  });
});
