import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import { generateRuntime } from "../src/astro/generate.ts";
import { BlumeError } from "../src/core/diagnostics.ts";
import { scanProject } from "../src/core/project-graph.ts";
import { writeFakeUiSdk } from "./ui-sdk-fixture.ts";

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const PAGE = `---
title: Tabs
---

<ui-tabs default-value="a">
  <ui-tabs-list aria-label="Settings"></ui-tabs-list>
  <ui-tbas-panel value="a">Typo.</ui-tbas-panel>
</ui-tabs>
`;

/**
 * A temp project with an empty `node_modules` (so nothing resolves from
 * Bun's global cache), optionally with the fake UI SDK installed.
 */
const project = async (
  files: Record<string, string>,
  uiSdk?: Parameters<typeof writeFakeUiSdk>[1] | false
): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blume-uisdkgen-")));

  dirs.push(root);
  await mkdir(join(root, "node_modules"), { recursive: true });
  await Promise.all(
    Object.entries({ "docs/index.md": "# Home\n", ...files }).map(
      async ([path, content]) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), content, "utf-8");
      }
    )
  );

  if (uiSdk !== false) {
    await writeFakeUiSdk(root, uiSdk);
  }

  return root;
};

const generated = (root: string, path: string): Promise<string> =>
  readFile(join(root, ".blume", path), "utf-8");

describe("generateRuntime with UI SDK installed", () => {
  it("writes a loader per entry, the per-page stylesheet, the plugin, and the layer order", async () => {
    const root = await project({ "docs/tabs.mdx": PAGE });
    const result = await generateRuntime(await scanProject(root));

    const uiSdkDir = join(root, ".blume/src/generated/ui-sdk");
    const written = await readdir(uiSdkDir);
    // The agent bridge's loader is there too: it's on by default.
    expect(written.toSorted()).toEqual([
      "blume-agent.astro",
      "dialog.astro",
      "styles.astro",
      "styles.css",
      "tabs.astro",
    ]);
    expect(await generated(root, "src/generated/ui-sdk/tabs.astro")).toContain(
      'import "@ui-sdk/web/tabs";'
    );

    const config = await generated(root, "astro.config.mjs");
    expect(config).toContain("uiSdkVitePlugin");
    expect(config).toContain(
      `uiSdkVitePlugin({ agent: true, componentsDir: ${JSON.stringify(uiSdkDir)}, contentRoot: ${JSON.stringify(join(root, "docs"))}, examplesDir: ${JSON.stringify(join(root, "examples"))}, examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}", root: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(join(root, ".blume"))}, styles: true })`
    );
    expect(config).toContain('"@ui-sdk/web/dialog","@ui-sdk/web/tabs"');

    const sheets = await Promise.all(
      ["app.css", "examples.css"].map((sheet) =>
        generated(root, `src/generated/${sheet}`)
      )
    );

    for (const css of sheets) {
      expect(css.indexOf("@layer ui-sdk;")).toBeLessThan(
        css.indexOf('@import "tailwindcss";')
      );
      expect(css).toContain("--ui-primary: var(--blume-accent);");
    }

    // A typo'd tag is flagged where it's written.
    expect(
      result.warnings.some(
        (warning) =>
          warning.includes("BLUME_UI_SDK_UNKNOWN_TAG") &&
          warning.includes("<ui-tbas-panel>")
      )
    ).toBe(true);
  });

  it("styles @ui-sdk/react alone: the stylesheet and its loader, the layer, the bridge, and the frames", async () => {
    const root = await project({}, { react: true, web: false });
    const result = await generateRuntime(await scanProject(root));

    const written = await readdir(join(root, ".blume/src/generated/ui-sdk"));
    expect(written.toSorted()).toEqual(["styles.astro", "styles.css"]);

    const config = await generated(root, "astro.config.mjs");
    expect(config).toContain("uiSdkVitePlugin");
    expect(config).toContain('"@ui-sdk/react/dialog","@ui-sdk/react/select"');

    const app = await generated(root, "src/generated/app.css");
    expect(app.indexOf("@layer ui-sdk;")).toBeLessThan(
      app.indexOf('@import "tailwindcss";')
    );
    expect(app).toContain("--ui-primary: var(--blume-accent);");
    expect(app).not.toContain("web.css");

    const frame = await generated(root, "src/generated/examples.css");
    expect(frame).toContain(
      '@import "tailwindcss";\n@import "@ui-sdk/core/web.css" layer(components);\n'
    );
    expect(frame).toContain(":where(a):not(:where([data-slot] *))");
    expect(result.warnings.some((warning) => warning.includes("BLUME_"))).toBe(
      false
    );
  });

  it("follows the styles and theme overrides", async () => {
    const root = await project({
      "blume.config.ts": `export default { uiSdk: { styles: false, theme: false } };\n`,
    });

    await generateRuntime(await scanProject(root));

    expect(
      existsSync(join(root, ".blume/src/generated/ui-sdk/styles.css"))
    ).toBe(false);
    expect(
      existsSync(join(root, ".blume/src/generated/ui-sdk/styles.astro"))
    ).toBe(false);
    expect(await generated(root, "src/generated/app.css")).not.toContain(
      "--ui-primary"
    );
    expect(await generated(root, "src/generated/examples.css")).not.toContain(
      "@ui-sdk/core"
    );
  });

  it("passes the examples glob beside its base, so a root-level glob doesn't make every page an example", async () => {
    const root = await project({
      "blume.config.ts": `export default { examples: { source: "**/examples/*.tsx" } };\n`,
      "examples/demo.tsx": "export default function Demo() { return null; }\n",
    });

    await generateRuntime(await scanProject(root));

    expect(await generated(root, "astro.config.mjs")).toContain(
      `examplesDir: ${JSON.stringify(root)}, examplesGlob: "**/examples/*.tsx"`
    );
  });

  it("prunes every UI SDK file once it's turned off", async () => {
    const root = await project({});
    await generateRuntime(await scanProject(root));
    expect(existsSync(join(root, ".blume/src/generated/ui-sdk"))).toBe(true);

    await writeFile(
      join(root, "blume.config.ts"),
      `export default { uiSdk: { enabled: false } };\n`,
      "utf-8"
    );
    await generateRuntime(await scanProject(root));

    expect(
      existsSync(join(root, ".blume/src/generated/ui-sdk/tabs.astro"))
    ).toBe(false);
    expect(await generated(root, "astro.config.mjs")).not.toContain(
      "uiSdkVitePlugin"
    );
  });
});

describe("generateRuntime without UI SDK", () => {
  it("emits no UI SDK line or file", async () => {
    const root = await project({ "docs/tabs.mdx": PAGE }, false);
    const result = await generateRuntime(await scanProject(root));

    expect(existsSync(join(root, ".blume/src/generated/ui-sdk"))).toBe(false);
    expect(await generated(root, "astro.config.mjs")).not.toContain("ui-sdk");
    expect(await generated(root, "astro.config.mjs")).not.toContain("uiSdk");
    expect(await generated(root, "src/generated/app.css")).not.toContain(
      "ui-sdk"
    );
    expect(await generated(root, "src/generated/examples.css")).not.toContain(
      "--ui-"
    );
    expect(
      result.warnings.some((warning) => warning.includes("BLUME_UI_SDK"))
    ).toBe(false);
  });

  it("fails a build that requires UI SDK without it, and warns in dev", async () => {
    const root = await project(
      { "blume.config.ts": "export default { uiSdk: { enabled: true } };\n" },
      false
    );

    const build = generateRuntime(await scanProject(root, { mode: "build" }));
    await expect(build).rejects.toBeInstanceOf(BlumeError);
    await expect(build).rejects.toThrow('UI SDK needs "@ui-sdk/web"');

    const dev = await generateRuntime(await scanProject(root));
    expect(
      dev.warnings.some(
        (warning) =>
          warning.includes('UI SDK needs "@ui-sdk/web"') &&
          warning.includes('UI SDK needs "@ui-sdk/core"')
      )
    ).toBe(true);
  });

  it("names @ui-sdk/core when only @ui-sdk/web is installed", async () => {
    const root = await project({}, { core: false });
    const result = await generateRuntime(await scanProject(root));

    expect(
      result.warnings.some(
        (warning) =>
          warning.includes('UI SDK needs "@ui-sdk/core"') &&
          !warning.includes('"@ui-sdk/web"')
      )
    ).toBe(true);
  });
});
