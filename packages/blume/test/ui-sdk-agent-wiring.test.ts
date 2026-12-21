import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import { buildRuntimeData, generateRuntime } from "../src/astro/generate.ts";
import {
  planUiSdk,
  resolveUiSdkAgent,
  UI_SDK_AGENT_LOADER,
  UI_SDK_AGENT_MARKER,
  uiSdkAgentComponentTemplate,
  uiSdkGeneratedFiles,
  uiSdkPluginConfig,
  uiSdkVitePlugin,
} from "../src/astro/ui-sdk.ts";
import type { ResolvedUiSdk } from "../src/astro/ui-sdk.ts";
import { AGENT_MARKER } from "../src/components/islands/ui-sdk-agent.ts";
import { EN_UI, resolveUIStrings, UI_PACKS } from "../src/core/i18n-ui.ts";
import { scanProject } from "../src/core/project-graph.ts";
import { blumeConfigSchema } from "../src/core/schema.ts";
import type { BlumeConfigInput } from "../src/core/schema.ts";
import { eject } from "../src/registry/eject.ts";
import { FAKE_UI_SDK_VERSION, writeFakeUiSdk } from "./ui-sdk-fixture.ts";

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

/**
 * A temp project with an empty `node_modules` (so nothing resolves from
 * Bun's global cache), with the fake UI SDK installed unless `uiSdk` is false.
 */
const project = async (
  files: Record<string, string>,
  uiSdk = true
): Promise<string> => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "blume-uisdkagent-"))
  );

  dirs.push(root);
  await mkdir(join(root, "node_modules"), { recursive: true });
  await Promise.all(
    Object.entries({
      "docs/index.md": "# Home\n",
      "docs/tabs.mdx":
        '---\ntitle: Tabs\n---\n<ui-tabs default-value="a"></ui-tabs>\n',
      ...files,
    }).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content, "utf-8");
    })
  );

  if (uiSdk) {
    await writeFakeUiSdk(root);
  }

  return root;
};

const read = (root: string, path: string): string =>
  readFileSync(join(root, path), "utf-8");

const agentsConfig = (input: BlumeConfigInput["agents"] = {}) =>
  blumeConfigSchema.parse({ agents: input }).agents;

const resolved = (): ResolvedUiSdk => ({
  entries: new Map([["ui-tabs", "tabs"]]),
  install: {
    core: { dir: "/core", version: FAKE_UI_SDK_VERSION },
    react: null,
    uiReact: null,
    web: { dir: "/web", version: FAKE_UI_SDK_VERSION },
  },
  styles: "web",
  theme: true,
});

describe("agents.uiSdk config", () => {
  it("defaults to the tools on and the reader asked", () => {
    expect(agentsConfig().uiSdk).toEqual({ confirm: "dialog", tools: true });
  });

  it("accepts each override and rejects anything else", () => {
    expect(
      agentsConfig({ uiSdk: { confirm: "deny", tools: false } }).uiSdk
    ).toEqual({ confirm: "deny", tools: false });

    for (const uiSdk of [{ confirm: "allow" }, { prompt: true }, true]) {
      expect(() =>
        // SAFETY: deliberately invalid input, which the schema must reject.
        blumeConfigSchema.parse({
          agents: { uiSdk } as BlumeConfigInput["agents"],
        })
      ).toThrow();
    }
  });
});

describe("resolveUiSdkAgent", () => {
  it("is on with WebMCP and the tools, carrying the confirm mode and a nonce", () => {
    const on = resolveUiSdkAgent(agentsConfig());

    expect(on).toEqual({ confirm: "dialog", nonce: expect.any(String) });
    expect(
      resolveUiSdkAgent(agentsConfig({ uiSdk: { confirm: "deny" } }))
    ).toEqual({ confirm: "deny", nonce: expect.any(String) });
  });

  it("gives the dialog's template a random nonce that holds for the process", () => {
    const nonce = resolveUiSdkAgent(agentsConfig())?.nonce;

    // A UUID: nothing a page's author can guess before the build.
    expect(nonce).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u
    );
    // Steady across a dev server's regenerations.
    expect(resolveUiSdkAgent(agentsConfig())?.nonce).toBe(nonce);
  });

  it("is off without WebMCP or without the tools", () => {
    expect(resolveUiSdkAgent(agentsConfig({ webmcp: false }))).toBeNull();
    expect(
      resolveUiSdkAgent(agentsConfig({ uiSdk: { tools: false } }))
    ).toBeNull();
  });
});

describe("the agent loader", () => {
  it("marks the page and starts the bridge with the configured mode", () => {
    const loader = uiSdkAgentComponentTemplate({
      confirm: "deny",
      nonce: "n-1",
    });

    expect(loader).toContain(`<${UI_SDK_AGENT_MARKER} hidden>`);
    expect(loader).toContain('import * as agent from "@ui-sdk/web/agent";');
    expect(loader).toContain(
      'import { startUiSdkAgent } from "blume/components/islands/ui-sdk-agent.ts";'
    );
    expect(loader).toContain(
      'startUiSdkAgent(agent, { confirm: "deny", nonce: "n-1" });'
    );
  });

  it("renders the marker the client bridge looks for", () => {
    expect(UI_SDK_AGENT_MARKER).toBe(AGENT_MARKER);
  });

  it("is a generated file only with the bridge on", () => {
    const name = `${UI_SDK_AGENT_LOADER}.astro`;

    expect(
      uiSdkGeneratedFiles(resolved(), { confirm: "dialog", nonce: "n" }).get(
        name
      )
    ).toBe(uiSdkAgentComponentTemplate({ confirm: "dialog", nonce: "n" }));
    expect(uiSdkGeneratedFiles(resolved()).has(name)).toBe(false);
  });
});

describe("planUiSdk with the agent bridge", () => {
  const paths = {
    components: {},
    componentsDir: "/gen/ui-sdk",
    examplesDir: "/root/examples",
    examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}",
    runtimeDir: "/gen",
  };

  it("carries the bridge into the config, the files, and the plan", () => {
    const plan = planUiSdk(resolved(), paths, {
      confirm: "dialog",
      nonce: "n",
    });

    expect(plan.agent).toEqual({ confirm: "dialog", nonce: "n" });
    expect(plan.config?.agent).toBe(true);
    expect(plan.files.has("blume-agent.astro")).toBe(true);
  });

  it("drops the bridge when @ui-sdk/web isn't installed", () => {
    const plan = planUiSdk(
      { ...resolved(), install: { ...resolved().install, web: null } },
      paths,
      { confirm: "dialog", nonce: "n" }
    );

    expect(plan.agent).toBeNull();
    expect(plan.files.size).toBe(0);
  });

  it("writes the plugin's agent option only when the bridge is on", () => {
    const on = uiSdkPluginConfig(
      { ...paths, agent: true, entries: [], styles: true },
      "/root",
      String
    );

    expect(on.entry).toStartWith(
      "uiSdkVitePlugin({ agent: true, componentsDir"
    );
    expect(
      uiSdkPluginConfig(
        { ...paths, agent: false, entries: [], styles: true },
        "/root",
        String
      ).entry
    ).toStartWith("uiSdkVitePlugin({ componentsDir");
  });
});

describe("uiSdkVitePlugin with the agent bridge", () => {
  it("gives a file with tags the agent loader after its entries, and a file without none", async () => {
    const root = await project({});
    const componentsDir = join(root, ".blume/src/generated/ui-sdk");

    const vite = uiSdkVitePlugin({
      agent: true,
      componentsDir,
      examplesDir: join(root, "examples"),
      examplesGlob: "**/*.{astro,jsx,svelte,tsx,vue}",
      root,
      runtimeDir: join(root, ".blume"),
      styles: true,
    });

    const transform = (code: string, id: string) =>
      vite.transform.call(undefined, code, id);

    // The stylesheet's loader, then the entry, then the bridge.
    const mdx = await transform(
      "<ui-tabs></ui-tabs>\n",
      join(root, "docs/a.mdx")
    );

    expect(mdx?.code).toContain(
      `import BlumeUiSdkEntry2 from "${join(componentsDir, "blume-agent.astro")}";`
    );
    expect(mdx?.code).toContain("<BlumeUiSdkEntry2 />");

    const astro = await transform(
      "<ui-tabs></ui-tabs>\n",
      join(root, "pages/x.astro")
    );

    expect(astro?.code).toContain("blume-agent.astro");

    expect(await transform("# Plain\n", join(root, "docs/b.mdx"))).toBeNull();
  });
});

describe("generateRuntime with the agent bridge", () => {
  it("writes the loader and tells the layout to render the dialog", async () => {
    const root = await project({});
    await generateRuntime(await scanProject(root));

    expect(
      read(root, ".blume/src/generated/ui-sdk/blume-agent.astro")
    ).toContain('{ confirm: "dialog", nonce: "');
    expect(read(root, ".blume/astro.config.mjs")).toContain(
      '"@ui-sdk/web/agent"'
    );
  });

  it("follows confirm: deny, and drops the bridge with the tools off", async () => {
    const root = await project({
      "blume.config.ts":
        'export default { agents: { uiSdk: { confirm: "deny" } } };\n',
    });

    await generateRuntime(await scanProject(root));

    expect(
      read(root, ".blume/src/generated/ui-sdk/blume-agent.astro")
    ).toContain('{ confirm: "deny", nonce: "');

    await writeFile(
      join(root, "blume.config.ts"),
      "export default { agents: { uiSdk: { tools: false } } };\n",
      "utf-8"
    );
    await generateRuntime(await scanProject(root));

    expect(
      existsSync(join(root, ".blume/src/generated/ui-sdk/blume-agent.astro"))
    ).toBe(false);
    expect(read(root, ".blume/src/generated/ui-sdk/tabs.astro")).toContain(
      "@ui-sdk/web/tabs"
    );
    expect(read(root, ".blume/astro.config.mjs")).not.toContain(
      "@ui-sdk/web/agent"
    );
  });
});

const webmcpData = (json: string) => JSON.parse(json).config.webmcp;

describe("buildRuntimeData with the agent bridge", () => {
  it("carries the confirm mode only when the bridge is on", async () => {
    const scanned = await scanProject(await project({}, false));

    expect(webmcpData(buildRuntimeData(scanned))).not.toHaveProperty("uiSdk");
    expect(webmcpData(buildRuntimeData(scanned, null))).not.toHaveProperty(
      "uiSdk"
    );
    expect(
      webmcpData(buildRuntimeData(scanned, { confirm: "dialog", nonce: "n" }))
        .uiSdk
    ).toEqual({ confirm: "dialog", nonce: "n" });
  });
});

describe("eject with the agent bridge", () => {
  it("moves the agent loader into src/ and keeps the plugin's option", async () => {
    const root = await project({ "blume.config.ts": "export default {};\n" });
    await eject(root);

    expect(read(root, "src/generated/ui-sdk/blume-agent.astro")).toContain(
      "startUiSdkAgent"
    );
    expect(read(root, "astro.config.mjs")).toContain(
      "uiSdkVitePlugin({ agent: true, "
    );

    const { uiSdk } = JSON.parse(read(root, "src/generated/data.json")).config
      .webmcp;

    expect(uiSdk).toEqual({ confirm: "dialog", nonce: expect.any(String) });
    // The layout's template and the loader carry the same nonce.
    expect(read(root, "src/generated/ui-sdk/blume-agent.astro")).toContain(
      `nonce: "${uiSdk.nonce}"`
    );
  });
});

describe("the confirm dialog's strings", () => {
  it("has an English baseline with the action, value and control placeholders", () => {
    expect(EN_UI.agent).toEqual({
      action: "Action: {action}",
      allow: "Allow",
      control: "Control: {label}",
      deny: "Deny",
      intro:
        "An agent using this page wants to do something that needs your OK:",
      title: "Allow this agent action?",
      value: "Value: {value}",
    });
  });

  it("is translated in every shipped pack, keeping the placeholders", () => {
    for (const [code, pack] of Object.entries(UI_PACKS)) {
      const strings = pack.agent ?? {};

      for (const key of Object.keys(EN_UI.agent)) {
        // SAFETY: `key` comes from the English baseline of the same group,
        // so it names a field of the pack's (partial) agent strings.
        const value = strings[key as keyof typeof strings];

        expect(value, `pack "${code}" misses agent.${key}`).toBeTruthy();
      }

      expect(strings.control, `pack "${code}" agent.control`).toContain(
        "{label}"
      );
      expect(strings.action, `pack "${code}" agent.action`).toContain(
        "{action}"
      );
      expect(strings.value, `pack "${code}" agent.value`).toContain("{value}");
    }

    expect(resolveUIStrings("de", { defaultLocale: "en" }).agent.allow).toBe(
      "Erlauben"
    );
  });
});
