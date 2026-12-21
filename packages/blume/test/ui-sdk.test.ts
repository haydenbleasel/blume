import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import {
  astroMarkup,
  isInstalledPath,
  lineAndColumn,
  mdxMarkup,
  mdxNamingMarkup,
  missingUiSdkPackages,
  planUiSdk,
  readUiSdkEntries,
  readUiSdkInstall,
  readUiSdkPageSources,
  readUiSdkReactEntries,
  resolvePackageDir,
  resolveUiSdk,
  scanAstroUiSdkTags,
  scanMdxUiSdkTags,
  UI_SDK_LAYER_ORDER,
  UI_SDK_STYLES_COMPONENT_TEMPLATE,
  UI_SDK_THEME_BRIDGE,
  uiSdkEntriesFor,
  uiSdkEntryComponentTemplate,
  uiSdkEntryCss,
  uiSdkGeneratedFiles,
  uiSdkInstallDiagnostics,
  uiSdkPluginConfig,
  uiSdkStylesheetParts,
  uiSdkStylesheetTemplate,
  uiSdkTagEntries,
  uiSdkSourceLine,
  uiSdkTagWarnings,
  uiSdkTagUses,
  uiSdkVitePlugin,
  unknownUiSdkTagDiagnostics,
  withAstroLoaders,
  withMdxLoaders,
} from "../src/astro/ui-sdk.ts";
import type {
  ResolvedUiSdk,
  UiSdkInstall,
  UiSdkTransformContext,
  UiSdkVitePlugin,
} from "../src/astro/ui-sdk.ts";
import { blumeConfigSchema } from "../src/core/schema.ts";
import type { BlumeConfigInput } from "../src/core/schema.ts";
import type { PageRecord } from "../src/core/types.ts";
import {
  FAKE_MANIFEST,
  FAKE_UI_SDK_VERSION,
  writeFakeUiSdk,
} from "./ui-sdk-fixture.ts";

const dirs: string[] = [];

/** The glob a plain `examples` directory's files match (see `discoverExamples`). */
const EXAMPLES_GLOB = "**/*.{astro,jsx,svelte,tsx,vue}";

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

/**
 * A temp project root with an empty `node_modules`, so a bare specifier
 * resolves from nowhere else (Bun falls back to its global cache under a
 * root with no `node_modules` at all).
 */
const projectRoot = async (): Promise<string> => {
  // The real path: resolution follows macOS's `/var` → `/private/var` link.
  const root = await realpath(await mkdtemp(join(tmpdir(), "blume-ui-sdk-")));
  dirs.push(root);
  await mkdir(join(root, "node_modules"), { recursive: true });

  return root;
};

const writeFiles = async (
  root: string,
  files: Record<string, string>
): Promise<void> => {
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content, "utf-8");
    })
  );
};

const uiSdkConfig = (input: BlumeConfigInput["uiSdk"] = {}) =>
  blumeConfigSchema.parse({ uiSdk: input }).uiSdk;

const pkg = (version: string) => ({ dir: "/x", version });

const install = (over: Partial<UiSdkInstall> = {}): UiSdkInstall => ({
  core: pkg(FAKE_UI_SDK_VERSION),
  react: pkg("19.3.0"),
  uiReact: null,
  web: pkg(FAKE_UI_SDK_VERSION),
  ...over,
});

const resolved = (over: Partial<ResolvedUiSdk> = {}): ResolvedUiSdk => ({
  entries: new Map([
    ["ui-dialog", "dialog"],
    ["ui-tabs", "tabs"],
    ["ui-tabs-list", "tabs"],
  ]),
  install: install(),
  styles: "web",
  theme: true,
  ...over,
});

/** The plugin over a project with the fake UI SDK installed. */
const installedPlugin = async () => {
  const root = await projectRoot();
  await writeFakeUiSdk(root);

  return {
    plugin: uiSdkVitePlugin({
      componentsDir: join(root, ".blume/src/generated/ui-sdk"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root,
      runtimeDir: join(root, ".blume"),
      styles: true,
    }),
    root,
  };
};

/** Runs the plugin's transform the way Vite does: as a function, with a context or none. */
const transform = (
  vite: UiSdkVitePlugin,
  code: string,
  id: string,
  context?: UiSdkTransformContext
) => vite.transform.call(context, code, id);

/** The code {@link transform} returns, or undefined when it leaves the file alone. */
const transformedCode = async (
  ...args: Parameters<typeof transform>
): Promise<string | undefined> => {
  const out = await transform(...args);

  return out?.code;
};

const page = (over: Partial<PageRecord>): PageRecord =>
  // SAFETY: the readers under test use only the fields a fixture sets (id,
  // route, format, sourcePath, body); the other PageRecord fields go unread.
  ({ format: "mdx", id: "p", route: "/p", ...over }) as PageRecord;

describe("uiSdk config", () => {
  it("defaults to auto detection with the default look and the theme bridge", () => {
    expect(uiSdkConfig()).toEqual({
      enabled: "auto",
      styles: "web",
      theme: true,
    });
  });

  it("accepts each override", () => {
    expect(
      uiSdkConfig({ enabled: false, styles: "layer", theme: false })
    ).toEqual({ enabled: false, styles: "layer", theme: false });
    expect(uiSdkConfig({ enabled: true, styles: false }).styles).toBe(false);
  });

  it("rejects an unknown key or style", () => {
    expect(
      blumeConfigSchema.safeParse({ uiSdk: { styles: "dark" } }).success
    ).toBe(false);
    expect(
      blumeConfigSchema.safeParse({ uiSdk: { builtIns: true } }).success
    ).toBe(false);
  });
});

describe("resolvePackageDir", () => {
  it("finds a package that exports its package.json", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);

    expect(resolvePackageDir(root, "@ui-sdk/web")).toBe(
      join(root, "node_modules", "@ui-sdk", "web")
    );
  });

  it("counts only a package under node_modules, never Bun's global cache", () => {
    expect(isInstalledPath("/p/node_modules/@ui-sdk/web/package.json")).toBe(
      true
    );
    expect(
      isInstalledPath(
        "/home/u/.bun/install/cache/@ui-sdk/web@0.1.0@@@1/package.json"
      )
    ).toBe(false);
  });

  it("is null when the package doesn't resolve", async () => {
    expect(resolvePackageDir(await projectRoot(), "@ui-sdk/web")).toBeNull();
  });
});

describe("readUiSdkInstall", () => {
  it("reads each package's directory and version", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root, { core: "0.1.0-beta.24" });

    const found = readUiSdkInstall(root);

    expect(found.web).toEqual({
      dir: join(root, "node_modules", "@ui-sdk", "web"),
      version: FAKE_UI_SDK_VERSION,
    });
    expect(found.core?.version).toBe("0.1.0-beta.24");
    expect(found.uiReact).toBeNull();
    expect(found.react).toBeNull();
  });

  it("treats a manifest with no version as not installed", async () => {
    const root = await projectRoot();
    await writeFiles(root, {
      "node_modules/@ui-sdk/web/package.json": JSON.stringify({
        exports: { "./package.json": "./package.json" },
        name: "@ui-sdk/web",
      }),
    });

    expect(readUiSdkInstall(root).web).toBeNull();
  });
});

describe("uiSdkTagEntries", () => {
  // As `readUiSdkEntries` parses it: each subpath's file, or null.
  const exportsField = {
    "./dialog": "./dist/entries/dialog.js",
    "./package.json": "./package.json",
    "./tabs": "./dist/entries/tabs.js",
    "./types": null,
    "./wild/*": "./dist/wild/*.js",
    ".": null,
  };

  it("maps every tag to the entry that declares it", () => {
    const entries = uiSdkTagEntries(FAKE_MANIFEST, exportsField);

    expect(entries.get("ui-tabs")).toBe("tabs");
    expect(entries.get("ui-dialog-title")).toBe("dialog");
    // Re-exported by dialog, declared by tabs.
    expect(entries.get("ui-tabs-tab")).toBe("tabs");
    // Its module isn't exported, so it's no entry's.
    expect(entries.has("ui-internal")).toBe(false);
    expect(entries.size).toBe(9);
  });

  it("lets the declaring module claim a tag a re-exporting module listed first", () => {
    const entries = uiSdkTagEntries(
      {
        modules: [
          {
            exports: [
              {
                declaration: { module: "dist/a.js" },
                kind: "custom-element-definition",
                name: "ui-shared",
              },
            ],
            path: "dist/b.js",
          },
          {
            exports: [
              {
                declaration: { module: "dist/a.js" },
                kind: "custom-element-definition",
                name: "ui-shared",
              },
              { kind: "custom-element-definition" },
            ],
            path: "dist/a.js",
          },
          {
            exports: [
              {
                declaration: { module: "dist/a.js" },
                kind: "custom-element-definition",
                name: "ui-shared",
              },
            ],
            path: "dist/c.js",
          },
          { exports: [] },
        ],
      },
      { "./a": "./dist/a.js", "./b": "./dist/b.js", "./c": "./dist/c.js" }
    );

    expect(entries.get("ui-shared")).toBe("a");
  });

  it("is empty for a manifest with no modules", () => {
    expect(uiSdkTagEntries({}, exportsField).size).toBe(0);
  });
});

describe("readUiSdkEntries", () => {
  it("reads the installed manifest", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);

    expect(
      readUiSdkEntries(join(root, "node_modules", "@ui-sdk", "web")).get(
        "ui-dialog"
      )
    ).toBe("dialog");
  });

  it("is empty without a manifest or an exports field", async () => {
    const root = await projectRoot();
    await writeFiles(root, {
      "bare/custom-elements.json": JSON.stringify(FAKE_MANIFEST),
      "bare/package.json": JSON.stringify({ name: "@ui-sdk/web" }),
    });

    expect(readUiSdkEntries(join(root, "missing")).size).toBe(0);
    expect(readUiSdkEntries(join(root, "bare")).size).toBe(0);
  });
});

describe("resolveUiSdk", () => {
  it("is off when disabled, or when auto finds no @ui-sdk/web", async () => {
    const root = await projectRoot();

    expect(resolveUiSdk(uiSdkConfig(), root)).toBeNull();
    expect(
      resolveUiSdk(uiSdkConfig({ enabled: false }), root, install())
    ).toBeNull();
    expect(
      resolveUiSdk(uiSdkConfig(), root, install({ web: null }))
    ).toBeNull();
  });

  it("is on with only @ui-sdk/react, with no tags to load", async () => {
    const uiSdk = resolveUiSdk(
      uiSdkConfig(),
      await projectRoot(),
      install({ uiReact: pkg(FAKE_UI_SDK_VERSION), web: null })
    );

    expect(uiSdk?.entries.size).toBe(0);
    expect(uiSdk?.install.uiReact?.version).toBe(FAKE_UI_SDK_VERSION);
    expect(missingUiSdkPackages(uiSdk)).toEqual([]);
  });

  it("reads the entries from the install it finds", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);
    const uiSdk = resolveUiSdk(uiSdkConfig({ styles: "layer" }), root);

    expect(uiSdk?.entries.get("ui-tabs-panel")).toBe("tabs");
    expect(uiSdk?.styles).toBe("layer");
    expect(uiSdk?.theme).toBe(true);
  });

  it("still resolves with enabled: true and no install, so the gap can be named", async () => {
    const root = await projectRoot();
    const uiSdk = resolveUiSdk(uiSdkConfig({ enabled: true }), root);

    expect(uiSdk?.entries.size).toBe(0);
    expect(missingUiSdkPackages(uiSdk)).toEqual([
      "@ui-sdk/web",
      "@ui-sdk/core",
    ]);
  });
});

describe("missingUiSdkPackages", () => {
  it("names nothing when UI SDK is off or fully installed", () => {
    expect(missingUiSdkPackages(null)).toEqual([]);
    expect(
      missingUiSdkPackages({
        entries: new Map(),
        install: install(),
        styles: "web",
        theme: true,
      })
    ).toEqual([]);
  });

  it("names only @ui-sdk/core when @ui-sdk/react stands in for web", () => {
    expect(
      missingUiSdkPackages({
        entries: new Map(),
        install: install({
          core: null,
          uiReact: pkg(FAKE_UI_SDK_VERSION),
          web: null,
        }),
        styles: "web",
        theme: true,
      })
    ).toEqual(["@ui-sdk/core"]);
  });

  it("names @ui-sdk/core when only web is installed", () => {
    expect(
      missingUiSdkPackages({
        entries: new Map(),
        install: install({ core: null }),
        styles: "web",
        theme: true,
      })
    ).toEqual(["@ui-sdk/core"]);
  });
});

describe("uiSdkInstallDiagnostics", () => {
  it("passes one supported release on React 19", () => {
    expect(
      uiSdkInstallDiagnostics(install({ uiReact: pkg(FAKE_UI_SDK_VERSION) }))
    ).toEqual([]);
    expect(
      uiSdkInstallDiagnostics(install({ core: null, react: null }))
    ).toEqual([]);
  });

  it("flags web and core on different versions", () => {
    const [mismatch] = uiSdkInstallDiagnostics(
      install({ core: pkg("0.1.0-beta.24") })
    );

    expect(mismatch?.code).toBe("BLUME_UI_SDK_VERSION_MISMATCH");
    expect(mismatch?.suggestion).toContain(
      `@ui-sdk/core@${FAKE_UI_SDK_VERSION}`
    );
  });

  it("flags a version outside the supported range", () => {
    const codes = uiSdkInstallDiagnostics(
      install({
        core: pkg("0.2.0"),
        uiReact: pkg("0.1.0-beta.20"),
        web: pkg("0.2.0"),
      })
    ).map((diagnostic) => [diagnostic.code, diagnostic.message]);

    expect(codes).toEqual([
      [
        "BLUME_UI_SDK_UNSUPPORTED_VERSION",
        "@ui-sdk/web 0.2.0 is outside the versions Blume supports (>=0.1.0-beta.24 <0.2.0).",
      ],
      [
        "BLUME_UI_SDK_UNSUPPORTED_VERSION",
        "@ui-sdk/core 0.2.0 is outside the versions Blume supports (>=0.1.0-beta.24 <0.2.0).",
      ],
      [
        "BLUME_UI_SDK_UNSUPPORTED_VERSION",
        "@ui-sdk/react 0.1.0-beta.20 is outside the versions Blume supports (>=0.1.0-beta.24 <0.2.0).",
      ],
    ]);
  });

  it("errors on @ui-sdk/react with React older than 19, and accepts a 19 prerelease", () => {
    const [react] = uiSdkInstallDiagnostics(
      install({ react: pkg("18.3.1"), uiReact: pkg(FAKE_UI_SDK_VERSION) })
    );

    expect(react).toMatchObject({
      code: "BLUME_UI_SDK_REACT_VERSION",
      severity: "error",
    });
    expect(
      uiSdkInstallDiagnostics(
        install({
          react: pkg("19.0.0-rc.1"),
          uiReact: pkg(FAKE_UI_SDK_VERSION),
        })
      )
    ).toEqual([]);
  });
});

describe("the tag scan", () => {
  const source = [
    "---",
    "title: <ui-front-matter>",
    "---",
    "",
    '<ui-tabs default-value="a">',
    '  <ui-tabs-list aria-label="Settings"></ui-tabs-list>',
    "</ui-tabs>",
    "",
    "Inline `<ui-inline>` and ``<ui-double> `x` `` code.",
    "",
    "```html",
    "<ui-fenced></ui-fenced>",
    "```",
    "",
    "~~~~",
    "<ui-tilde>",
    "~~~~",
    "",
    "<!-- <ui-html-comment> -->",
    "{/* <ui-mdx-comment> */}",
    "<ui-dialog/>",
    "a ui-plain-word, and <ui-",
    "<UiPascal />",
    "",
  ].join("\n");

  it("keeps markup and blanks front matter, code, and comments, line for line", () => {
    const markup = mdxMarkup(source);

    expect(markup.length).toBe(source.length);
    expect(markup.split("\n").length).toBe(source.split("\n").length);
    expect([...scanMdxUiSdkTags(source)]).toEqual([
      "ui-tabs",
      "ui-tabs-list",
      "ui-dialog",
    ]);
  });

  it("blanks an unclosed fence through the end of the file", () => {
    expect(
      scanMdxUiSdkTags("<ui-tabs></ui-tabs>\n\n```\n<ui-dialog>\n")
    ).toEqual(new Set(["ui-tabs"]));
  });

  it("closes a fence at any indent up to three spaces, with its own character only", () => {
    expect(
      scanMdxUiSdkTags(
        [
          " ```html",
          "<ui-in-code>",
          "```",
          "<ui-tabs></ui-tabs>",
          "  ~~~",
          "<ui-in-tildes>",
          "   ~~~~",
          "<ui-dialog/>",
          "```",
          // Neither closes a backtick fence: a tilde run, or a mixed one.
          "~~~",
          "```~",
          "<ui-still-code>",
        ].join("\n")
      )
    ).toEqual(new Set(["ui-tabs", "ui-dialog"]));
  });

  it("reads code and comments left to right, so whichever starts first wins", () => {
    expect(
      scanMdxUiSdkTags(
        [
          // A fence inside a comment is comment, and doesn't run to the end.
          "{/*",
          "```",
          "*/}",
          "<ui-tabs></ui-tabs>",
          // A comment inside a code block is code.
          "```",
          "{/* <ui-in-code> */}",
          "```",
          // A line-leading code span isn't a fence.
          "```inline <ui-in-span>```",
          "<ui-dialog/>",
          // A code span ends at its paragraph, and at a fence.
          "a stray ` here",
          "",
          '<ui-tabs-list aria-label="x"></ui-tabs-list>',
          "and ` again",
          "```",
          "` <ui-in-fence>",
          "```",
        ].join("\n")
      )
    ).toEqual(new Set(["ui-tabs", "ui-dialog", "ui-tabs-list"]));
  });

  it("keeps a code span's text for names, but no markup written in it", () => {
    const titled = "<ui-dialog-title>`Save` `<ui-x>{y}`</ui-dialog-title>\n";
    const naming = mdxNamingMarkup(titled);

    expect(naming).toBe(
      "<ui-dialog-title> Save   _ui-x__y_ </ui-dialog-title>\n"
    );
    expect(naming.length).toBe(titled.length);
    expect(mdxMarkup(titled)).toBe(
      `<ui-dialog-title>${" ".repeat(18)}</ui-dialog-title>\n`
    );
  });

  it("blanks a character as many spaces as its UTF-16 length", () => {
    const comment = "{/* \u{1F600} */}";
    const htmlComment = "<!-- \u{1F600} -->";

    expect(mdxMarkup(`${comment}\n<ui-tabs>`)).toBe(
      `${" ".repeat(comment.length)}\n<ui-tabs>`
    );
    expect(astroMarkup(htmlComment)).toBe(" ".repeat(htmlComment.length));
  });

  it("reads only an .astro template", () => {
    const astro = [
      "---",
      'const tag = "<ui-in-script>";',
      "---",
      "<ui-tabs></ui-tabs>",
      "<script>document.body.innerHTML = '<ui-in-client-script>';</script>",
      "<style>ui-styled { color: red; }</style>",
      "<!-- <ui-commented> -->",
      "<ui-dialog></ui-dialog>",
    ].join("\n");

    expect(astroMarkup(astro).length).toBe(astro.length);
    expect([...scanAstroUiSdkTags(astro)]).toEqual(["ui-tabs", "ui-dialog"]);
  });

  it("records where each tag starts", () => {
    expect(uiSdkTagUses("a <ui-tabs>\n<ui-tabs-list>")).toEqual([
      { index: 2, tag: "ui-tabs" },
      { index: 12, tag: "ui-tabs-list" },
    ]);
    expect(lineAndColumn("ab\ncd <x", 6)).toEqual({ column: 4, line: 2 });
    expect(lineAndColumn("<x", 0)).toEqual({ column: 1, line: 1 });
  });

  it("names each entry the tags need once, sorted, skipping unknown tags", () => {
    const entries = new Map([
      ["ui-dialog", "dialog"],
      ["ui-tabs", "tabs"],
      ["ui-tabs-list", "tabs"],
    ]);

    expect(
      uiSdkEntriesFor(
        ["ui-tabs", "ui-typo", "ui-dialog", "ui-tabs-list"],
        entries
      )
    ).toEqual(["dialog", "tabs"]);
  });
});

describe("readUiSdkPageSources", () => {
  it("reads each MDX source file once, from the record or from disk", async () => {
    const root = await projectRoot();
    const file = join(root, "docs", "a.mdx");
    await writeFiles(root, { "docs/a.mdx": "<ui-tabs></ui-tabs>\n" });

    const sources = await readUiSdkPageSources([
      page({ route: "/a", sourcePath: file }),
      page({ fallback: true, route: "/de/a", sourcePath: file }),
      page({ format: "md", route: "/md", sourcePath: join(root, "b.md") }),
      page({
        body: { format: "mdx", text: "<ui-dialog />" },
        id: "notion:x",
        route: "/x",
      }),
      page({ id: "orphan", route: "/orphan" }),
    ]);

    expect(sources).toEqual([
      { file, route: "/a", source: "<ui-tabs></ui-tabs>\n" },
      { file: "notion:x", route: "/x", source: "<ui-dialog />" },
      { file: "orphan", route: "/orphan", source: "" },
    ]);
  });
});

describe("readUiSdkPageSources with includes", () => {
  it("splices a filesystem page's partials in, and says where each line was written", async () => {
    const root = await projectRoot();
    const file = join(root, "docs", "a.mdx");
    const partial = join(root, "docs", "_snippets", "b.mdx");

    await writeFiles(root, {
      "docs/_snippets/b.mdx": "<ui-tbas></ui-tbas>\n",
      "docs/a.mdx": "# A\n\n<include>./_snippets/b.mdx</include>\n",
    });

    const fs = { contentRoot: join(root, "docs"), name: "fs", staged: false };

    const own = page({
      route: "/a",
      source: { name: "fs", ref: "a.mdx" },
      sourcePath: file,
    });

    const [read = { file: "", route: "", source: "" }] =
      await readUiSdkPageSources([own], [fs]);

    expect(read.source).toContain("<ui-tbas></ui-tbas>");
    expect(uiSdkSourceLine(read, 1)).toEqual({
      file,
      line: 1,
    });
    expect(uiSdkSourceLine(read, 3)).toEqual({
      file: partial,
      line: 1,
    });
    expect(unknownUiSdkTagDiagnostics([read], new Map())).toMatchObject([
      { column: 1, file: partial, line: 1 },
    ]);
    expect(
      await uiSdkTagWarnings(resolved({ entries: new Map() }), [own], [fs])
    ).toMatchObject([{ file: partial, line: 1 }]);

    // A staged source's pages aren't spliced, nor are pages with no source.
    const unspliced = await Promise.all(
      [[{ ...fs, staged: true }], []].map((sources) =>
        readUiSdkPageSources([own], sources)
      )
    );

    expect(unspliced).toEqual(
      Array.from({ length: 2 }, () => [
        {
          file,
          route: "/a",
          source: "# A\n\n<include>./_snippets/b.mdx</include>\n",
        },
      ])
    );
  });
});

describe("unknownUiSdkTagDiagnostics", () => {
  it("points at each tag the install doesn't define", () => {
    const diagnostics = unknownUiSdkTagDiagnostics(
      [
        {
          file: "/docs/a.mdx",
          route: "/a",
          source:
            "# A\n\n<ui-tabs>\n  <ui-tbas-list></ui-tbas-list>\n</ui-tabs>\n\n`<ui-in-code>`\n",
        },
      ],
      new Map([["ui-tabs", "tabs"]])
    );

    expect(diagnostics).toEqual([
      {
        code: "BLUME_UI_SDK_UNKNOWN_TAG",
        column: 3,
        file: "/docs/a.mdx",
        line: 4,
        message:
          "<ui-tbas-list> in /a isn't a tag the installed @ui-sdk/web defines, so it never upgrades.",
        severity: "warning",
        suggestion:
          "Check the spelling against @ui-sdk/web's components (its custom-elements.json lists every tag).",
      },
    ]);
  });

  it("keeps its line after a comment with a character outside the BMP", () => {
    expect(
      unknownUiSdkTagDiagnostics(
        [
          {
            file: "/docs/a.mdx",
            route: "/a",
            source: "{/* \u{1F600} */}\n<ui-buttn />\n",
          },
        ],
        new Map()
      ).map(({ column, line }) => ({ column, line }))
    ).toEqual([{ column: 1, line: 2 }]);
  });
});

describe("generated files", () => {
  it("puts the default look in Tailwind's components layer, with Blume's page elements kept", () => {
    const web = uiSdkStylesheetTemplate("web");

    expect(web).toContain('@import "@ui-sdk/core/web.css" layer(components);');
    expect(web).toContain(":where(a):not(:where([data-slot] *))");
    expect(uiSdkStylesheetTemplate("layer")).toContain(
      '@import "@ui-sdk/core/layer.css";'
    );
    expect(uiSdkStylesheetTemplate(false)).toBeNull();
  });

  it("writes a loader per entry that imports it in a client script", () => {
    expect(uiSdkEntryComponentTemplate("tabs")).toBe(`---
// Generated by Blume. Do not edit.
---
<script>
  import "@ui-sdk/web/tabs";
</script>
`);
  });

  it("gives the stylesheet a loader of its own", () => {
    expect(UI_SDK_STYLES_COMPONENT_TEMPLATE).toBe(`---
// Generated by Blume. Do not edit.
import "./styles.css";
---
`);
  });

  it("holds one loader per entry, and the stylesheet with its loader", () => {
    expect([...uiSdkGeneratedFiles(resolved()).keys()]).toEqual([
      "dialog.astro",
      "tabs.astro",
      "styles.css",
      "styles.astro",
    ]);
    expect([
      ...uiSdkGeneratedFiles(resolved({ styles: false })).keys(),
    ]).toEqual(["dialog.astro", "tabs.astro"]);
  });

  it("holds only the stylesheet for @ui-sdk/react alone", () => {
    expect([
      ...uiSdkGeneratedFiles(
        resolved({
          entries: new Map(),
          install: install({ uiReact: pkg(FAKE_UI_SDK_VERSION), web: null }),
        })
      ).keys(),
    ]).toEqual(["styles.css", "styles.astro"]);
  });

  it("holds nothing when UI SDK is off or no component package is installed", () => {
    expect(uiSdkGeneratedFiles(null).size).toBe(0);
    expect(
      uiSdkGeneratedFiles(resolved({ install: install({ web: null }) })).size
    ).toBe(0);
  });

  it("splits the stylesheet into its import and its rules", () => {
    expect(uiSdkStylesheetParts("web").imports).toBe(
      '@import "@ui-sdk/core/web.css" layer(components);\n'
    );
    expect(uiSdkStylesheetParts("web").rules).toContain("@layer components");
    expect(uiSdkStylesheetParts("layer")).toEqual({
      imports: '@import "@ui-sdk/core/layer.css";\n',
      rules: "",
    });
    expect(uiSdkStylesheetParts(false)).toEqual({ imports: "", rules: "" });
  });

  it("orders the layer before Tailwind and bridges the tokens when theme is on", () => {
    expect(uiSdkEntryCss(null)).toEqual({
      bridge: "",
      frameImports: "",
      frameRules: "",
      prelude: "",
    });
    expect(uiSdkEntryCss(resolved({ styles: "layer" }))).toEqual({
      bridge: UI_SDK_THEME_BRIDGE,
      frameImports: '@import "@ui-sdk/core/layer.css";\n',
      frameRules: "",
      prelude: UI_SDK_LAYER_ORDER,
    });
    expect(uiSdkEntryCss(resolved({ theme: false })).bridge).toBe("");
    expect(UI_SDK_LAYER_ORDER).toContain("@layer ui-sdk;");
    expect(UI_SDK_THEME_BRIDGE).toContain("--ui-primary: var(--blume-accent);");
  });

  it("gives the example frame the stylesheet only with core and a component package", () => {
    const web = uiSdkEntryCss(resolved());

    expect(web.frameImports).toContain("web.css");
    expect(web.frameRules).toContain(":where(a)");
    expect(
      uiSdkEntryCss(
        resolved({
          install: install({ uiReact: pkg(FAKE_UI_SDK_VERSION), web: null }),
        })
      ).frameImports
    ).toContain("web.css");
    expect(
      uiSdkEntryCss(resolved({ install: install({ core: null }) })).frameImports
    ).toBe("");
    expect(
      uiSdkEntryCss(resolved({ install: install({ web: null }) })).frameImports
    ).toBe("");
  });
});

describe("the loaders", () => {
  it("appends an MDX page's loaders after its content", () => {
    expect(withMdxLoaders("# A\n", ["dialog", "tabs"], "/gen/ui-sdk")).toBe(
      '# A\n\n\nimport BlumeUiSdkEntry0 from "/gen/ui-sdk/dialog.astro";import BlumeUiSdkEntry1 from "/gen/ui-sdk/tabs.astro";\n\n<BlumeUiSdkEntry0 /><BlumeUiSdkEntry1 />\n'
    );
  });

  it("closes a code block the page leaves open before appending", () => {
    const loaders =
      '\n\nimport BlumeUiSdkEntry0 from "/gen/tabs.astro";\n\n<BlumeUiSdkEntry0 />\n';

    expect(
      withMdxLoaders(
        "<ui-tabs></ui-tabs>\n\n````js\nconst a = 1;\n",
        ["tabs"],
        "/gen"
      )
    ).toBe(
      `<ui-tabs></ui-tabs>\n\n\`\`\`\`js\nconst a = 1;\n\`\`\`\`${loaders}`
    );
    // At the opening fence's indent, so a list item's block closes in the item.
    expect(
      withMdxLoaders("- <ui-tabs />\n\n  ~~~\n  x", ["tabs"], "/gen")
    ).toBe(`- <ui-tabs />\n\n  ~~~\n  x\n  ~~~${loaders}`);
    // A fence in a comment, or a line-leading code span, opens no block.
    expect(
      withMdxLoaders("<ui-tabs />\n\n{/*\n```\n*/}\n", ["tabs"], "/gen")
    ).toBe(`<ui-tabs />\n\n{/*\n\`\`\`\n*/}\n${loaders}`);
    expect(
      withMdxLoaders("<ui-tabs />\n\n```inline```\n", ["tabs"], "/gen")
    ).toBe(`<ui-tabs />\n\n\`\`\`inline\`\`\`\n${loaders}`);
    // A closed block, or a fence in front matter, needs nothing.
    expect(
      withMdxLoaders('---\ntitle: "```"\n---\n<ui-tabs />\n', ["tabs"], "/gen")
    ).toBe(`---\ntitle: "\`\`\`"\n---\n<ui-tabs />\n${loaders}`);
  });

  it("adds an .astro file's imports to its front matter's first line", () => {
    const out = withAstroLoaders(
      "---\nconst a = 1;\n---\n<html><body><ui-tabs></ui-tabs></body></html>\n",
      ["tabs"],
      "/gen"
    );

    expect(out).toBe(
      '---\nimport BlumeUiSdkEntry0 from "/gen/tabs.astro";const a = 1;\n---\n<html><body><ui-tabs></ui-tabs><BlumeUiSdkEntry0 /></body></html>\n'
    );
  });

  it("renders before the template's </body>, not one in front matter, scripts, or comments", () => {
    const out = withAstroLoaders(
      [
        "---",
        "const snippet = '</body>';",
        "---",
        "<html><body><pre>{snippet}</pre>",
        "<!-- </body> -->",
        "<script>const end = '</body>';</script>",
        "<ui-tabs></ui-tabs></body></html>",
        "",
      ].join("\n"),
      ["tabs"],
      "/gen"
    );

    expect(out).toContain("const snippet = '</body>';");
    expect(out).toContain("<!-- </body> -->");
    expect(out).toContain("const end = '</body>';</script>");
    expect(out).toContain(
      "<ui-tabs></ui-tabs><BlumeUiSdkEntry0 /></body></html>"
    );
  });

  it("opens a front matter for an .astro file with none, and renders after a component's template", () => {
    expect(withAstroLoaders("<ui-tabs></ui-tabs>\n", ["tabs"], "/gen")).toBe(
      '---\nimport BlumeUiSdkEntry0 from "/gen/tabs.astro";\n---\n<ui-tabs></ui-tabs>\n\n<BlumeUiSdkEntry0 />\n'
    );
  });
});

describe("uiSdkVitePlugin", () => {
  it("runs before the compilers", async () => {
    const { plugin: vite } = await installedPlugin();

    expect(vite.enforce).toBe("pre");
    expect(vite.name).toBe("blume:ui-sdk");
  });

  it("gives an MDX page the stylesheet and the loaders for its tags", async () => {
    const { plugin: vite, root } = await installedPlugin();

    const out = await transform(
      vite,
      "<ui-tabs><ui-dialog /></ui-tabs>\n",
      join(root, "docs/a.mdx?astroContentCollectionEntry=true")
    );

    expect(out?.code).toContain(
      `import BlumeUiSdkEntry0 from "${join(root, ".blume/src/generated/ui-sdk/styles.astro")}";`
    );
    expect(out?.code).toContain(
      `import BlumeUiSdkEntry1 from "${join(root, ".blume/src/generated/ui-sdk/dialog.astro")}";`
    );
    expect(out?.code).toContain("<BlumeUiSdkEntry2 />");
    expect(out?.map).toBeNull();
  });

  it("leaves an MDX page with no known tag and no React component alone", async () => {
    const { plugin: vite, root } = await installedPlugin();

    expect(
      await transform(vite, "# Plain\n", join(root, "docs/a.mdx"))
    ).toBeNull();
    expect(
      await transform(vite, "<ui-typo></ui-typo>\n", join(root, "docs/a.mdx"))
    ).toBeNull();
  });

  it("gives a project .astro file its loaders", async () => {
    const { plugin: vite, root } = await installedPlugin();

    const out = await transform(
      vite,
      "<ui-tabs></ui-tabs>\n",
      join(root, "pages/index.astro")
    );

    expect(out?.code).toContain("styles.astro");
    expect(out?.code).toContain("<BlumeUiSdkEntry1 />");
  });

  it("leaves Astro's script and style subrequests alone", async () => {
    const { plugin: vite, root } = await installedPlugin();

    const outs = await Promise.all(
      [
        "astro&type=script&index=0&lang.ts",
        "astro&type=style&index=0&lang.css",
      ].map((query) =>
        transform(
          vite,
          "console.log('<ui-tabs>');\n",
          join(root, `pages/x.astro?${query}`)
        )
      )
    );

    expect(outs).toEqual([null, null]);
  });

  it("leaves other files alone: Blume's generated ones, packages, other roots, other kinds", async () => {
    const { plugin: vite, root } = await installedPlugin();
    const tags = "<ui-tabs></ui-tabs>\n";

    expect(
      await transform(vite, tags, join(root, ".blume/src/pages/x.astro"))
    ).toBeNull();
    expect(
      await transform(vite, tags, join(root, "node_modules/pkg/x.astro"))
    ).toBeNull();
    expect(await transform(vite, tags, "/elsewhere/x.astro")).toBeNull();
    expect(await transform(vite, tags, join(root, "docs/a.md"))).toBeNull();
    expect(
      await transformedCode(vite, tags, join(root, "pages/x.astro"))
    ).toContain("tabs.astro");
    expect(
      await transform(vite, "<p></p>", join(root, "pages/x.astro"))
    ).toBeNull();
    expect(await transform(vite, tags, "")).toBeNull();
  });

  it("loads the entries an MDX page's includes need, under the content root", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);
    await writeFiles(root, { "docs/_b.mdx": "<ui-dialog />\n" });
    const includer = "<include>./_b.mdx</include>\n";

    const options = {
      componentsDir: join(root, "gen"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root,
      runtimeDir: join(root, ".blume"),
      styles: false,
    };

    const vite = uiSdkVitePlugin({
      ...options,
      contentRoot: join(root, "docs"),
    });

    const out = await transform(vite, includer, join(root, "docs/a.mdx"));

    expect(out?.code).toStartWith(includer);
    expect(out?.code).toContain("dialog.astro");
    // Without a content root, includes aren't read.
    expect(
      await transform(
        uiSdkVitePlugin(options),
        includer,
        join(root, "docs/a.mdx")
      )
    ).toBeNull();
  });

  it("gives an example its entries but not the stylesheet its frame has", async () => {
    const { plugin: vite, root } = await installedPlugin();

    const out = await transform(
      vite,
      '---\nimport { Dialog } from "@ui-sdk/react/dialog";\n---\n<ui-tabs></ui-tabs>\n',
      join(root, "examples/tabs.astro")
    );

    expect(out?.code).toContain("tabs.astro");
    expect(out?.code).not.toContain("styles.astro");
    expect(
      await transform(
        vite,
        '---\nimport { Dialog } from "@ui-sdk/react/dialog";\n---\n<Dialog />\n',
        join(root, "examples/dialog.astro")
      )
    ).toBeNull();
  });

  it("gives an example in an external examples directory its entries", async () => {
    const root = await projectRoot();
    const site = join(root, "site");
    await writeFakeUiSdk(site);
    await writeFiles(root, {
      "examples/tabs.astro": "<ui-tabs></ui-tabs>\n",
      "examples/node_modules/pkg/tabs.astro": "<ui-tabs></ui-tabs>\n",
    });

    const vite = uiSdkVitePlugin({
      componentsDir: join(site, "gen"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root: site,
      runtimeDir: join(site, ".blume"),
      styles: true,
    });

    const out = await transform(
      vite,
      "<ui-tabs></ui-tabs>\n",
      join(root, "examples/tabs.astro")
    );

    expect(out?.code).toContain("tabs.astro");
    expect(out?.code).not.toContain("styles.astro");
    expect(
      await transform(
        vite,
        "<ui-tabs></ui-tabs>\n",
        join(root, "examples/node_modules/pkg/tabs.astro")
      )
    ).toBeNull();
    expect(
      await transform(
        vite,
        "<ui-tabs></ui-tabs>\n",
        join(root, "elsewhere/tabs.astro")
      )
    ).toBeNull();
  });

  it("counts only the files its examples glob matches as examples, when the examples directory is the root", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);
    await writeFiles(root, {
      "examples/tabs.astro": "<ui-tabs></ui-tabs>\n",
      "islands/Picker.tsx":
        'import { Dialog } from "@ui-sdk/react/dialog";\nexport default Dialog;\n',
    });

    const options = {
      componentsDir: join(root, "gen"),
      examplesDir: root,
      root,
      runtimeDir: join(root, ".blume"),
      styles: true,
    };

    const pageFile = join(root, "docs/a.mdx");

    const pages = uiSdkVitePlugin({
      ...options,
      examplesGlob: "**/examples/*.tsx",
    });

    expect(await transformedCode(pages, "<Picker />\n", pageFile)).toContain(
      "styles.astro"
    );
    expect(
      await transformedCode(pages, "<ui-tabs></ui-tabs>\n", pageFile)
    ).toContain("styles.astro");
    expect(
      await transformedCode(
        pages,
        "<ui-tabs></ui-tabs>\n",
        join(root, "examples/tabs.astro")
      )
    ).toContain("styles.astro");

    const frames = uiSdkVitePlugin({
      ...options,
      examplesGlob: "**/examples/*.astro",
    });

    const example = await transform(
      frames,
      "<ui-tabs></ui-tabs>\n",
      join(root, "examples/tabs.astro")
    );

    expect(example?.code).toContain("tabs.astro");
    expect(example?.code).not.toContain("styles.astro");
  });

  it("gives a page that renders a React component the stylesheet, and watches what it read", async () => {
    const { plugin: vite, root } = await installedPlugin();
    await writeFiles(root, {
      "components/picker.tsx": 'export { Picker } from "./picker-parts";\n',
      "components/picker-parts.tsx":
        'import { Select } from "@ui-sdk/react/select";\nexport const Picker = Select;\n',
      "islands/ConfirmDialog.tsx":
        'import { Dialog } from "@ui-sdk/react/dialog";\nexport default Dialog;\n',
      "islands/Counter.tsx": "export default () => null;\n",
    });
    const watched: string[] = [];
    const context = { addWatchFile: (id: string) => watched.push(id) };

    const island = await transform(
      vite,
      "# A\n\n<ConfirmDialog />\n",
      join(root, "docs/a.mdx"),
      context
    );

    expect(island?.code).toContain("styles.astro");
    expect(island?.code).not.toContain("tabs.astro");
    expect(watched).toEqual([join(root, "islands/ConfirmDialog.tsx")]);

    const imported = await transform(
      vite,
      'import { Picker } from "../components/picker";\n\n<Picker />\n',
      join(root, "docs/b.mdx")
    );

    expect(imported?.code).toContain("styles.astro");
    expect(
      await transformedCode(
        vite,
        'import { Dialog } from "@ui-sdk/react/dialog";\n\n<Dialog />\n',
        join(root, "docs/c.mdx")
      )
    ).toContain("styles.astro");
    expect(
      await transformedCode(
        vite,
        '---\nimport { Picker } from "../components/picker";\n---\n<Picker />\n',
        join(root, "pages/picker.astro")
      )
    ).toContain("styles.astro");
    // An island that doesn't use UI SDK, and an import shown in code, load nothing.
    expect(
      await transform(
        vite,
        '<Counter />\n\n```tsx\nimport { Dialog } from "@ui-sdk/react/dialog";\n```\n',
        join(root, "docs/d.mdx")
      )
    ).toBeNull();
  });

  it("lets a components.ts entry replace an island of the same name", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);
    await writeFiles(root, {
      "islands/Picker.tsx": "export default () => null;\n",
      "widgets/picker.tsx":
        'import { Select } from "@ui-sdk/react/select";\nexport default Select;\n',
    });

    const vite = uiSdkVitePlugin({
      components: { Picker: join(root, "widgets/picker.tsx") },
      componentsDir: join(root, "gen"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root,
      runtimeDir: join(root, ".blume"),
      styles: true,
    });

    expect(
      await transformedCode(vite, "<Picker />\n", join(root, "docs/a.mdx"))
    ).toContain("styles.astro");
  });

  it("reads islands and modules afresh after a change", async () => {
    const { plugin: vite, root } = await installedPlugin();
    const mdx = join(root, "docs/a.mdx");
    await writeFiles(root, {
      "islands/Later.tsx": "export default () => null;\n",
    });

    expect(await transform(vite, "<Later />\n", mdx)).toBeNull();

    await writeFiles(root, {
      "islands/Later.tsx":
        'import { Dialog } from "@ui-sdk/react/dialog";\nexport default Dialog;\n',
    });

    expect(await transform(vite, "<Later />\n", mdx)).toBeNull();
    vite.watchChange();
    expect(await transformedCode(vite, "<Later />\n", mdx)).toContain(
      "styles.astro"
    );
  });

  it("gives no stylesheet with styles: false", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root);

    const vite = uiSdkVitePlugin({
      componentsDir: join(root, "gen"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root,
      runtimeDir: join(root, ".blume"),
      styles: false,
    });

    const out = await transform(
      vite,
      "<ui-tabs></ui-tabs>\n",
      join(root, "a.mdx")
    );

    expect(out?.code).toContain("tabs.astro");
    expect(out?.code).not.toContain("styles.astro");
    expect(
      await transform(
        vite,
        'import { Dialog } from "@ui-sdk/react/dialog";\n',
        join(root, "b.mdx")
      )
    ).toBeNull();
  });

  it("loads no tags when @ui-sdk/web isn't installed", async () => {
    const root = await projectRoot();

    const vite = uiSdkVitePlugin({
      componentsDir: join(root, "gen"),
      examplesDir: join(root, "examples"),
      examplesGlob: EXAMPLES_GLOB,
      root: `${root}/`,
      runtimeDir: join(root, ".blume"),
      styles: true,
    });

    expect(
      await transform(vite, "<ui-tabs></ui-tabs>\n", join(root, "docs/a.mdx"))
    ).toBeNull();
  });
});

describe("planUiSdk", () => {
  const paths = {
    components: {},
    componentsDir: "/gen/ui-sdk",
    examplesDir: "/root/examples",
    examplesGlob: EXAMPLES_GLOB,
    runtimeDir: "/gen",
  };

  it("plans the config, CSS, dependencies, and files with @ui-sdk/web installed", () => {
    const plan = planUiSdk(resolved(), paths);

    expect(plan.config).toEqual({
      ...paths,
      agent: false,
      entries: ["@ui-sdk/web/dialog", "@ui-sdk/web/tabs"],
      styles: true,
    });
    expect(plan.css?.prelude).toBe(UI_SDK_LAYER_ORDER);
    expect(plan.dependencies).toEqual(["@ui-sdk/web", "@ui-sdk/core"]);
    expect([...plan.files.keys()]).toContain("tabs.astro");
    expect(planUiSdk(resolved({ styles: false }), paths).config?.styles).toBe(
      false
    );
  });

  it("pre-bundles @ui-sdk/react's entries and declares core with React alone", async () => {
    const root = await projectRoot();
    await writeFakeUiSdk(root, { react: true, web: false });
    const uiSdk = resolveUiSdk(uiSdkConfig(), root);
    const plan = planUiSdk(uiSdk, paths);

    expect(plan.config?.entries).toEqual([
      "@ui-sdk/react/dialog",
      "@ui-sdk/react/select",
    ]);
    expect(plan.dependencies).toEqual(["@ui-sdk/core"]);
    expect([...plan.files.keys()]).toEqual(["styles.css", "styles.astro"]);

    // The agent bridge imports `@ui-sdk/web/agent`, so React alone has none.
    const withAgent = planUiSdk(uiSdk, paths, {
      confirm: "dialog",
      nonce: "n",
    });

    expect(withAgent.agent).toBeNull();
    expect(withAgent.config?.agent).toBe(false);
    expect([...withAgent.files.keys()]).not.toContain("blume-agent.astro");
  });

  it("loads nothing without a component package, and plans nothing when UI SDK is off", () => {
    const missing = planUiSdk(
      resolved({ install: install({ web: null }) }),
      paths
    );

    expect(missing.config).toBeUndefined();
    expect(missing.css).toBeDefined();
    expect(missing.dependencies).toEqual([]);
    expect(planUiSdk(null, paths)).toEqual({
      agent: null,
      config: undefined,
      css: undefined,
      dependencies: [],
      files: new Map(),
    });
  });
});

describe("readUiSdkReactEntries", () => {
  it("lists the subpaths that name a script, sorted", async () => {
    const root = await projectRoot();
    await writeFiles(root, {
      "react/package.json": JSON.stringify({
        exports: {
          "./tabs": { default: "./dist/tabs.js", types: "./dist/tabs.d.ts" },
          "./dialog": "./dist/dialog.js",
          "./package.json": "./package.json",
          "./parts/*": "./dist/parts/*.js",
          "./types": { types: "./dist/index.d.ts" },
          ".": "./dist/index.js",
        },
      }),
    });

    expect(readUiSdkReactEntries(join(root, "react"))).toEqual([
      "dialog",
      "tabs",
    ]);
    expect(readUiSdkReactEntries(join(root, "missing"))).toEqual([]);
  });
});

describe("uiSdkTagWarnings", () => {
  it("checks the pages' tags only when there's a manifest to check against", async () => {
    const pages = [
      page({ body: { format: "mdx", text: "<ui-typo></ui-typo>" }, id: "x" }),
    ];

    const warnings = await uiSdkTagWarnings(resolved(), pages);
    expect(warnings.map((warning) => warning.code)).toEqual([
      "BLUME_UI_SDK_UNKNOWN_TAG",
    ]);
    expect(
      await uiSdkTagWarnings(
        resolved({ install: install({ web: null }) }),
        pages
      )
    ).toEqual([]);
    expect(await uiSdkTagWarnings(null, pages)).toEqual([]);
  });
});

describe("uiSdkPluginConfig", () => {
  it("renders the plugin entry with the config's own path form", () => {
    expect(
      uiSdkPluginConfig(
        {
          agent: false,
          components: {
            Chart: "./widgets/chart.tsx",
            Dialog: "@ui-sdk/react/dialog",
            Picker: "/root/picker.tsx",
          },
          componentsDir: "/gen/ui-sdk",
          entries: [],
          examplesDir: "/root/examples",
          examplesGlob: EXAMPLES_GLOB,
          runtimeDir: "/gen",
          styles: true,
        },
        "/root",
        (path) => `P(${path})`
      )
    ).toEqual({
      entry:
        'uiSdkVitePlugin({ components: { "Chart": P(./widgets/chart.tsx), "Dialog": "@ui-sdk/react/dialog", "Picker": P(/root/picker.tsx) }, componentsDir: P(/gen/ui-sdk), examplesDir: P(/root/examples), examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}", root: P(/root), runtimeDir: P(/gen), styles: true }), ',
      imports: ["uiSdkVitePlugin"],
    });
    expect(
      uiSdkPluginConfig(
        {
          agent: false,
          components: {},
          componentsDir: "/gen/ui-sdk",
          entries: [],
          examplesDir: "/root/examples",
          examplesGlob: EXAMPLES_GLOB,
          runtimeDir: "/gen",
          styles: true,
        },
        "/root",
        String,
        "/root/docs"
      ).entry
    ).toBe(
      'uiSdkVitePlugin({ componentsDir: /gen/ui-sdk, contentRoot: "/root/docs", examplesDir: /root/examples, examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}", root: /root, runtimeDir: /gen, styles: true }), '
    );
    expect(uiSdkPluginConfig(undefined, "/root", String)).toEqual({
      entry: "",
      imports: [],
    });
  });
});
