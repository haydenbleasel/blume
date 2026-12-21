import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { BlumeError } from "../src/core/diagnostics.ts";
import { eject } from "../src/registry/eject.ts";
import { writeFakeUiSdk } from "./ui-sdk-fixture.ts";

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const project = async (
  uiSdk: Parameters<typeof writeFakeUiSdk>[1] | false
): Promise<string> => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "blume-uisdkeject-"))
  );

  dirs.push(root);
  await mkdir(join(root, "node_modules"), { recursive: true });

  await mkdir(join(root, "docs"), { recursive: true });
  await Promise.all([
    writeFile(join(root, "blume.config.ts"), "export default {};\n", "utf-8"),
    writeFile(
      join(root, "docs/index.mdx"),
      '---\ntitle: Home\n---\n<ui-tabs default-value="a"></ui-tabs>\n',
      "utf-8"
    ),
  ]);

  if (uiSdk !== false) {
    await writeFakeUiSdk(root, uiSdk);
  }

  return root;
};

const read = (root: string, path: string): string =>
  readFileSync(join(root, path), "utf-8");

describe("eject with UI SDK", () => {
  it("passes the examples glob with its base, so a root-level glob doesn't make every page an example", async () => {
    const root = await project({});
    await writeFile(
      join(root, "blume.config.ts"),
      'export default { examples: { source: "**/examples/*.tsx" } };\n',
      "utf-8"
    );
    await eject(root);

    expect(read(root, "astro.config.mjs")).toContain(
      'examplesDir: fileURLToPath(new URL("./", import.meta.url)), examplesGlob: "**/examples/*.tsx"'
    );
  });

  it("moves the loaders into src/ and keeps the plugin, portably", async () => {
    const root = await project({});
    const { dependencies } = await eject(root);

    expect(read(root, "src/generated/ui-sdk/tabs.astro")).toContain(
      'import "@ui-sdk/web/tabs";'
    );
    expect(existsSync(join(root, "src/generated/ui-sdk/styles.css"))).toBe(
      true
    );

    const config = read(root, "astro.config.mjs");
    expect(config).toContain(
      'uiSdkVitePlugin({ agent: true, componentsDir: fileURLToPath(new URL("./src/generated/ui-sdk", import.meta.url)), contentRoot: "docs", examplesDir: fileURLToPath(new URL("./examples", import.meta.url)), examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}", root: fileURLToPath(new URL(".", import.meta.url)), runtimeDir: fileURLToPath(new URL("./src/generated", import.meta.url)), styles: true })'
    );
    expect(config).not.toContain(root);
    expect(read(root, "src/generated/app.css")).toContain("@layer ui-sdk;");
    expect(dependencies).toEqual(
      expect.arrayContaining(["@ui-sdk/web", "@ui-sdk/core"])
    );
  });

  it("declares @ui-sdk/core, the stylesheet's import, for @ui-sdk/react alone", async () => {
    const root = await project({ react: true, web: false });
    const { dependencies } = await eject(root);

    expect(existsSync(join(root, "src/generated/ui-sdk/styles.astro"))).toBe(
      true
    );
    expect(existsSync(join(root, "src/generated/ui-sdk/tabs.astro"))).toBe(
      false
    );
    expect(dependencies).toContain("@ui-sdk/core");
    expect(dependencies).not.toContain("@ui-sdk/web");
  });

  it("hands the plugin the components.ts entries, files relative", async () => {
    const root = await project({ react: true });
    await mkdir(join(root, "widgets"), { recursive: true });
    await Promise.all([
      writeFile(
        join(root, "widgets/picker.tsx"),
        'export { Select as default } from "@ui-sdk/react/select";\n',
        "utf-8"
      ),
      writeFile(
        join(root, "components.ts"),
        [
          'import { Dialog } from "@ui-sdk/react/dialog";',
          "",
          "export default {",
          '  mdx: { Dialog, Picker: { client: "visible", component: "./widgets/picker.tsx" } },',
          "};",
          "",
        ].join("\n"),
        "utf-8"
      ),
    ]);

    await eject(root);

    expect(read(root, "astro.config.mjs")).toContain(
      'components: { "Dialog": "@ui-sdk/react/dialog", "Picker": fileURLToPath(new URL("./widgets/picker.tsx", import.meta.url)) }'
    );
  });

  it("writes none of it without UI SDK", async () => {
    const root = await project(false);
    const { dependencies } = await eject(root);

    expect(existsSync(join(root, "src/generated/ui-sdk"))).toBe(false);
    expect(read(root, "astro.config.mjs")).not.toContain("uiSdkVitePlugin");
    expect(read(root, "src/generated/app.css")).not.toContain("ui-sdk");
    expect(dependencies).not.toContain("@ui-sdk/web");
  });

  it("refuses enabled: true without @ui-sdk/web, before writing anything", async () => {
    const root = await project(false);

    await writeFile(
      join(root, "blume.config.ts"),
      "export default { uiSdk: { enabled: true } };\n",
      "utf-8"
    );

    const rejected = expect(eject(root)).rejects;

    await rejected.toBeInstanceOf(BlumeError);
    await expect(eject(root)).rejects.toMatchObject({
      diagnostic: {
        code: "BLUME_DEPENDENCY_MISSING",
        message: expect.stringContaining("@ui-sdk/web"),
        severity: "error",
      },
    });
    expect(existsSync(join(root, "astro.config.mjs"))).toBe(false);
    expect(existsSync(join(root, "src"))).toBe(false);
  });

  it("refuses @ui-sdk/web without @ui-sdk/core too, before writing anything", async () => {
    const root = await project({});
    await rm(join(root, "node_modules/@ui-sdk/core"), {
      force: true,
      recursive: true,
    });

    await expect(eject(root)).rejects.toMatchObject({
      diagnostic: {
        code: "BLUME_DEPENDENCY_MISSING",
        message: expect.stringContaining("@ui-sdk/core"),
        severity: "error",
      },
    });
    expect(existsSync(join(root, "astro.config.mjs"))).toBe(false);
  });
});
