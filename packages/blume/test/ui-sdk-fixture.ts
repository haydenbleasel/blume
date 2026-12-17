import { mkdir, writeFile } from "node:fs/promises";

import { dirname, join } from "pathe";

/**
 * A stand-in `@ui-sdk/web` and `@ui-sdk/core` install, written into a
 * fixture's `node_modules`: the same manifest shapes as the real packages
 * (`custom-elements.json` schema 2.x, subpath exports per entry, the two
 * stylesheets), with markers a build test can find in its output. Tests
 * don't depend on the real beta, so a release that changes a component
 * can't break them; the sandbox builds against the real one.
 */

export const FAKE_UI_SDK_VERSION = "0.1.0-beta.25";

/** A string each fake entry module carries, so its chunk can be found in a build. */
export const entryMarker = (entry: string): string => `FAKE_UI_SDK_${entry}`;

/** The rule the fake `web.css` holds, findable in built CSS. */
export const WEB_CSS_MARKER = "fake-ui-sdk-web";

const definition = (tag: string, module: string) => ({
  declaration: { module, name: tag },
  kind: "custom-element-definition",
  name: tag,
});

/** The fake manifest: tabs and dialog, a re-exporting module, and an unexported one. */
export const FAKE_MANIFEST = {
  modules: [
    {
      exports: ["ui-tabs", "ui-tabs-list", "ui-tabs-tab", "ui-tabs-panel"].map(
        (tag) => definition(tag, "dist/entries/tabs.js")
      ),
      kind: "javascript-module",
      path: "dist/entries/tabs.js",
    },
    {
      exports: [
        // Re-exported here, declared in tabs: it stays tabs'.
        definition("ui-tabs-tab", "dist/entries/tabs.js"),
        ...[
          "ui-dialog",
          "ui-dialog-trigger",
          "ui-dialog-content",
          "ui-dialog-title",
          "ui-dialog-close",
        ].map((tag) => definition(tag, "dist/entries/dialog.js")),
        { kind: "js", name: "dialogHelper" },
      ],
      kind: "javascript-module",
      path: "dist/entries/dialog.js",
    },
    {
      // No subpath exports this module, so it's never an entry.
      exports: [definition("ui-internal", "dist/internal.js")],
      kind: "javascript-module",
      path: "dist/internal.js",
    },
    { kind: "javascript-module", path: "dist/empty.js" },
  ],
  schemaVersion: "2.1.0",
};

const entryModule = (entry: string, tags: string[]): string =>
  `const marker = ${JSON.stringify(entryMarker(entry))};
if (globalThis.customElements) {
  for (const tag of ${JSON.stringify(tags)}) {
    if (!customElements.get(tag)) {
      customElements.define(tag, class extends HTMLElement {});
    }
  }
  globalThis[marker] = true;
}
`;

/** A string the fake agent module carries, so its chunk can be found in a build. */
export const AGENT_MARKER = "FAKE_UI_SDK_agent";

/**
 * The fake `@ui-sdk/web/agent`: the shape Blume's bridge takes (`agentTools`
 * and `createAgent`), with a bridge whose page has no components.
 */
const agentModule = `globalThis[${JSON.stringify(AGENT_MARKER)}] = true;
export const agentTools = [
  { description: "Lists the page's components.", inputSchema: { type: "object" }, name: "snapshot" },
];
export const createAgent = () => ({
  act: async () => ({ ok: true, steps: [] }),
  query: async () => [],
  snapshot: () => [],
});
`;

const write = async (path: string, content: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf-8");
};

export interface FakeUiSdkOptions {
  /** `@ui-sdk/core`'s version, or false to leave it out. */
  core?: string | false;
  /** `@ui-sdk/web`'s version. */
  web?: string;
}

/** Writes the fake packages under `<root>/node_modules/@ui-sdk`. */
export const writeFakeUiSdk = async (
  root: string,
  options: FakeUiSdkOptions = {}
): Promise<void> => {
  const web = join(root, "node_modules", "@ui-sdk", "web");
  const core = join(root, "node_modules", "@ui-sdk", "core");
  const coreVersion = options.core ?? FAKE_UI_SDK_VERSION;

  await Promise.all([
    write(
      join(web, "package.json"),
      JSON.stringify({
        exports: {
          "./agent": "./dist/agent.js",
          "./dialog": "./dist/entries/dialog.js",
          "./package.json": "./package.json",
          "./tabs": {
            default: "./dist/entries/tabs.js",
            types: "./dist/entries/tabs.d.ts",
          },
          "./types/*": { types: "./dist/*.d.ts" },
        },
        name: "@ui-sdk/web",
        type: "module",
        version: options.web ?? FAKE_UI_SDK_VERSION,
      })
    ),
    write(join(web, "custom-elements.json"), JSON.stringify(FAKE_MANIFEST)),
    write(join(web, "dist", "agent.js"), agentModule),
    write(
      join(web, "dist", "entries", "tabs.js"),
      entryModule("tabs", [
        "ui-tabs",
        "ui-tabs-list",
        "ui-tabs-tab",
        "ui-tabs-panel",
      ])
    ),
    write(
      join(web, "dist", "entries", "dialog.js"),
      entryModule("dialog", [
        "ui-dialog",
        "ui-dialog-trigger",
        "ui-dialog-content",
        "ui-dialog-title",
        "ui-dialog-close",
      ])
    ),
    ...(coreVersion === false
      ? []
      : [
          write(
            join(core, "package.json"),
            JSON.stringify({
              exports: {
                "./layer.css": "./dist/layer.css",
                "./package.json": "./package.json",
                "./web.css": "./dist/web.css",
              },
              name: "@ui-sdk/core",
              version: coreVersion,
            })
          ),
          write(
            join(core, "dist", "layer.css"),
            "@layer ui-sdk;\n@layer ui-sdk {\n  :where([data-slot][hidden]) {\n    display: none !important;\n  }\n}\n"
          ),
          write(
            join(core, "dist", "web.css"),
            `@layer ui-sdk {\n  .${WEB_CSS_MARKER} {\n    color: red;\n  }\n}\n`
          ),
        ]),
  ]);
};
