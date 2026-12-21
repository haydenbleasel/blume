import { afterAll, expect, it } from "bun:test";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

import { dirname, join } from "pathe";

import { readDevLock } from "../src/cli/dev-lock.ts";
import { packageRoot } from "../src/core/package-root.ts";
import {
  AGENT_MARKER,
  entryMarker,
  WEB_CSS_MARKER,
  REACT_MARKER,
  writeFakeUiSdk,
} from "./ui-sdk-fixture.ts";

const PACKAGE_ROOT = packageRoot();
const CLI = join(PACKAGE_ROOT, "bin", "blume.mjs");
const roots: string[] = [];

/**
 * Every fixture pins the theme's font roles to a local file so no dev or
 * build start reaches Google Fonts. Astro's fonts plugin resolves remote
 * families in `buildStart`, which Vite awaits before the dev server listens,
 * and unifont's metadata fetch has no timeout — a stalled fonts.google.com
 * held startup past the readiness budget (and its retry) on CI, and the same
 * pipeline fails builds with `CannotFetchFontFile` when Google hands out
 * gstatic URLs that 404 mid-rollout. KaTeX, a Blume dependency, ships a real
 * font file to point at.
 */
const LOCAL_FONT = join(
  PACKAGE_ROOT,
  "node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2"
);

const localFont = { name: "Probe", variants: [{ src: LOCAL_FONT }] };

const offlineFontsSource = `theme: { fonts: ${JSON.stringify({
  body: localFont,
  display: localFont,
  mono: localFont,
})} }`;

/**
 * The repository root. A fixture here resolves packages from the root
 * `node_modules` only, so none of Blume's optional peers that another
 * workspace installed (UI SDK, through the sandbox) are in reach.
 */
const REPO_ROOT = dirname(dirname(PACKAGE_ROOT));

const writeProject = async (
  files: Record<string, string>,
  base = PACKAGE_ROOT
): Promise<string> => {
  // Keep Blume's source files on one realpath so Astro's compiler metadata uses
  // the same module identities throughout the fixture build.
  const root = await mkdtemp(join(base, "blume-integrations-"));
  roots.push(root);
  await Promise.all(
    Object.entries(files).map(async ([relativePath, content]) => {
      const path = join(root, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf-8");
    })
  );
  // Generated configs resolve bare `blume/*` imports from the fixture root.
  await mkdir(join(root, "node_modules"), { recursive: true });
  await symlink(PACKAGE_ROOT, join(root, "node_modules/blume"), "junction");

  return root;
};

const integrationPackage = `
import { appendFileSync } from "node:fs";

export default ({ label, marker }) => ({
  name: "shared-probe",
  hooks: {
    "astro:config:setup": () => appendFileSync(marker, "config:" + label + "\\n"),
    "astro:build:start": () => appendFileSync(marker, "build:" + label + "\\n"),
    "astro:server:setup": () => appendFileSync(marker, "server:" + label + "\\n"),
  },
});
`;

const configSource = (labels: string[]): string => `
import probe from "site-integration";

const marker = new URL("./integration-markers.log", import.meta.url);
export default {
  integrations: ${JSON.stringify(labels)}.map((label) => probe({ label, marker })),
  ${offlineFontsSource},
};
`;

const fixtureFiles = (labels: string[]) => ({
  "blume.config.ts": configSource(labels),
  "docs/index.md": "# Home\n",
  "node_modules/site-integration/index.mjs": integrationPackage,
  "node_modules/site-integration/package.json": JSON.stringify({
    exports: "./index.mjs",
    name: "site-integration",
    type: "module",
    version: "1.0.0",
  }),
});

const markerLines = async (root: string): Promise<string[]> => {
  try {
    const contents = await readFile(
      join(root, "integration-markers.log"),
      "utf-8"
    );

    return contents.split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

const expectPair = (lines: string[], event: string, labels: string[]): void => {
  const matching = lines.filter((line) => line.startsWith(`${event}:`));
  expect(matching.slice(-labels.length)).toEqual(
    labels.map((label) => `${event}:${label}`)
  );
};

const waitUntil = (
  predicate: () => boolean | Promise<boolean>,
  timeoutMessage: string,
  timeout = 30_000
): Promise<void> => {
  const expiresAt = Date.now() + timeout;

  const poll = async (): Promise<void> => {
    // Race the predicate against the deadline: a probe that never settles
    // would otherwise disable this timeout AND every retry built on it,
    // wedging the test until its outer budget with no error (#121).
    const result = await Promise.race([
      Promise.resolve().then(predicate),
      Bun.sleep(Math.max(expiresAt - Date.now(), 0)).then(
        () => "deadline" as const
      ),
    ]);

    if (result === true) {
      return;
    }

    if (result === "deadline" || Date.now() >= expiresAt) {
      throw new Error(timeoutMessage);
    }

    await Bun.sleep(50);

    return poll();
  };

  return poll();
};

/**
 * Await a child's piped output without trusting the pipe to close. A
 * toolchain grandchild (e.g. an esbuild service) inherits the write end and
 * can outlive even a SIGKILLed parent, so the stream never reaches EOF and a
 * bare await hangs the test to its full budget — swallowing the error the
 * output was meant to annotate (#121). `Bun.spawn` offers no process-group
 * kill to reap such orphans, so give up on the drain instead.
 */
const drainOutput = (
  output: Promise<[string, string]>,
  timeout = 5000
): Promise<[string, string]> =>
  Promise.race([
    output,
    Bun.sleep(timeout).then((): [string, string] => [
      "<output unavailable: pipe still held after drain timeout>",
      "",
    ]),
  ]);

const waitForLine = (
  root: string,
  expected: string,
  timeout = 30_000
): Promise<void> =>
  waitUntil(
    async () => {
      const lines = await markerLines(root);

      return lines.includes(expected);
    },
    `Timed out waiting for integration marker: ${expected}`,
    timeout
  );

const generatedConfigHash = async (root: string): Promise<string | null> => {
  const config = await readFile(join(root, ".blume/astro.config.mjs"), "utf-8");

  return (
    config.match(/Blume config source SHA-256: (?<hash>[a-f0-9]{64})/u)?.groups
      ?.hash ?? null
  );
};

const waitForConfigHashChange = (
  root: string,
  previous: string,
  timeout = 30_000
): Promise<void> =>
  waitUntil(
    async () => {
      const hash = await generatedConfigHash(root);

      return hash !== previous;
    },
    "Timed out waiting for generated config hash to change.",
    timeout
  );

const waitForMarkerCount = (
  root: string,
  minimum: number,
  timeout = 30_000
): Promise<void> =>
  waitUntil(
    async () => {
      const lines = await markerLines(root);

      return lines.length >= minimum;
    },
    `Timed out waiting for ${minimum} integration markers.`,
    timeout
  );

/**
 * Wait until the marker log stops growing for a full quiet window. A config
 * restart appends its markers over a stretch of time, so a fixed-length sleep
 * taken mid-restart races it; a restart *loop* never goes quiet and times out.
 */
const waitForQuiescentMarkers = async (
  root: string,
  quietWindow = 1000,
  timeout = 30_000
): Promise<string[]> => {
  const expiresAt = Date.now() + timeout;

  const settle = async (previous: number): Promise<string[]> => {
    await Bun.sleep(quietWindow);
    const lines = await markerLines(root);

    if (lines.length === previous) {
      return lines;
    }

    if (Date.now() >= expiresAt) {
      throw new Error("Timed out waiting for integration markers to settle.");
    }

    return settle(lines.length);
  };

  const startingLines = await markerLines(root);

  return settle(startingLines.length);
};

const isAddressInfo = (
  value: AddressInfo | string | null
): value is AddressInfo => Boolean(value) && typeof value !== "string";

const availablePort = async (): Promise<number> => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = isAddressInfo(address) ? address.port : null;
  const closed = once(server, "close");
  server.close();
  await closed;

  if (port === null) {
    throw new Error("Could not allocate a dev-server port.");
  }

  return port;
};

/**
 * Collect a piped stream to a string while handing every growing prefix to
 * `onText`, so a caller can react to a line the moment it lands instead of
 * after the process exits.
 */
const collectOutput = async (
  stream: ReadableStream<Uint8Array>,
  onText: (text: string) => void
): Promise<string> => {
  const decoder = new TextDecoder();
  let text = "";

  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    onText(text);
  }

  return text + decoder.decode();
};

/**
 * Wait for the dev server to announce its address, then for it to answer.
 *
 * The port must not be touched before the announcement. Vite checks that the
 * requested port is free by binding a throwaway `net.Server` to each wildcard
 * address and closing it inside its `listening` callback, all before the real
 * server binds. A readiness connect that lands in that window is accepted by
 * the throwaway server, and under Bun (which runs the CLI here) `close()`
 * then never calls back: Vite's availability check hangs, the real server
 * never listens, and the output ends right after `[content] Synced content`.
 * Polling the port every 50ms against three sub-millisecond windows hit
 * about 7% of starts on the Linux runners and never on macOS. Vite prints
 * `Local http://…` only once the real server is bound, so waiting for that
 * line makes the first connect safe.
 */
const waitForDevServer = async (
  session: { isListening: () => boolean; port: number },
  timeout = 30_000
): Promise<void> => {
  const expiresAt = Date.now() + timeout;
  await waitUntil(
    session.isListening,
    `Timed out waiting for dev server on port ${session.port}.`,
    timeout
  );
  await waitUntil(
    async () => {
      try {
        // A wedged server can bind the port yet never answer; an unbounded
        // fetch would then hang this poll (and the whole test) forever.
        await fetch(`http://127.0.0.1:${session.port}/`, {
          signal: AbortSignal.timeout(2000),
        });

        return true;
      } catch {
        return false;
      }
    },
    `Dev server on port ${session.port} announced itself but never answered.`,
    Math.max(expiresAt - Date.now(), 0)
  );
};

/**
 * The environment a fixture's CLI process starts with, plus `extra`.
 * `assistant.test.ts` and `hooks.test.ts` set `BASE_URL` for the modules they
 * import directly, and in a full-suite run it is still set in this process.
 * Astro inlines environment variables over `import.meta.env` in a build's
 * server code, so the fixtures start without it and a test that wants one
 * there says so.
 */
const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete env.BASE_URL;

  return { ...env, ...extra };
};

const startDev = async (root: string, requestedPort?: number) => {
  const port = requestedPort ?? (await availablePort());

  const proc = Bun.spawn(
    ["bun", CLI, "dev", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: root,
      env: childEnv(),
      stderr: "pipe",
      stdout: "pipe",
    }
  );

  // Vite's startup banner names the bound address; see `waitForDevServer`.
  let listening = false;
  let stderr = "";

  const output = Promise.all([
    collectOutput(proc.stdout, (text) => {
      listening ||= text.includes(`http://127.0.0.1:${port}/`);
    }),
    collectOutput(proc.stderr, (text) => {
      stderr = text;
    }),
  ]);

  return {
    isListening: () => listening,
    output,
    port,
    proc,
    stderr: () => stderr,
  };
};

const stopDev = async (
  proc: Awaited<ReturnType<typeof startDev>>["proc"]
): Promise<void> => {
  proc.kill("SIGTERM");

  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(5000).then(() => false),
  ]);

  if (!exited) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
};

/**
 * Relaunch once if the dev server never reaches listen. The fixtures' local
 * fonts (see `offlineFontsSource`) and the announcement-gated readiness wait
 * (see `waitForDevServer`) remove the known causes — Astro waiting on Google
 * Fonts before listening, and a readiness connect wedging Vite's port check —
 * so this only guards a persistent startup failure, which still surfaces
 * after the retry.
 */
const startDevReady = async (
  root: string,
  attemptsLeft = 2
): Promise<Awaited<ReturnType<typeof startDev>>> => {
  const session = await startDev(root);

  try {
    await waitForDevServer(session);

    return session;
  } catch (error) {
    await stopDev(session.proc);
    // A wedged shutdown can strand the dev lock; clear it for the relaunch.
    await rm(join(root, ".blume/dev.lock"), { force: true });

    if (attemptsLeft <= 1) {
      const [stdout, stderr] = await drainOutput(session.output);
      throw new Error(`${String(error)}\n${stdout}\n${stderr}`, {
        cause: error,
      });
    }

    return startDevReady(root, attemptsLeft - 1);
  }
};

/** A CLI subprocess had to be killed because it never exited on its own. */
class CliTimeoutError extends Error {
  override name = "CliTimeoutError";
}

const runCli = async (
  root: string,
  args: string[],
  timeout = 120_000,
  env: Record<string, string> = {}
): Promise<{ exitCode: number; output: string }> => {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd: root,
    env: childEnv(env),
    stderr: "pipe",
    stdout: "pipe",
  });

  const outputText = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await Promise.race([
    proc.exited,
    Bun.sleep(timeout).then(() => null),
  ]);

  if (exitCode === null) {
    proc.kill("SIGTERM");

    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(5000).then(() => false),
    ]);

    if (!exited) {
      proc.kill("SIGKILL");
      await proc.exited;
    }

    const [stdout, stderr] = await drainOutput(outputText);
    throw new CliTimeoutError(
      `\`blume ${args.join(" ")}\` did not exit within ${timeout}ms\n${stdout}\n${stderr}`
    );
  }

  const [stdout, stderr] = await drainOutput(outputText);

  return { exitCode, output: `${stdout}\n${stderr}` };
};

/**
 * `blume build --isolated` on CI occasionally wedges after Astro logs
 * `Complete!`: the build succeeds but the process never exits, and without a
 * guard the runner kills it at the test timeout (exit 143). Kill the hung
 * process and rebuild once; a persistent hang still surfaces after the retry.
 */
const runIsolatedBuild = async (
  root: string,
  env: Record<string, string> = {},
  attemptsLeft = 2
): Promise<{ exitCode: number; output: string }> => {
  let result: { exitCode: number; output: string };

  try {
    result = await runCli(root, ["build", "--isolated"], 90_000, env);
  } catch (error) {
    if (!(error instanceof CliTimeoutError) || attemptsLeft <= 1) {
      throw error;
    }

    return runIsolatedBuild(root, env, attemptsLeft - 1);
  }

  return result;
};

afterAll(async () => {
  await Promise.all(
    roots.map((root) => rm(root, { force: true, recursive: true }))
  );
});

it("runs configured integrations in order for build and dev, regenerates once on edit, and applies edits after process restart", async () => {
  const initial = ["first", "second"];
  const updated = ["updated-first", "updated-second"];
  const root = await writeProject(fixtureFiles(initial));

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);
  let lines = await markerLines(root);
  expectPair(lines, "config", initial);
  expectPair(lines, "build", initial);

  // SAFETY: the generated runtime package.json always declares a
  // `dependencies` map (generate.ts writes one unconditionally).
  const runtimePackage = JSON.parse(
    await readFile(join(root, ".blume-verify/package.json"), "utf-8")
  ) as { dependencies: Record<string, string> };

  expect(runtimePackage.dependencies["site-integration"]).toBeUndefined();

  await writeFile(join(root, "integration-markers.log"), "", "utf-8");
  const { output, proc } = await startDevReady(root);
  let failure: unknown;

  try {
    await waitForLine(root, "server:second");
    lines = await markerLines(root);
    expectPair(lines, "config", initial);
    expectPair(lines, "server", initial);
    const hashBefore = await generatedConfigHash(root);
    expect(hashBefore).not.toBeNull();
    const markerCountBefore = lines.length;

    await writeFile(
      join(root, "blume.config.ts"),
      configSource(updated),
      "utf-8"
    );
    // SAFETY: the expect above already failed the test if hashBefore is null.
    await waitForConfigHashChange(root, hashBefore as string);
    await waitForMarkerCount(root, markerCountBefore + 1);
    const settledMarkers = await waitForQuiescentMarkers(root);
    // One restart re-runs config + server hooks for both integrations (4
    // markers). Astro's config watcher can deliver a second in-place restart
    // for a single write (timing-dependent), so allow up to two restarts;
    // anything past that means the edit triggered a regeneration loop.
    expect(settledMarkers.length - markerCountBefore).toBeLessThanOrEqual(8);
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }

  // The supported guarantee for edited Integration content is a new dev
  // process. Verify the updated hooks after an explicit process restart.
  await writeFile(join(root, "integration-markers.log"), "", "utf-8");
  const restarted = await startDev(root);
  failure = undefined;

  try {
    await waitForLine(root, "server:updated-second");
    lines = await markerLines(root);
    expectPair(lines, "config", updated);
    expectPair(lines, "server", updated);
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(restarted.proc);
  }

  const [restartStdout, restartStderr] = await drainOutput(restarted.output);

  if (failure) {
    throw new Error(`${String(failure)}\n${restartStdout}\n${restartStderr}`);
  }
  // Budget for a killed-and-retried 90s build attempt on top of the dev phases.
}, 300_000);

it("passes invalid integration elements through to Astro validation", async () => {
  const root = await writeProject({
    "blume.config.ts": `export default { integrations: ["invalid"], ${offlineFontsSource} };\n`,
    "docs/index.md": "# Home\n",
  });

  const built = await runIsolatedBuild(root);

  expect(built.exitCode).not.toBe(0);
  expect(built.output).toMatch(/integrations?/iu);
  expect(built.output).not.toContain("BLUME_CONFIG_INVALID");
  // Budget for a killed-and-retried 90s build attempt.
}, 240_000);

/** The built-in breadcrumb landmark of a built page, or `""` without one. */
const breadcrumbOf = (html: string): string =>
  html.match(/<nav aria-label="Breadcrumb"[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? "";

it("renders the tab landing page in built breadcrumbs", async () => {
  const root = await writeProject({
    "blume.config.ts": `
import { node } from "blume/deploy";

export default {
  deployment: node({ base: "/docs", site: "https://docs.example.com" }),
  navigation: {
    tabs: [
      { label: "Handbook", path: "/guides" },
      { label: "Changelog", path: "/changelog" },
    ],
  },
  ${offlineFontsSource},
};
`,
    "docs/changelog/v1-2-0.md":
      '---\ntitle: "1.2.0"\ntype: changelog\ndate: 2026-01-02\n---\n\nNotes.\n',
    "docs/guides/index.md": "# Guides\n",
    "docs/guides/setup.md": "# Setup\n",
    "docs/index.md": "# Home\n",
  });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const page = (route: string): Promise<string> =>
    readFile(
      join(root, ".blume-verify/dist/client", route, "index.html"),
      "utf-8"
    );

  // The crumb is the tab as the header names it: the section's folder is
  // `guides`, and the sidebar under the tab never shows that name.
  const setup = await page("guides/setup");
  expect(breadcrumbOf(setup)).toContain('href="/docs/guides"');
  expect(breadcrumbOf(setup)).toContain("Handbook");
  expect(setup).toContain(
    '"item":"https://docs.example.com/docs/guides","name":"Handbook","position":1'
  );
  expect(setup).toContain(
    '"item":"https://docs.example.com/docs/guides/setup","name":"Setup","position":2'
  );

  // The landing page itself has no parent to show.
  const landing = await page("guides");
  expect(breadcrumbOf(landing)).toBe("");
  expect(landing).not.toContain('"@type":"BreadcrumbList"');

  // A tab can land on a route outside the content tree: the changelog's
  // entries are content pages, its generated index is not.
  const entry = await page("changelog/v1-2-0");
  expect(breadcrumbOf(entry)).toContain('href="/docs/changelog"');
  expect(entry).toContain(
    '"item":"https://docs.example.com/docs/changelog","name":"Changelog","position":1'
  );
}, 240_000);

// Static image imports used to emit the entire set even with both menus off.
const providerArtwork =
  /^(?:claude|cursor|openai|scira|t3-chat|v0|vscode)(?:-dark)?(?:\.[^.]+)?\.(?:png|svg)$/u;

it("reports a conflicting Vite license setting from another integration", async () => {
  const root = await writeProject({
    "blume.config.ts": `export default {
      integrations: [{name:"license-probe", hooks: {
        "astro:build:setup": ({updateConfig}) => updateConfig({
          environments: {client: {build: {license: {fileName: "other.json"}}}},
        }),
      }}],
      ${offlineFontsSource},
    };`,
    "docs/index.md": "# Home\n",
  });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode).not.toBe(0);
  expect(built.output).toContain("build.license");
  expect(built.output).toContain("licenseInventory");
}, 240_000);

it("keeps deployment.base in a build whose environment sets BASE_URL", async () => {
  const root = await writeProject({
    "blume.config.ts": `
import { node } from "blume/deploy";

export default {
  ai: {
    assistant: {
      enabled: true,
      disclosure: {
        text: "Review before sending.",
        link: { label: "Privacy policy", href: "/privacy" },
      },
    },
    openInChat: false,
  },
  deployment: node({ base: "/docs", site: "https://docs.example.com" }),
  licenseInventory: true,
  theme: { fonts: ${JSON.stringify({
    body: { ...localFont, name: "Funnel Sans" },
    display: { ...localFont, name: "Funnel Display" },
    mono: { ...localFont, name: "Geist Mono" },
  })} },
};
`,
    "docs/guides/index.md": "# Guides\n",
    "docs/guides/setup.md": "# Setup\n",
    "docs/index.md": "# Home\n",
  });

  // Another app's variable, the way a monorepo's root `.env` hands it over.
  // Astro's build inlines it over its own `BASE_URL` field in server code.
  const built = await runIsolatedBuild(root, {
    BASE_URL: "https://api.example.com",
  });

  expect(built.exitCode, built.output).toBe(0);

  const html = await readFile(
    join(root, ".blume-verify/dist/client/guides/setup/index.html"),
    "utf-8"
  );

  expect(html).not.toContain("api.example.com");
  expect(html).not.toContain("data-open-in=");
  const files = await readdir(join(root, ".blume-verify/dist/client/_astro"));
  expect(files.filter((file) => providerArtwork.test(file))).toEqual([]);
  expect(html).toContain('href="/docs/third-party-notices.txt"');

  const notices = await readFile(
    join(root, ".blume-verify/dist/client/third-party-notices.txt"),
    "utf-8"
  );

  expect(notices).toContain("Cole Bemis");
  expect(notices).toContain("## astro - ");
  expect(notices).not.toContain("JSZip");
  expect(html).toContain("&quot;Review before sending.&quot;");
  expect(html).toContain("&quot;Privacy policy&quot;");
  const dist = join(root, ".blume-verify/dist/client");

  // SAFETY: the Vite license plugin emits an array of package records.
  const inventory = JSON.parse(
    await readFile(join(dist, "third-party-licenses.json"), "utf-8")
  ) as { name: string; version: string }[];

  const names = inventory.map((entry) => entry.name);
  expect(names).toContain("dompurify");
  expect(names).toContain("marked");
  expect(names).not.toContain("@astrojs/node");
  expect(names).not.toContain("ai");

  for (const entry of inventory) {
    expect(notices).toContain(`## ${entry.name} - ${entry.version}`);
  }

  const scripts = await Promise.all(
    files
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFile(join(dist, "_astro", file), "utf-8"))
  );

  expect(
    scripts.some((code) =>
      code.includes("Invalid attempt to destructure non-iterable instance")
    )
  ).toBe(true);
  expect(
    scripts.some((code) => code.includes("data-blume-assistant-disclosure"))
  ).toBe(true);
  expect(notices).toContain("Cure53 and other contributors");
  expect(notices).toContain("regenerator-runtime -- Copyright");
  expect(notices).toContain("Sebastian McKenzie");
  expect(notices).toContain("https://modernizr.com/license/");
  expect(notices).toContain("Christopher Jeffrey. (MIT License)");
  expect(notices).toContain("## Funnel Sans");
  expect(notices).toContain("## Funnel Display");
  expect(notices).toContain("## Geist Mono");
  expect(notices.split("END OF TERMS AND CONDITIONS")).toHaveLength(2);
  // A sidebar link, the Markdown mirror, and the page's own JSON-LD URL.
  expect(html).toContain('href="/docs/guides"');
  expect(html).toContain('href="/docs/guides/setup.md"');
  expect(html).toContain('"url":"https://docs.example.com/docs/guides/setup"');
}, 240_000);

it("keeps icon notices in HTML and credits the EPUB bundle with Pagefind", async () => {
  const root = await writeProject({
    "blume.config.ts": `
import { pagefind } from "blume/search";
export default { export: { epub: true }, search: pagefind(), ${offlineFontsSource} };
`,
    "docs/index.md": "# Home\n",
    "public/third-party-notices.txt": "Custom site notices\n",
    "pages/probe.astro": '<script>import "notice-probe"</script>',
    "node_modules/notice-probe/package.json": JSON.stringify({
      name: "notice-probe",
      version: "1.0.0",
      license: "MIT",
      main: "index.js",
    }),
    "node_modules/notice-probe/index.js":
      "// Copyright 2026 Fixture author\nwindow.attributionProbe = true;",
  });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const dist = join(root, ".blume-verify/dist");

  const [html, report, source] = await Promise.all([
    readFile(join(dist, "index.html"), "utf-8"),
    readFile(join(dist, "third-party-notices.txt"), "utf-8"),
    readFile(join(PACKAGE_ROOT, "THIRD-PARTY-NOTICES.md"), "utf-8"),
  ]);

  const inline = html.match(/<!-- Lucide icons.*?-->/su)?.[0];
  expect(inline).toContain("Lucide Icons and Contributors");
  expect(inline).toContain("Cole Bemis");

  for (const block of source.split("```text\n").slice(1)) {
    expect(inline).toContain(block.split("```")[0]?.trim());
  }

  expect(inline).not.toContain("airplay, alert-circle");
  expect(html).toContain('href="/third-party-notices.txt"');
  expect(html).not.toContain("Custom site notices");
  expect(report).toContain("## astro - ");
  expect(report).toContain(source.trim());
  expect(report).toContain("Lucide Icons and Contributors");
  expect(report).toContain("Cole Bemis");
  expect(report.trim()).toEndWith("Custom site notices");
  expect(report.split("Custom site notices")).toHaveLength(2);
  expect(await readdir(dist)).not.toContain("third-party-licenses.json");
  expect(built.output).toContain("Probe: no built-in font attribution");
  expect(built.output).toContain("notice-probe@1.0.0: missing license text");
  expect(report).toContain("Copyright 2026 Fixture author");
  expect(report).not.toContain("window.attributionProbe");
  expect(built.output).toContain("public/third-party-notices.txt");
  expect(report).not.toContain("Babel helpers and regenerator-runtime");

  const assets = join(dist, "_astro");
  const files = await readdir(assets);
  expect(html).toContain('data-open-in="scira"');
  expect(files.filter((file) => providerArtwork.test(file))).toEqual([]);

  const scripts = await Promise.all(
    files
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFile(join(assets, file), "utf-8"))
  );

  const epub = scripts.find((script) => script.includes("pako deflate"));
  expect(epub).toContain("JSZip");
  expect(epub).toContain("3.10.1");
  expect(epub).toContain("3.1.10");
  // Orama would supply Apache terms even if we missed EJS.
  expect(report).not.toContain("## @orama/orama");
  expect(report).toContain("JSZip 3.10.1");
  expect(report).toContain("Stuart Knightley");
  expect(report).toContain("Vitaly Puzrin");
  expect(report).toContain("EJS 3.1.10");
  expect(report).toContain("Matthew Eernisse");
  expect(report.split("END OF TERMS AND CONDITIONS")).toHaveLength(2);
  expect(
    await readFile(join(root, "public/third-party-notices.txt"), "utf-8")
  ).toBe("Custom site notices\n");
}, 240_000);

it("renders agents.mcp.clients in the built Connect to MCP menu", async () => {
  const root = await writeProject({
    "blume.config.ts": `
import { node } from "blume/deploy";

export default {
  agents: {
    mcp: {
      clients: [
        {
          command: "copilot mcp add --transport http {name} {url}",
          label: "Copy Copilot CLI command",
        },
        "vscode",
      ],
      enabled: true,
    },
  },
  deployment: node({ site: "https://docs.example.com" }),
  ${offlineFontsSource},
};
`,
    "docs/index.md": "# Home\n",
  });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const html = await readFile(
    join(root, ".blume-verify/dist/client/index.html"),
    "utf-8"
  );

  // The menu's rows in order: the server URL, the configured clients, and a
  // rule where the commands to copy give way to the install links.
  const menu = html.slice(
    html.indexOf("data-mcp-copy-url"),
    html.indexOf("</details>", html.indexOf("data-mcp-copy-url"))
  );

  expect(
    [...menu.matchAll(/<hr\b|data-mcp-(?:copy-[a-z]+|cursor|vscode)\b/gu)].map(
      ([row]) => row
    )
  ).toStrictEqual([
    "data-mcp-copy-url",
    "data-mcp-copy-command",
    "<hr",
    "data-mcp-vscode",
  ]);
  // The custom row carries its command for the script to fill in, under its
  // label, beside the server the script fills it with.
  expect(menu).toContain(
    'data-mcp-copy-command="copilot mcp add --transport http {name} {url}"'
  );
  expect(menu).toContain("Copy Copilot CLI command");
  expect(html).toContain('data-mcp-url="https://docs.example.com/mcp"');
  // Budget for a killed-and-retried 90s build attempt.
}, 240_000);

/** A start tag; quoted values may hold `>` (`[&>:first-child]:mt-0!`). */
const START_TAG = /<[a-z][a-z-]*(?:\s+[^\s"'>/=]+(?:="[^"]*")?)*\s*\/?>/gu;

/** The first start tag in `html` that carries `marker`. */
const startTag = (html: string, marker: string): string =>
  html.match(START_TAG)?.find((tag) => tag.includes(marker)) ?? "";

/** The value `tag` gives `name`: `""` when bare, null without it. */
const attribute = (tag: string, name: string): string | null => {
  const match = new RegExp(
    `\\s${name}(?:="(?<value>[^"]*)")?(?=[\\s>/])`,
    "u"
  ).exec(tag);

  return match ? (match.groups?.value ?? "") : null;
};

it("passes agent marks and ARIA through built content components", async () => {
  const root = await writeProject({
    "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
    "docs/index.mdx": `---
title: Marks
---

<Callout type="warning" data-agent-hidden aria-label="Recovery codes">Keep these safe.</Callout>

<Callout type="note">Unmarked.</Callout>

<CardGroup cols={2} data-agent-secret>
  <Card title="Billing" href="/billing" data-agent-confirm="Opens billing">Manage.</Card>
  <Card title="Elsewhere" href="https://example.com" aria-describedby="mine" aria-label="Example site">Out.</Card>
</CardGroup>

<Tabs data-agent-secret aria-label="Install">
  <Tab title="One" aria-labelledby="mine" data-agent-hidden>First.</Tab>
  <Tab title="Two">Second.</Tab>
</Tabs>

<Steps data-agent-confirm="Runs the installer">
  <Step title="Install" data-agent-secret>Run it.</Step>
</Steps>

<Accordion data-agent-hidden>
  <AccordionItem title="Codes" data-agent-secret>Hidden.</AccordionItem>
</Accordion>

<Expandable data-agent-hidden={false} data-agent-confirm>More.</Expandable>

<CodeGroup data-agent-hidden>

\`\`\`bash npm
npm install
\`\`\`

</CodeGroup>

A <Tooltip tip="A term" data-agent-hidden aria-describedby="extra">term</Tooltip>.

<YouTube id="aqz-KE-bpKQ" data-agent-hidden aria-label="Trailer" />

<CodeBlock data-agent-hidden aria-label="Setup">

\`\`\`bash
npm run dev
\`\`\`

</CodeBlock>

<Color variant="table" data-agent-secret>
  <Color.Row title="Brand" data-agent-hidden>
    <Color.Item name="blue-500" value="#3B82F6" data-agent-confirm="Copies it" aria-label="Mine" />
  </Color.Row>
</Color>

<Tree>
  <Tree.Folder name="src" defaultOpen data-agent-hidden aria-label="Sources" aria-level="9">
    <Tree.File name="index.ts" data-agent-secret aria-label="Entry" aria-level="9" />
  </Tree.Folder>
  <Tree.Folder name="fixed" openable={false} data-agent-secret aria-describedby="note">
    <Tree.File name="note.md" />
  </Tree.Folder>
</Tree>
`,
  });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const html = await readFile(
    join(root, ".blume-verify/dist/index.html"),
    "utf-8"
  );

  const marks = (marker: string): Record<string, string | null> => {
    const tag = startTag(html, marker);

    expect(tag, marker).not.toBe("");

    return Object.fromEntries(
      [
        "data-agent-hidden",
        "data-agent-secret",
        "data-agent-confirm",
        "aria-label",
        "aria-describedby",
        "aria-labelledby",
      ].flatMap((name) => {
        const value = attribute(tag, name);

        return value === null ? [] : [[name, value]];
      })
    );
  };

  // A bare mark renders bare, a valued one keeps its sentence, and ARIA the
  // component doesn't compute passes too.
  expect(marks('data-blume-callout="warning"')).toStrictEqual({
    "aria-label": "Recovery codes",
    "data-agent-hidden": "",
  });
  expect(marks('data-blume-callout="note"')).toStrictEqual({});
  expect(marks("--blume-cols:2")).toStrictEqual({ "data-agent-secret": "" });
  expect(marks('href="/billing"')).toStrictEqual({
    "data-agent-confirm": "Opens billing",
  });
  // The external card keeps the new-tab hint it computes.
  expect(marks('href="https://example.com"')).toStrictEqual({
    "aria-describedby": "blume-new-tab-hint",
    "aria-label": "Example site",
  });
  // The tabs script labels each panel, so the authored label isn't rendered.
  expect(marks('data-title="One"')).toStrictEqual({ "data-agent-hidden": "" });
  expect(marks('data-title="Two"')).toStrictEqual({});
  expect(marks("--blume-step-title-size")).toStrictEqual({
    "data-agent-confirm": "Runs the installer",
  });
  expect(marks("data-blume-step")).toStrictEqual({ "data-agent-secret": "" });
  expect(marks("details:not(:first-of-type)]:border-t")).toStrictEqual({
    "data-agent-hidden": "",
  });
  expect(marks('id="codes"')).toStrictEqual({ "data-agent-secret": "" });
  // `={false}` leaves the mark off rather than rendering it as "false".
  expect(marks("my-4 overflow-hidden")).toStrictEqual({
    "data-agent-confirm": "",
  });
  expect(marks("cursor-help")).toStrictEqual({ "data-agent-hidden": "" });
  // The focusable trigger describes itself by the tip and the authored text.
  expect(
    attribute(
      startTag(html, "data-blume-tooltip-trigger"),
      "aria-describedby"
    )?.split(" ")
  ).toContain("extra");
  expect(marks("aspect-video")).toStrictEqual({
    "aria-label": "Trailer",
    "data-agent-hidden": "",
  });
  // The authored label names the tab list, not the group's outer element.
  expect(marks('aria-label="Install"')).toStrictEqual({
    "aria-label": "Install",
  });
  // Without `code`, a CodeBlock's children sit in a div that carries the marks.
  expect(marks('aria-label="Setup"')).toStrictEqual({
    "aria-label": "Setup",
    "data-agent-hidden": "",
  });
  expect(marks('data-blume-color="table"')).toStrictEqual({
    "data-agent-secret": "",
  });
  expect(
    marks('class="rounded-blume border border-border bg-background p-4"')
  ).toStrictEqual({ "data-agent-hidden": "" });
  // A color's copy button keeps the label it names itself with.
  expect(marks("data-blume-color-copy")).toStrictEqual({
    "aria-label": "Copy blue-500 color #3B82F6",
    "data-agent-confirm": "Copies it",
  });
  // A folder's marks cover its children, on the wrapper; its ARIA names its
  // row, and the level stays the tree script's.
  expect(marks('data-blume-tree-openable="true"')).toStrictEqual({
    "data-agent-hidden": "",
  });
  expect(marks('data-blume-tree-name="src"')).toStrictEqual({
    "aria-label": "Sources",
  });
  expect(marks('data-blume-tree-openable="false"')).toStrictEqual({
    "data-agent-secret": "",
  });
  expect(marks('data-blume-tree-name="fixed"')).toStrictEqual({
    "aria-describedby": "note",
  });
  expect(marks('data-blume-tree-name="index.ts"')).toStrictEqual({
    "aria-label": "Entry",
    "data-agent-secret": "",
  });

  for (const name of ["src", "index.ts"]) {
    expect(
      attribute(startTag(html, `data-blume-tree-name="${name}"`), "aria-level")
    ).toBeNull();
  }

  // Both groups render a <blume-tabs>; CodeGroup's passes through Tabs.
  const groups = (html.match(START_TAG) ?? []).filter((tag) =>
    tag.startsWith("<blume-tabs")
  );

  expect(
    groups.map((tag) => attribute(tag, "data-agent-secret"))
  ).toStrictEqual(["", null]);
  expect(
    groups.map((tag) => attribute(tag, "data-agent-hidden"))
  ).toStrictEqual([null, ""]);
  // Budget for a killed-and-retried 90s build attempt.
}, 240_000);

it("serves a renamed content folder in dev without restarting the server", async () => {
  // Astro's glob watcher misses directory renames. Rather than restart the
  // dev server, the regenerate loop asks Astro's content layer to re-sync
  // (`refreshContent`), so the moved page answers under its new route while
  // the server stays up — its startup banner prints exactly once.
  const root = await writeProject({
    "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
    "docs/guides/setup.md":
      "---\ntitle: Setup\n---\n# Setup\n\nrenamed probe\n",
    "docs/index.md": "# Home\n",
  });

  const { output, port, proc } = await startDevReady(root);

  const page = (path: string, timeout: number) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(timeout),
    });

  let failure: unknown;

  try {
    const before = await page("/guides/setup", 60_000);
    expect(before.status).toBe(200);
    await rename(join(root, "docs/guides"), join(root, "docs/handbook"));
    await waitUntil(
      async () => {
        try {
          const response = await page("/handbook/setup", 5000);
          const body = await response.text();

          return response.status === 200 && body.includes("renamed probe");
        } catch {
          return false;
        }
      },
      "Timed out waiting for the renamed page to be served.",
      90_000
    );
    const gone = await page("/guides/setup", 10_000);
    expect(gone.status).toBe(404);
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }

  // Astro prints its `ready in` banner once per `dev()` call; a second one
  // would mean the loop fell back to a cold restart.
  expect(`${stdout}${stderr}`.match(/ready in/gu) ?? []).toHaveLength(1);
}, 240_000);

it("negotiates Markdown for content routes under deployment.base in dev", async () => {
  // Astro's dev base middleware rewrites `/sub/guide` to `/guide` before the
  // negotiation handler runs; stripping the base a second time left every
  // request unmatched, so `Accept: text/markdown` served HTML on based sites.
  const root = await writeProject({
    "blume.config.ts": `export default { deployment: { base: "/sub" }, ${offlineFontsSource} };\n`,
    "docs/guide.md": "---\ntitle: Guide\n---\n# Guide\n\nprobe body\n",
    "docs/index.md": "# Home\n",
  });

  const { output, port, proc } = await startDevReady(root);
  let failure: unknown;

  try {
    const response = await fetch(`http://127.0.0.1:${port}/sub/guide`, {
      headers: { accept: "text/markdown" },
      signal: AbortSignal.timeout(60_000),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("vary")).toContain("Accept");
    expect(await response.text()).toContain("probe body");
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }
}, 180_000);

it("answers trailing slashes the way a static host does in dev", async () => {
  // Astro's own dev middleware, which `trailingSlash: "never"` makes 404 a
  // slashed URL, runs ahead of every integration middleware; the redirect
  // has to come first, base and all.
  const root = await writeProject({
    "blume.config.ts": `export default { deployment: { base: "/sub" }, ${offlineFontsSource} };\n`,
    "docs/guide.md": "---\ntitle: Guide\n---\n# Guide\n",
    "docs/index.md": "# Home\n",
    "public/demo/index.html": "<p>demo folder</p>\n",
  });

  const { output, port, proc } = await startDevReady(root);

  const get = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });

  let failure: unknown;

  try {
    const page = await get("/sub/guide/?tab=1");
    expect(page.status).toBe(301);
    expect(page.headers.get("location")).toBe("/sub/guide?tab=1");
    const slashless = await get("/sub/guide");
    expect(slashless.status).toBe(200);
    // A folder of HTML in `public/` is served at its slashed URL.
    const folder = await get("/sub/demo");
    expect(folder.status).toBe(301);
    expect(folder.headers.get("location")).toBe("/sub/demo/");
    const index = await get("/sub/demo/");
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("demo folder");
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }
}, 180_000);

it("serves deferred sidebar fragments on a route outside every header tab in dev", async () => {
  // With header tabs configured, a route under no tab renders the sidebar
  // minus the tab-owned sections. That pruned view must still address its
  // collapsed groups by their full-tree ids (`g<n>`) — a positional fallback
  // (`n.<index>`) names a fragment no route serves, so every group 404ed on
  // first open (#272). A container that lost a nested tab section (Guides,
  // minus the SDK tab) has no fragment at all: one would render the full
  // tree's version, section included, so it renders in full instead.
  const root = await writeProject({
    "blume.config.ts": `export default { i18n: { defaultLocale: "de", locales: [{ code: "de", label: "Deutsch" }] }, navigation: { sidebar: { display: "group" }, tabs: [{ label: "API", path: "/api" }, { label: "SDK", path: "/guides/sdk" }] }, ${offlineFontsSource} };\n`,
    "docs/api/files.md": "---\ntitle: Files\n---\n# Files\n",
    "docs/guides/advanced/tief.md": "---\ntitle: Tief\n---\n# Tief\n",
    "docs/guides/erste.md": "---\ntitle: Erste\n---\n# Erste\n",
    "docs/guides/sdk/install.md": "---\ntitle: Install\n---\n# Install\n",
    "docs/index.md": "# Start\n",
    "docs/reference/eins.md": "---\ntitle: Eins\n---\n# Eins\n",
  });

  const { output, port, proc } = await startDevReady(root);
  let failure: unknown;

  try {
    const page = await fetch(`http://127.0.0.1:${port}/reference/eins`, {
      signal: AbortSignal.timeout(60_000),
    });

    expect(page.status).toBe(200);
    const html = await page.text();

    // Neither tab section is in the sidebar (the header tabs still link to
    // them); the rebuilt Guides container renders its remaining rows inline.
    const sidebar =
      html.match(/<nav data-blume-nav-tree>[\s\S]*?<\/nav>/u)?.[0] ?? "";

    expect(sidebar).not.toContain("/api/files");
    expect(sidebar).not.toContain("/guides/sdk/install");
    expect(sidebar).toContain("/guides/erste");
    const fragments = [...new Set(html.match(/\/blume-nav\/[^"'\s]+/gu))];
    expect(fragments.length).toBeGreaterThan(0);

    for (const fragment of fragments) {
      expect(fragment).toMatch(/^\/blume-nav\/current\/default\/g\d+$/u);
    }

    const bodies = await Promise.all(
      fragments.map(async (fragment) => {
        const response = await fetch(`http://127.0.0.1:${port}${fragment}`, {
          signal: AbortSignal.timeout(60_000),
        });

        expect(response.status).toBe(200);

        return response.text();
      })
    );

    for (const body of bodies) {
      expect(body).toContain("blume-nav-link");
      expect(body).not.toContain("/guides/sdk/install");
    }
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }
}, 180_000);

it("serves deferred sidebar fragments for an unprefixed default locale in dev", async () => {
  // Astro's i18n routing (prefix-other-locales) 404s any page URL carrying the
  // default locale's code as a segment, so a `/blume-nav/current/de/…` fragment
  // URL never resolved on a site whose default locale is unprefixed. The
  // fragment base keys that locale `default`, the same way its pages drop the
  // prefix.
  const root = await writeProject({
    "blume.config.ts": `export default { i18n: { defaultLocale: "de", locales: [{ code: "de", label: "Deutsch" }] }, navigation: { sidebar: { display: "group" } }, ${offlineFontsSource} };\n`,
    "docs/guides/advanced/tief.md": "---\ntitle: Tief\n---\n# Tief\n",
    "docs/guides/erste.md": "---\ntitle: Erste\n---\n# Erste\n",
    "docs/index.md": "# Start\n",
  });

  const { output, port, proc } = await startDevReady(root);
  let failure: unknown;

  try {
    const page = await fetch(`http://127.0.0.1:${port}/guides/erste`, {
      signal: AbortSignal.timeout(60_000),
    });

    expect(page.status).toBe(200);
    const html = await page.text();
    const fragments = [...new Set(html.match(/\/blume-nav\/[^"'\s]+/gu))];
    expect(fragments.length).toBeGreaterThan(0);

    for (const fragment of fragments) {
      expect(fragment.startsWith("/blume-nav/current/default/")).toBe(true);
    }

    const bodies = await Promise.all(
      fragments.map(async (fragment) => {
        const response = await fetch(`http://127.0.0.1:${port}${fragment}`, {
          signal: AbortSignal.timeout(60_000),
        });

        expect(response.status).toBe(200);

        return response.text();
      })
    );

    for (const body of bodies) {
      expect(body).toContain("blume-nav-link");
    }
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
  }

  const [stdout, stderr] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr}`);
  }
}, 180_000);

it("prints startup diagnostics once when dev moves off a taken port, and still reports edits", async () => {
  // Vite moves to the next free port when the requested one is taken, and
  // dev then rescans so the site fallback names the port actually serving.
  // That rescan finds what startup already printed, so it stays quiet.
  const root = await writeProject({
    "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
    "docs/index.md": "# Home\n\n<include>./missing-first.md</include>\n",
  });

  const taken = createServer();
  taken.listen(0, "127.0.0.1");
  await once(taken, "listening");
  const address = taken.address();

  if (!isAddressInfo(address)) {
    throw new Error("Could not hold a port for the dev server to skip.");
  }

  const { output, proc, stderr } = await startDev(root, address.port);
  let failure: unknown;

  try {
    // Dev records the port it bound in its lock once the server listens.
    let boundPort = address.port;
    await waitUntil(
      () => {
        boundPort = readDevLock(join(root, ".blume"))?.port ?? address.port;

        return boundPort !== address.port;
      },
      "Timed out waiting for dev to move off the taken port.",
      90_000
    );
    await waitForDevServer({ isListening: () => true, port: boundPort });
    // The page's site URLs name the bound port once the rescan published.
    await waitUntil(
      async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${boundPort}/`, {
            signal: AbortSignal.timeout(5000),
          });

          const body = await response.text();

          return body.includes(`localhost:${boundPort}/`);
        } catch {
          return false;
        }
      },
      "Timed out waiting for the port-bump rescan to publish.",
      60_000
    );
    await writeFile(
      join(root, "docs/index.md"),
      "# Home\n\n<include>./missing-first.md</include>\n\n<include>./missing-second.md</include>\n"
    );
    await waitUntil(
      () => stderr().includes("missing-second.md"),
      "Timed out waiting for the edit's report.",
      60_000
    );
  } catch (error) {
    failure = error;
  } finally {
    await stopDev(proc);
    taken.close();
  }

  const [stdout] = await drainOutput(output);

  if (failure) {
    throw new Error(`${String(failure)}\n${stdout}\n${stderr()}`);
  }

  // Startup and the edit each print it; the port-bump rescan between them
  // doesn't.
  expect(
    stderr().match(/Include target \.\/missing-first\.md was not found/gu) ?? []
  ).toHaveLength(2);
}, 240_000);

/** Every file under `dir`, keyed by its path relative to `dir`. */
const readTree = async (dir: string): Promise<Map<string, Buffer>> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());

  return new Map(
    await Promise.all(
      files.map(async (entry): Promise<[string, Buffer]> => {
        const path = join(entry.parentPath, entry.name);

        return [path.slice(dir.length + 1), await readFile(path)];
      })
    )
  );
};

/** The paths whose bytes differ between two trees, or that only one holds. */
const changedFiles = (
  before: Map<string, Buffer>,
  after: Map<string, Buffer>
): string[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => {
      const a = before.get(path);
      const b = after.get(path);

      return !(a && b && a.equals(b));
    })
    .toSorted();

const UI_SDK_FILES = {
  "docs/index.md": "# Home\n\nNo components here.\n",
  "docs/tabs.mdx":
    '---\ntitle: Tabs\n---\n\n<ui-tabs default-value="a">\n  <ui-tabs-list aria-label="Settings"><ui-tabs-tab value="a"><button>A</button></ui-tabs-tab></ui-tabs-list>\n</ui-tabs>\n\n`<ui-dialog>` is only written about.\n',
};

it("builds a site without UI SDK byte for byte the same as one with UI SDK installed and turned off", async () => {
  // At the repository root, so nothing resolves `@ui-sdk/web`: the site
  // has no UI SDK, the case every existing Blume site is in.
  const root = await writeProject(
    {
      ...UI_SDK_FILES,
      "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
    },
    REPO_ROOT
  );

  const without = await runIsolatedBuild(root);
  expect(without.exitCode, without.output).toBe(0);
  const dist = join(root, ".blume-verify/dist");
  const before = await readTree(dist);

  // The same site, now with UI SDK installed but switched off: nothing the
  // install brings may reach the output.
  await writeFakeUiSdk(root);
  await writeFile(
    join(root, "blume.config.ts"),
    `export default { uiSdk: { enabled: false }, ${offlineFontsSource} };\n`,
    "utf-8"
  );

  const off = await runIsolatedBuild(root);
  expect(off.exitCode, off.output).toBe(0);
  const after = await readTree(dist);

  expect(before.size).toBeGreaterThan(0);
  expect(changedFiles(before, after)).toEqual([]);
  expect([...before.values()].some((bytes) => bytes.includes("ui-sdk"))).toBe(
    false
  );
  // Budget for two killed-and-retried 90s build attempts.
}, 400_000);

it("loads a UI SDK entry and its stylesheet only on the page whose tags need it", async () => {
  const root = await writeProject({
    ...UI_SDK_FILES,
    "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
  });

  // The fixture's own install, closest to it, wins over any other in reach.
  await writeFakeUiSdk(root);

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const client = join(root, ".blume-verify/dist");

  const page = (route: string): Promise<string> =>
    readFile(join(client, route, "index.html"), "utf-8");

  /**
   * A page and every `/_astro/` asset it links or imports directly: Astro
   * inlines a small script into the page, so the page's own bytes count.
   */
  const assets = async (html: string): Promise<string> => {
    const urls = [
      ...html.matchAll(/(?:src|href)="(?<url>\/_astro\/[^"]+)"/gu),
    ].map((match) => match.groups?.url ?? "");

    const files = await Promise.all(
      urls.map((url) => readFile(join(client, url), "utf-8"))
    );

    // One level of the entry's own imports, where the element registers.
    const imported = await Promise.all(
      files.flatMap((code) =>
        [
          ...code.matchAll(
            /from\s*"\.\/(?<file>[^"]+\.js)"|import\s*"\.\/(?<bare>[^"]+\.js)"/gu
          ),
        ].map((match) =>
          readFile(
            join(
              client,
              "_astro",
              match.groups?.file ?? match.groups?.bare ?? ""
            ),
            "utf-8"
          )
        )
      )
    );

    return [html, ...files, ...imported].join("\n");
  };

  const tabs = await assets(await page("tabs"));
  expect(tabs).toContain(entryMarker("tabs"));
  expect(tabs).toContain(WEB_CSS_MARKER);
  // Written about in code, so not loaded.
  expect(tabs).not.toContain(entryMarker("dialog"));

  const home = await assets(
    await readFile(join(client, "index.html"), "utf-8")
  );

  expect(home).not.toContain(entryMarker("tabs"));
  expect(home).not.toContain(WEB_CSS_MARKER);

  // The agent bridge loads with the components, and only there. The confirm
  // dialog's template is on every page, in the page's language.
  expect(tabs).toContain(AGENT_MARKER);
  expect(tabs).toContain("<blume-ui-sdk-agent");
  expect(home).not.toContain(AGENT_MARKER);
  expect(home).not.toContain("<blume-ui-sdk-agent");

  // The template carries the build's nonce, and the bridge's loader the same
  // one, so the bridge uses this template and no other.
  const nonce =
    /<template data-blume-agent-confirm="(?<nonce>[\da-f-]{36})">/u.exec(tabs)
      ?.groups?.nonce;

  expect(nonce).toBeString();
  // However the minifier quotes it.
  expect(tabs).toMatch(new RegExp(`nonce:["'\`]${nonce}["'\`]`, "u"));

  for (const html of [tabs, home]) {
    expect(html).toContain(`<template data-blume-agent-confirm="${nonce}">`);
    expect(html).toContain("Allow this agent action?");
    expect(html).toContain("Action: {action}");
  }
  // Budget for a killed-and-retried 90s build attempt.
}, 240_000);

it("styles a UI SDK React island's page and the example frames, and no other page", async () => {
  const root = await writeProject({
    "blume.config.ts": `export default { ${offlineFontsSource} };\n`,
    "docs/example.mdx":
      '---\ntitle: Example\n---\n\n<Component path="ui-sdk/dialog" />\n',
    "docs/index.md": "# Home\n\nNo components here.\n",
    "docs/picker.mdx": "---\ntitle: Picker\n---\n\n<Picker />\n",
    "examples/ui-sdk/dialog.tsx":
      'import { Dialog } from "@ui-sdk/react/dialog";\n\nexport default () => <Dialog>Example</Dialog>;\n',
    "islands/Picker.tsx":
      'import { Select } from "@ui-sdk/react/select";\n\nexport default () => <Select>Island</Select>;\n',
  });

  // The fixture's own install, closest to it, wins over any other in reach.
  await writeFakeUiSdk(root, { react: true });

  const built = await runIsolatedBuild(root);
  expect(built.exitCode, built.output).toBe(0);

  const client = join(root, ".blume-verify/dist");

  /** A page's HTML and every `/_astro/` stylesheet it links. */
  const withStyles = async (file: string): Promise<string> => {
    const html = await readFile(join(client, file), "utf-8");

    const sheets = await Promise.all(
      [...html.matchAll(/href="(?<url>\/_astro\/[^"]+\.css)"/gu)].map((match) =>
        readFile(join(client, match.groups?.url ?? ""), "utf-8")
      )
    );

    return [html, ...sheets].join("\n");
  };

  // The island renders on the server, and its page has the stylesheet.
  const picker = await withStyles("picker/index.html");
  expect(picker).toContain(`${REACT_MARKER}="Select"`);
  expect(picker).toContain(WEB_CSS_MARKER);

  // Every page imports the islands and examples; none of the rest gets it.
  const others = await Promise.all(
    ["index.html", "example/index.html"].map((file) => withStyles(file))
  );

  for (const other of others) {
    expect(other).not.toContain(WEB_CSS_MARKER);
  }

  // The frame carries it, with the layer order and the theme bridge.
  const frame = await withStyles("blume-examples/ui-sdk/dialog/index.html");
  expect(frame).toContain(`${REACT_MARKER}="Dialog"`);
  expect(frame).toContain(WEB_CSS_MARKER);
  expect(frame).toContain("--ui-primary:var(--blume-accent)");
  // Budget for a killed-and-retried 90s build attempt.
}, 240_000);
