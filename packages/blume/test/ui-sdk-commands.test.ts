import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";

import { dirname, join } from "pathe";

import { writeFakeUiSdk } from "./ui-sdk-fixture.ts";
import type { FakeUiSdkOptions } from "./ui-sdk-fixture.ts";

/** `blume doctor` and `blume validate` on a UI SDK project, as subprocesses. */

const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const PAGE = [
  "---",
  "title: Settings",
  "---",
  "",
  '<ui-tabs default-value="a">',
  "  <ui-tabs-list>",
  '    <ui-tabs-tab value="a"><button>Account</button></ui-tabs-tab>',
  "  </ui-tabs-list>",
  '  <ui-tabs-pnael value="a">Typo.</ui-tabs-pnael>',
  "</ui-tabs>",
  "",
].join("\n");

const fixture = async (
  files: Record<string, string>,
  uiSdk: FakeUiSdkOptions | false = {}
): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "blume-uisdkcmd-"));
  dirs.push(root);
  await mkdir(join(root, "node_modules"), { recursive: true });
  await Promise.all(
    Object.entries({ "docs/index.mdx": PAGE, ...files }).map(
      async ([path, content]) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), content, "utf-8");
      }
    )
  );

  if (uiSdk) {
    await writeFakeUiSdk(root, uiSdk);
  }

  return root;
};

const run = async (
  cwd: string,
  command: string,
  ...args: string[]
): Promise<{ exitCode: number; output: string }> => {
  const proc = Bun.spawn(["bun", CLI, command, ...args], {
    cwd,
    env: { ...process.env, CONSOLA_LEVEL: "3" },
    stderr: "pipe",
    stdout: "pipe",
  });

  const [exitCode, stderr, stdout] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
    new Response(proc.stdout).text(),
  ]);

  return {
    exitCode,
    output: stripVTControlCharacters(`${stdout}\n${stderr}`),
  };
};

describe("blume validate with UI SDK", () => {
  it("flags an unnamed control at its line, and fails it under --strict", async () => {
    const root = await fixture({});

    const lax = await run(root, "validate");
    expect(lax.output).toContain("BLUME_UI_SDK_UNNAMED_CONTROL");
    expect(lax.output).toContain("docs/index.mdx:6");
    expect(lax.output).toContain("<ui-tabs-list> in / has no accessible name");
    expect(lax.exitCode).toBe(0);

    const strict = await run(root, "validate", "--strict");
    expect(strict.exitCode).toBe(1);
  });

  it("skips the check when UI SDK is off", async () => {
    const root = await fixture({}, false);
    const { exitCode, output } = await run(root, "validate", "--strict");

    expect(output).not.toContain("BLUME_UI_SDK");
    expect(exitCode).toBe(0);
  });
});

describe("blume doctor with UI SDK", () => {
  it("flags a typo'd tag and a web/core version skew", async () => {
    const root = await fixture({}, { core: "0.1.0-beta.24" });
    const { output } = await run(root, "doctor");

    expect(output).toContain("BLUME_UI_SDK_UNKNOWN_TAG");
    expect(output).toContain("<ui-tabs-pnael>");
    expect(output).toContain("docs/index.mdx:9");
    expect(output).toContain("BLUME_UI_SDK_VERSION_MISMATCH");
  });

  it("errors on a missing @ui-sdk/core", async () => {
    const root = await fixture({}, { core: false });
    const { exitCode, output } = await run(root, "doctor");

    expect(output).toContain('UI SDK needs "@ui-sdk/core"');
    expect(exitCode).toBe(1);
  });

  it("says nothing about UI SDK when it's turned off", async () => {
    const root = await fixture(
      { "blume.config.ts": "export default { uiSdk: { enabled: false } };\n" },
      { core: "0.1.0-beta.24" }
    );

    const { output } = await run(root, "doctor");

    expect(output).not.toContain("BLUME_UI_SDK");
  });

  it("checks React when only @ui-sdk/react is installed", async () => {
    const root = await fixture(
      {
        "node_modules/@ui-sdk/react/package.json": JSON.stringify({
          exports: { "./package.json": "./package.json" },
          name: "@ui-sdk/react",
          version: "0.1.0-beta.25",
        }),
        "node_modules/react/package.json": JSON.stringify({
          exports: { "./package.json": "./package.json" },
          name: "react",
          version: "18.3.1",
        }),
      },
      false
    );

    const { exitCode, output } = await run(root, "doctor");

    expect(output).toContain("BLUME_UI_SDK_REACT_VERSION");
    expect(output).not.toContain("BLUME_UI_SDK_UNKNOWN_TAG");
    expect(exitCode).toBe(1);
  });
});
