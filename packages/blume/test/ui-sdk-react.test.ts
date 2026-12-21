import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import {
  componentTags,
  createUiSdkReactScan,
  importSpecifiers,
  isUiSdkReactSpecifier,
  moduleUsesUiSdkReact,
  pageUsesUiSdkReact,
  reactIslandFiles,
  readSource,
  resolveLocalImport,
} from "../src/astro/ui-sdk-react.ts";

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

/** A temp project holding `files`, by their path under the root. */
const project = async (files: Record<string, string>): Promise<string> => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "blume-uisdkreact-"))
  );

  dirs.push(root);

  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content, "utf-8");
    })
  );

  return root;
};

const DIALOG = 'import { Dialog } from "@ui-sdk/react/dialog";\n';

describe("importSpecifiers", () => {
  it("reads static, side-effect, dynamic, and re-export specifiers", () => {
    expect(
      importSpecifiers(
        [
          'import { A } from "./a";',
          "import './b.css';",
          'const c = await import("./c");',
          'export { D } from "@ui-sdk/react/dialog";',
          "import {\n  E,\n} from '../e';",
          "const s = 'from nowhere';",
        ].join("\n")
      )
    ).toEqual(["./a", "./b.css", "./c", "@ui-sdk/react/dialog", "../e"]);
  });
});

describe("importSpecifiers outside code", () => {
  it("ignores comments and string contents, and keeps every real import form", () => {
    expect(
      importSpecifiers(
        [
          '// import { Dialog } from "@ui-sdk/react/dialog";',
          '/* import "@ui-sdk/react/select"; */',
          "const text = \"import { X } from '@ui-sdk/react'\";",
          'export * from "@ui-sdk/react/tabs";',
          'const lazy = import("@ui-sdk/react/dialog");',
        ].join("\n")
      )
    ).toEqual(["@ui-sdk/react/tabs", "@ui-sdk/react/dialog"]);
  });

  it("parses a .ts file without JSX, so a generic arrow isn't a tag", () => {
    expect(
      importSpecifiers(
        'import { Dialog } from "@ui-sdk/react/dialog";\nconst same = <T,>(value: T) => value;\n',
        "util.ts"
      )
    ).toEqual(["@ui-sdk/react/dialog"]);
  });

  it("reads an .astro file's frontmatter and scripts, not its markup", () => {
    expect(
      importSpecifiers(
        '---\nimport { Dialog } from "@ui-sdk/react/dialog";\n---\n<p>import "@ui-sdk/react/select";</p>\n<script>\n  import "./client";\n</script>\n',
        "page.astro"
      )
    ).toEqual(["@ui-sdk/react/dialog", "./client"]);
  });
});

describe("isUiSdkReactSpecifier", () => {
  it("matches the package and its entries only", () => {
    expect(isUiSdkReactSpecifier("@ui-sdk/react")).toBe(true);
    expect(isUiSdkReactSpecifier("@ui-sdk/react/select")).toBe(true);
    expect(isUiSdkReactSpecifier("@ui-sdk/reactive")).toBe(false);
    expect(isUiSdkReactSpecifier("@ui-sdk/web/tabs")).toBe(false);
  });
});

describe("componentTags", () => {
  it("lists the PascalCase elements, not HTML or custom elements", () => {
    expect(
      componentTags(
        "<Dialog open>\n<p>x</p><Select/>\n<ui-tabs></ui-tabs><Dialog />"
      )
    ).toEqual(new Set(["Dialog", "Select"]));
  });
});

describe("resolveLocalImport", () => {
  it("finds the file as written, a .js name's TypeScript file, an extension, or an index", async () => {
    const root = await project({
      "a.tsx": "",
      "b.ts": "",
      "c/index.jsx": "",
      "d.astro": "",
      "e.mjs": "",
    });

    const from = join(root, "page.mdx");

    expect(resolveLocalImport(from, "./a")).toBe(join(root, "a.tsx"));
    expect(resolveLocalImport(from, "./b.js")).toBe(join(root, "b.ts"));
    expect(resolveLocalImport(from, "./c")).toBe(join(root, "c/index.jsx"));
    expect(resolveLocalImport(from, "./d.astro")).toBe(join(root, "d.astro"));
    expect(resolveLocalImport(from, "./e.mjs")).toBe(join(root, "e.mjs"));
  });

  it("is null for a package, an alias, a stylesheet, or a missing file", async () => {
    const root = await project({ "s.css": "" });
    const from = join(root, "page.mdx");

    expect(resolveLocalImport(from, "@ui-sdk/react/dialog")).toBeNull();
    expect(resolveLocalImport(from, "@/components/x")).toBeNull();
    expect(resolveLocalImport(from, "./s.css")).toBeNull();
    expect(resolveLocalImport(from, "./missing")).toBeNull();
  });
});

describe("readSource", () => {
  it("reads a file, or null when it can't", async () => {
    const root = await project({ "a.ts": "x" });

    expect(readSource(join(root, "a.ts"))).toBe("x");
    expect(readSource(join(root, "missing.ts"))).toBeNull();
  });
});

describe("moduleUsesUiSdkReact", () => {
  it("follows local imports to @ui-sdk/react, through a cycle, and records what it read", async () => {
    const root = await project({
      "a.tsx": 'import { B } from "./b";\nimport "./style.css";\n',
      "b.tsx": 'import { A } from "./a";\nimport { C } from "./c";\n',
      "c.tsx": DIALOG,
      "plain.tsx": 'import { A } from "./plain-dep";\n',
      "plain-dep.tsx": 'import { useState } from "react";\n',
    });

    const scan = createUiSdkReactScan();
    const seen = new Set<string>();

    expect(moduleUsesUiSdkReact(scan, join(root, "a.tsx"), seen)).toBe(true);
    expect(seen).toEqual(
      new Set(["a.tsx", "b.tsx", "c.tsx"].map((file) => join(root, file)))
    );
    // B reaches it through the cycle back to A, from the cache.
    expect(moduleUsesUiSdkReact(scan, join(root, "b.tsx"))).toBe(true);
    expect(moduleUsesUiSdkReact(scan, join(root, "plain.tsx"))).toBe(false);
  });

  it("reads each module once per scan", async () => {
    const root = await project({ "a.tsx": DIALOG });
    const reads: string[] = [];

    const scan = createUiSdkReactScan((file) => {
      reads.push(file);

      return readSource(file);
    });

    moduleUsesUiSdkReact(scan, join(root, "a.tsx"));
    moduleUsesUiSdkReact(scan, join(root, "a.tsx"));
    expect(reads).toEqual([join(root, "a.tsx")]);
  });

  it("treats an unreadable module as importing nothing", () => {
    expect(
      moduleUsesUiSdkReact(createUiSdkReactScan(), "/missing/module.tsx")
    ).toBe(false);
  });
});

describe("reactIslandFiles", () => {
  it("maps each React island's name to its file, the first one winning", async () => {
    const root = await project({
      "islands/Counter.vue": "",
      "islands/Dialog.tsx": "",
      "islands/nested/Picker.jsx": "",
      "islands/z/Dialog.tsx": "",
      "islands/notes.md": "",
    });

    expect(reactIslandFiles(root)).toEqual(
      new Map([
        ["Dialog", join(root, "islands/Dialog.tsx")],
        ["Picker", join(root, "islands/nested/Picker.jsx")],
      ])
    );
  });

  it("is empty without an islands directory", async () => {
    expect(reactIslandFiles(await project({})).size).toBe(0);
  });
});

describe("pageUsesUiSdkReact with components.ts entries", () => {
  it("follows an entry's file, and counts a @ui-sdk/react entry itself", async () => {
    const root = await project({ "widgets/picker.tsx": DIALOG });
    const scan = createUiSdkReactScan();
    const file = join(root, "docs/page.mdx");

    const components = new Map([
      ["Dialog", "@ui-sdk/react/dialog"],
      ["Chart", "some-chart-package"],
      ["Picker", join(root, "widgets/picker.tsx")],
    ]);

    const uses = (markup: string) =>
      pageUsesUiSdkReact(scan, { components, file, markup }).uses;

    expect(uses("<Dialog />")).toBe(true);
    expect(uses("<Picker />")).toBe(true);
    expect(uses("<Chart />")).toBe(false);
  });
});

describe("pageUsesUiSdkReact with a commented import", () => {
  it("doesn't count an island whose only UI SDK import is commented out", async () => {
    const root = await project({
      "islands/Plain.tsx":
        '// import { Dialog } from "@ui-sdk/react/dialog";\nexport default () => null;\n',
    });

    const file = join(root, "docs/page.mdx");

    expect(
      pageUsesUiSdkReact(createUiSdkReactScan(), {
        components: reactIslandFiles(root),
        file,
        markup: "<Plain />\n",
      }).uses
    ).toBe(false);
  });
});

describe("pageUsesUiSdkReact with components.ts file paths", () => {
  it("resolves a .js entry to its .tsx file, and a directory to its index", async () => {
    const root = await project({
      "widgets/picker.tsx": DIALOG,
      "widgets/panel/index.tsx": DIALOG,
      "widgets/plain/index.tsx": "export default () => null;\n",
    });

    const scan = createUiSdkReactScan();
    const file = join(root, "docs/page.mdx");

    const uses = (components: Map<string, string>) =>
      pageUsesUiSdkReact(scan, { components, file, markup: "<Picker />\n" });

    expect(
      uses(new Map([["Picker", join(root, "widgets/picker.js")]]))
    ).toEqual({
      files: new Set([join(root, "widgets/picker.tsx")]),
      uses: true,
    });
    expect(uses(new Map([["Picker", join(root, "widgets/panel")]])).uses).toBe(
      true
    );
    expect(uses(new Map([["Picker", join(root, "widgets/plain")]])).uses).toBe(
      false
    );
    expect(
      uses(new Map([["Picker", join(root, "widgets/missing.js")]])).uses
    ).toBe(false);
  });
});

describe("pageUsesUiSdkReact", () => {
  it("answers from the page's imports and the islands it renders", async () => {
    const root = await project({
      "components/picker.tsx": DIALOG,
      "islands/Confirm.tsx": DIALOG,
      "islands/Plain.tsx": "export default () => null;\n",
    });

    const islands = reactIslandFiles(root);
    const file = join(root, "docs/page.mdx");
    const scan = createUiSdkReactScan();

    expect(
      pageUsesUiSdkReact(scan, { components: islands, file, markup: DIALOG })
    ).toEqual({ files: new Set(), uses: true });
    expect(
      pageUsesUiSdkReact(scan, {
        components: islands,
        file,
        markup: 'import { Picker } from "../components/picker";\n',
      })
    ).toEqual({
      files: new Set([join(root, "components/picker.tsx")]),
      uses: true,
    });
    expect(
      pageUsesUiSdkReact(scan, {
        components: islands,
        file,
        markup: "<Confirm />\n",
      }).uses
    ).toBe(true);
    expect(
      pageUsesUiSdkReact(scan, {
        components: islands,
        file,
        markup: '<Plain />\n<Unknown />\nimport x from "./missing";\n',
      })
    ).toEqual({
      files: new Set([join(root, "islands/Plain.tsx")]),
      uses: false,
    });
  });
});
