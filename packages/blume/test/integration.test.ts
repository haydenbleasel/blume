import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";

import { dirname, join } from "pathe";

import {
  blumeIntegration,
  publishBuildProject,
  publishDevNegotiation,
  refreshBlumeContent,
  showBlumeErrorOverlay,
} from "../src/astro/integration.ts";
import { DEPLOY_BASE_DEFINE } from "../src/core/base-path.ts";
import { packageRoot } from "../src/core/package-root.ts";
import { scanProject } from "../src/core/project-graph.ts";
import { compileRedirects } from "../src/core/redirect-patterns.ts";
import type { Diagnostic } from "../src/core/types.ts";

interface OverlayPayload {
  err: { id?: string; message: string; plugin: string; stack: string };
  type: string;
}

/** The request fields the negotiation middleware reads (and the `url` it rewrites). */
interface DevRequest {
  headers: { accept?: string };
  method: string;
  url: string | undefined;
}

/**
 * The response surface the middleware touches: header stamping, and the
 * redirect answer the pattern-redirect middleware writes.
 */
interface DevResponse {
  end?: () => void;
  setHeader: (name: string, value: string) => void;
  writeHead?: (status: number, headers: Record<string, string>) => void;
}

type MiddlewareHandle = (
  req: DevRequest,
  res: DevResponse,
  next: () => void
) => void;

type MiddlewareStack = { handle: MiddlewareHandle; route: string }[];

/** The HMR channel a dev-server fixture exposes for the error overlay. */
interface OverlayChannelStub {
  send: (payload: OverlayPayload) => void;
}

interface DevServerStub {
  hot?: OverlayChannelStub;
  ws?: OverlayChannelStub;
}

/**
 * Run `astro:server:setup` and return the resulting middleware stack. The
 * optional `refreshContent` stands in for Astro's content re-sync.
 */
const serverSetup = (
  options: Partial<Parameters<typeof blumeIntegration>[0]> = {},
  server: DevServerStub = {},
  refreshContent?: () => Promise<void>
): MiddlewareStack => {
  const stack: MiddlewareStack = [];
  // SAFETY: the hook only touches `server.middlewares.stack`, the ws/hot
  // overlay channel, and `refreshContent`, all of which the fixture provides.
  blumeIntegration({
    contentRoutes: [],
    pages: [],
    // Off unless a test asks for it: its middleware would sit ahead of the
    // one under test.
    poweredBy: false,
    ...options,
  }).hooks["astro:server:setup"]?.({
    refreshContent,
    server: { environments: {}, middlewares: { stack }, ...server },
  } as never);

  return stack;
};

// The registry lives on globalThis, so a publication would outlive its test.
afterEach(() => {
  publishDevNegotiation(null);
  publishBuildProject(null);
});

const fixtureDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    fixtureDirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

/** A zero-config docs project on disk, plus an empty build output dir. */
const projectFixture = async (
  files: Record<string, string>
): Promise<{ dist: string; root: string }> => {
  const root = await mkdtemp(join(tmpdir(), "blume-integration-"));
  fixtureDirs.push(root);
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf-8");
    })
  );
  const dist = join(root, "dist");
  await mkdir(dist, { recursive: true });

  return { dist, root };
};

/** What the hooks logged, by level. */
interface HookLog {
  info: string[];
  warn: string[];
}

/**
 * Run `astro:build:done` for a build rooted at `root` writing to `dist`, after
 * `astro:config:done` (which records the Astro root) unless `configured` is
 * false. Returns what the hook logged.
 */
const buildDone = async (
  options: Partial<Parameters<typeof blumeIntegration>[0]>,
  root: string,
  dist: string,
  configured = true,
  integration = blumeIntegration({ pages: [], ...options })
): Promise<HookLog> => {
  if (configured) {
    // SAFETY: provide the config fields used by type injection and notices.
    integration.hooks["astro:config:done"]?.({
      config: {
        fonts: [{ name: "Inter" }, { name: "IBM Plex Mono" }],
        publicDir: pathToFileURL(`${root}/public/`),
        root: pathToFileURL(`${root}/`),
        srcDir: pathToFileURL(`${root}/src/`),
      },
      injectTypes: () => pathToFileURL(`${root}/.astro/x.d.ts`),
    } as never);
  }

  const log: HookLog = { info: [], warn: [] };
  // SAFETY: the build hook only reads `dir` and logs through `logger`.
  await integration.hooks["astro:build:done"]?.({
    dir: pathToFileURL(`${dist}/`),
    logger: {
      info: (message: string) => log.info.push(message),
      warn: (message: string) => log.warn.push(message),
    },
  } as never);

  return log;
};

const HOME = "---\ntitle: Home\n---\n# Home\n";

describe("blumeIntegration astro:build:done", () => {
  it("collects only browser licenses and adds assets missed by the bundler", async () => {
    const integration = blumeIntegration({ pages: [] });
    const setup = integration.hooks["astro:build:setup"];

    type Setup = Parameters<NonNullable<typeof setup>>[0];

    const updates: Setup["vite"][] = [];
    const updateConfig: Setup["updateConfig"] = (value) => updates.push(value);

    // SAFETY: the hook only calls updateConfig.
    await setup?.({ updateConfig } as never);
    expect(updates[0]?.define).toEqual({
      "import.meta.env.BLUME_NOTICES_FILE": '"third-party-notices.txt"',
    });

    // SAFETY: exercise the two Vite hooks the build setup just registered.
    const plugin = updates[0]?.plugins?.[0] as {
      name: string;
      renderChunk: (code: string, chunk: { moduleIds: string[] }) => null;
      applyToEnvironment: (environment: { name: string }) => boolean;
      generateBundle: {
        handler: (
          options: Record<string, never>,
          bundle: Record<string, { type: string; source?: string }>
        ) => Promise<void>;
      };
    };

    expect(plugin.applyToEnvironment({ name: "client" })).toBe(true);
    expect(plugin.applyToEnvironment({ name: "ssr" })).toBe(false);
    await expect(plugin.generateBundle.handler({}, {})).rejects.toThrow(
      "build.license"
    );

    const bundle = {
      "third-party-licenses.json": {
        source: JSON.stringify([
          { name: "@orama/orama", version: "3", identifier: "Apache-2.0" },
        ]),
        type: "asset",
      },
      "index.js": { type: "chunk", moduleIds: [] },
    };

    plugin.renderChunk("", { moduleIds: [] });
    await plugin.generateBundle.handler({}, bundle);
    expect(bundle).not.toHaveProperty("third-party-licenses.json");

    const { root, dist } = await projectFixture({
      "public/third-party-notices.txt": "Licensed project artwork\n",
    });

    const file = join(dist, "third-party-notices.txt");
    const log = await buildDone({}, root, dist, true, integration);
    expect(log.warn[0]).toContain("@orama/orama@3");

    const report = await readFile(file, "utf-8");

    const icons = await readFile(
      join(packageRoot(), "THIRD-PARTY-NOTICES.md"),
      "utf-8"
    );

    expect(report).toContain(icons.trim());
    expect(report).toContain("https://github.com/jdecked/twemoji");
    expect(report).toContain("Twitter and other Twemoji contributors");
    expect(report).toContain("https://creativecommons.org/licenses/by/4.0/");
    expect(report).toContain("Tailwind Labs");
    expect(report).toContain("Simple Icons");
    expect(report).toContain("Inter Project Authors");
    expect(report).toContain('Reserved Font Name "Plex"');
    expect(report).not.toContain("JetBrains Mono");
    expect(report).toContain("SIL OPEN FONT LICENSE");
    expect(report).toContain("## @orama/orama - 3 (Apache-2.0)");
    expect(report).toContain("Ophir LOJKINE");
    expect(report).toContain("David Mark Clements");
    expect(report).toContain("END OF TERMS AND CONDITIONS");
    expect(report).toContain("Licensed project artwork");
    expect(report).not.toContain("## Pagefind");
  });

  it("writes the deploy artifacts for the project blume build published", async () => {
    const { dist, root } = await projectFixture({ "docs/index.md": HOME });
    publishBuildProject(await scanProject(root, { mode: "build" }));
    const log = await buildDone({}, root, dist);
    // Zero-config defaults: llms.txt, robots.txt, and the agent manifest are
    // on; the sitemap needs a `site` and the redirect files a redirect.
    expect(existsSync(join(dist, "llms.txt"))).toBe(true);
    expect(existsSync(join(dist, "llms-full.txt"))).toBe(true);
    expect(existsSync(join(dist, "robots.txt"))).toBe(true);
    expect(existsSync(join(dist, "agent-readability.json"))).toBe(true);
    expect(existsSync(join(dist, "sitemap.xml"))).toBe(false);
    expect(log.info).toContain("Generated robots.txt");
  });

  it("scans buildArtifactsRoot when no project was published (an ejected app)", async () => {
    const { dist, root } = await projectFixture({
      "blume.config.ts":
        'export default { deployment: { site: "https://docs.example.com" } };\n',
      "docs/index.md": HOME,
    });

    const log = await buildDone({ buildArtifactsRoot: "." }, root, dist);
    expect(existsSync(join(dist, "sitemap.xml"))).toBe(true);
    expect(existsSync(join(dist, "robots.txt"))).toBe(true);
    expect(await readFile(join(dist, "_headers"), "utf-8")).toContain(
      "X-Powered-By: Blume"
    );
    expect(log.warn).toEqual([]);
  });

  it("follows the baked poweredBy over the config file in an ejected app", async () => {
    const { dist, root } = await projectFixture({ "docs/index.md": HOME });
    await buildDone({ buildArtifactsRoot: ".", poweredBy: false }, root, dist);
    expect(await readFile(join(dist, "_headers"), "utf-8")).not.toContain(
      "X-Powered-By"
    );
  });

  it("surfaces scan diagnostics as warnings instead of failing the build", async () => {
    const { dist, root } = await projectFixture({
      // A page whose front matter fails validation is dropped with an error
      // diagnostic; a plain `astro build` has no --strict to honor.
      "docs/bad.md": "---\ntitle: [1, 2]\n---\n# Bad\n",
      "docs/index.md": HOME,
    });

    const log = await buildDone({ buildArtifactsRoot: "." }, root, dist);
    expect(log.warn.some((line) => line.startsWith("[BLUME_"))).toBe(true);
    expect(existsSync(join(dist, "robots.txt"))).toBe(true);
  });

  it("does nothing without a published project or an artifacts root", async () => {
    const { dist, root } = await projectFixture({ "docs/index.md": HOME });
    const log = await buildDone({}, root, dist);
    expect(existsSync(join(dist, "robots.txt"))).toBe(false);
    expect(log.info).toEqual([]);
  });

  it("does nothing for an artifacts root when config:done never ran", async () => {
    // Astro always runs config:done first; the guard only keeps a bare hook
    // call from resolving a path against nothing.
    const { dist, root } = await projectFixture({ "docs/index.md": HOME });
    await buildDone({ buildArtifactsRoot: "." }, root, dist, false);
    expect(existsSync(join(dist, "robots.txt"))).toBe(false);
  });
});

/** The single middleware `astro:server:setup` registered. */
const handleOf = (stack: MiddlewareStack): MiddlewareHandle =>
  // SAFETY: the hook unshifts exactly one middleware into the empty fixture
  // stack, so index 0 is always present.
  stack[0]?.handle as MiddlewareHandle;

/** The markdown-negotiation handle is the only middleware in the stack. */
const markdownHandle = (contentRoutes: string[]): MiddlewareHandle =>
  handleOf(serverSetup({ contentRoutes }));

/** Headers a handle stamped on the response. */
interface CollectedHeaders {
  [name: string]: string;
}

/** Run a handle against a bare GET/HEAD request; returns the headers it set. */
const runHandle = (
  handle: MiddlewareHandle,
  url?: string,
  method = "GET"
): CollectedHeaders => {
  const headers: CollectedHeaders = {};
  handle(
    { headers: {}, method, url },
    {
      setHeader: (key: string, value: string) => {
        headers[key] = value;
      },
    },
    () => {
      // The middleware always chains; nothing to observe here.
    }
  );

  return headers;
};

/** The route fields `astro:config:setup` injects for a user page. */
interface InjectedPageRoute {
  entrypoint: string;
  pattern: string;
  prerender: boolean;
}

/** The config `astro:config:setup` merges in through `updateConfig`. */
interface ConfigUpdate {
  vite: {
    plugins: {
      config: () => { define: Record<string, string> };
      name: string;
    }[];
  };
}

/** The `injectTypes` call `astro:config:done` makes. */
interface InjectedTypes {
  content: string;
  filename: string;
}

/** A project root + codegen dir pair for the config hooks. */
const CONFIG_ROOT = pathToFileURL(
  `${join(tmpdir(), "blume-integration-project")}${nodePath.sep}`
).href;

const CODEGEN_DIR = new URL(".astro/integrations/blume/", CONFIG_ROOT);

/**
 * Run `astro:config:done` against a config rooted at {@link CONFIG_ROOT}, after
 * `astro:config:setup` when `withSetup` is set (so the integration has asked
 * Astro for its codegen dir), and return the injected types.
 */
const configDone = (withSetup: boolean): InjectedTypes | undefined => {
  const integration = blumeIntegration({ contentRoutes: [], pages: [] });

  if (withSetup) {
    // SAFETY: the setup hook only reads `config.base` and calls
    // `addMiddleware`, `createCodegenDir`, `injectRoute`, and `updateConfig`,
    // all of which the fixture provides.
    integration.hooks["astro:config:setup"]?.({
      addMiddleware: () => {
        // The icon-sprite middleware; irrelevant to the injected types.
      },
      config: { base: "/" },
      createCodegenDir: () => CODEGEN_DIR,
      injectRoute: () => {
        // No pages configured, so this is never reached.
      },
      updateConfig: () => {
        // The base constant; irrelevant to the injected types.
      },
    } as never);
  }

  let injected: InjectedTypes | undefined;
  // SAFETY: the done hook only reads `config.root`/`config.srcDir` and calls
  // `injectTypes`, all of which the fixture provides.
  integration.hooks["astro:config:done"]?.({
    config: {
      root: new URL(CONFIG_ROOT),
      srcDir: new URL("src/", CONFIG_ROOT),
    },
    injectTypes: (types: InjectedTypes) => {
      injected = types;

      return new URL(types.filename, CODEGEN_DIR);
    },
  } as never);

  return injected;
};

describe("blumeIntegration astro:config:done", () => {
  it("injects the blume:* module declarations, typing examples from src/generated", () => {
    const injected = configDone(true);
    expect(injected?.filename).toBe("modules.d.ts");
    expect(injected?.content).toContain('declare module "blume:data"');
    // From `.astro/integrations/blume/` up to the project's `src/generated/`.
    expect(injected?.content).toContain(
      'typeof import("../../../src/generated/examples.ts").examples'
    );
  });

  it("falls back to Astro's codegen-dir convention without a setup run", () => {
    const injected = configDone(false);
    expect(injected?.content).toContain(
      'typeof import("../../../src/generated/examples.ts").examples'
    );
  });
});

describe("blumeIntegration astro:config:setup", () => {
  it("injects each user page route as a prerendered route", () => {
    const injected: InjectedPageRoute[] = [];
    const middleware: { entrypoint: string; order: string }[] = [];
    const updates: ConfigUpdate[] = [];
    // SAFETY: the hook only reads `config.base` and calls `addMiddleware`,
    // `createCodegenDir`, `injectRoute`, and `updateConfig`, which the
    // fixture provides.
    blumeIntegration({
      contentRoutes: [],
      pages: [
        { entrypoint: "/abs/changelog.astro", pattern: "/changelog" },
        { entrypoint: "/abs/example.astro", pattern: "/examples/[slug]" },
      ],
    }).hooks["astro:config:setup"]?.({
      addMiddleware: (entry: { entrypoint: string; order: string }) =>
        middleware.push(entry),
      config: { base: "/docs" },
      createCodegenDir: () => CODEGEN_DIR,
      injectRoute: (route: InjectedPageRoute) => injected.push(route),
      updateConfig: (update: ConfigUpdate) => updates.push(update),
    } as never);

    // The base, as the constant `deployBase()` reads, defined by a Vite
    // plugin so it is read when Vite's config is created.
    const plugins = updates.flatMap((update) => update.vite.plugins);
    expect(plugins.map((plugin) => plugin.name)).toEqual(["blume:deploy-base"]);
    expect(plugins[0]?.config()).toEqual({
      define: { [DEPLOY_BASE_DEFINE]: '"/docs"' },
    });

    // Both run innermost, so a project's own middleware sees the finished
    // HTML and can replace the X-Powered-By value.
    expect(middleware).toEqual([
      {
        entrypoint: "blume/components/icon-sprite-middleware.ts",
        order: "post",
      },
      {
        entrypoint: "blume/components/powered-by-middleware.ts",
        order: "post",
      },
    ]);

    expect(injected).toEqual([
      {
        entrypoint: "/abs/changelog.astro",
        pattern: "/changelog",
        prerender: true,
      },
      {
        entrypoint: "/abs/example.astro",
        pattern: "/examples/[slug]",
        prerender: true,
      },
    ]);
  });

  it("leaves the powered-by middleware out with poweredBy off", () => {
    const middleware: string[] = [];
    // SAFETY: as above.
    blumeIntegration({ pages: [], poweredBy: false }).hooks[
      "astro:config:setup"
    ]?.({
      addMiddleware: (entry: { entrypoint: string }) =>
        middleware.push(entry.entrypoint),
      config: { base: "/" },
      createCodegenDir: () => CODEGEN_DIR,
      injectRoute: () => {},
      updateConfig: () => {},
    } as never);
    expect(middleware).toEqual(["blume/components/icon-sprite-middleware.ts"]);
  });
});

describe("blumeIntegration deployment base constant", () => {
  it("defines the base Astro ends up with, not the one setup saw", () => {
    const integration = blumeIntegration({ contentRoutes: [], pages: [] });
    const updates: ConfigUpdate[] = [];
    // SAFETY: the setup hook only reads `config.base` and calls the four
    // functions the fixture provides.
    integration.hooks["astro:config:setup"]?.({
      addMiddleware: () => {},
      config: { base: "/docs" },
      createCodegenDir: () => CODEGEN_DIR,
      injectRoute: () => {},
      updateConfig: (update: ConfigUpdate) => updates.push(update),
    } as never);
    const [plugin] = updates.flatMap((update) => update.vite.plugins);

    // An integration listed after Blume's can still change `base` during
    // setup. Astro reports the result on `astro:config:done`, and only then
    // creates the Vite config that calls the plugin.
    // SAFETY: the done hook only reads `config.base`/`root`/`srcDir` and
    // calls `injectTypes`, all of which the fixture provides.
    integration.hooks["astro:config:done"]?.({
      config: {
        base: "/moved",
        root: new URL(CONFIG_ROOT),
        srcDir: new URL("src/", CONFIG_ROOT),
      },
      injectTypes: (types: InjectedTypes) =>
        new URL(types.filename, CODEGEN_DIR),
    } as never);

    expect(plugin?.config()).toEqual({
      define: { [DEPLOY_BASE_DEFINE]: '"/moved"' },
    });
  });
});

describe("blumeIntegration powered-by header in dev", () => {
  it("names Blume on every response, ahead of the redirects", () => {
    const stack = serverSetup({
      poweredBy: undefined,
      redirects: compileRedirects([{ from: "/old", status: 302, to: "/new" }]),
    });

    // X-Powered-By, then the redirects, then Markdown negotiation.
    expect(stack).toHaveLength(3);
    const headers: Record<string, string> = {};
    let passed = false;
    handleOf(stack)(
      { headers: {}, method: "GET", url: "/favicon.svg" },
      {
        setHeader: (name, value) => {
          headers[name] = value;
        },
      },
      () => {
        passed = true;
      }
    );
    expect(headers).toStrictEqual({ "X-Powered-By": "Blume" });
    expect(passed).toBe(true);
  });

  it("adds no middleware for it with poweredBy off", () => {
    expect(serverSetup({ poweredBy: false })).toHaveLength(1);
  });
});

describe("blumeIntegration markdown negotiation", () => {
  it("rewrites a content route to its .md variant when markdown is preferred", () => {
    const handle = markdownHandle(["/guide"]);

    const req: DevRequest = {
      headers: { accept: "text/markdown" },
      method: "GET",
      url: "/guide",
    };

    const headers: CollectedHeaders = {};
    let nexted = false;
    handle(
      req,
      {
        setHeader: (key: string, value: string) => {
          headers[key] = value;
        },
      },
      () => {
        nexted = true;
      }
    );

    expect(req.url).toBe("/guide.md");
    expect(headers.Vary).toBe("Accept");
    expect(nexted).toBe(true);
  });

  it("leaves the request untouched when the path is not a content route", () => {
    const handle = markdownHandle(["/guide"]);

    const req: DevRequest = {
      headers: { accept: "text/markdown" },
      method: "GET",
      url: "/not-a-page",
    };

    let headerSet = false;
    let nexted = false;
    handle(
      req,
      {
        setHeader: () => {
          headerSet = true;
        },
      },
      () => {
        nexted = true;
      }
    );

    expect(req.url).toBe("/not-a-page");
    expect(headerSet).toBe(false);
    expect(nexted).toBe(true);
  });

  it("serves HTML, varying on Accept, when the client does not prefer markdown", () => {
    const handle = markdownHandle(["/guide"]);

    const req: DevRequest = {
      headers: { accept: "text/html" },
      method: "GET",
      url: "/guide",
    };

    const headers: CollectedHeaders = {};
    let nexted = false;
    handle(
      req,
      {
        setHeader: (key: string, value: string) => {
          headers[key] = value;
        },
      },
      () => {
        nexted = true;
      }
    );

    expect(req.url).toBe("/guide");
    // The HTML answer depends on `Accept` as much as the Markdown one, as
    // on Vercel and Cloudflare.
    expect(headers.Vary).toBe("Accept");
    expect(nexted).toBe(true);
  });
});

describe("blumeIntegration homepage Link header", () => {
  const LINK = '</llms.txt>; rel="describedby"; type="text/plain"';

  const handleWith = (): MiddlewareHandle =>
    handleOf(serverSetup({ contentRoutes: ["/"], homeLinkHeader: LINK }));

  it("stamps the Link header on homepage requests only", () => {
    const handle = handleWith();
    expect(runHandle(handle, "/").Link).toBe(LINK);
    expect(runHandle(handle, "/?draft=1").Link).toBe(LINK);
    expect(runHandle(handle, "/guide").Link).toBeUndefined();
    expect(runHandle(handle, "/", "POST").Link).toBeUndefined();
  });

  it("matches the root as Astro's base middleware rewrote it", () => {
    // Under a `deployment.base`, Astro's dev base middleware runs first and
    // rewrites `/<base>/` to `/`; the handler must not strip the base again.
    const handle = handleWith();
    expect(runHandle(handle, "/").Link).toBe(LINK);
    expect(runHandle(handle, "/base/").Link).toBeUndefined();
    expect(runHandle(handle, "/other/").Link).toBeUndefined();
  });

  it("stamps nothing on a request that carries no url", () => {
    // Node types `IncomingMessage#url` as optional; a url-less request can
    // never be the homepage.
    const handle = handleWith();
    expect(runHandle(handle).Link).toBeUndefined();
  });

  it("sends no Link header when none is configured", () => {
    const handle = handleOf(serverSetup({ contentRoutes: ["/"] }));
    expect(runHandle(handle, "/").Link).toBeUndefined();
  });
});

describe("publishDevNegotiation", () => {
  it("lets the CLI's published routes and Link header override the baked-in options", () => {
    // The hidden runtime bakes nothing in; the CLI publishes on every
    // regeneration, so a page renamed while the server runs negotiates under
    // its new route without the generated config changing.
    const handle = handleOf(serverSetup({ contentRoutes: ["/old"] }));
    publishDevNegotiation({
      contentRoutes: ["/", "/new"],
      homeLinkHeader: '</llms.txt>; rel="describedby"',
    });

    const req: DevRequest = {
      headers: { accept: "text/markdown" },
      method: "GET",
      url: "/new",
    };

    handle(req, { setHeader: () => {} }, () => {});
    expect(req.url).toBe("/new.md");
    expect(runHandle(handle, "/").Link).toBe('</llms.txt>; rel="describedby"');

    const stale: DevRequest = {
      headers: { accept: "text/markdown" },
      method: "GET",
      url: "/old",
    };

    handle(stale, { setHeader: () => {} }, () => {});
    expect(stale.url).toBe("/old");
  });

  it("falls back to the baked-in options once withdrawn", () => {
    // An ejected project has no CLI to publish, so the options in the
    // generated config are what the middleware reads.
    const handle = handleOf(serverSetup({ contentRoutes: ["/guide"] }));
    publishDevNegotiation({ contentRoutes: [] });
    publishDevNegotiation(null);

    const req: DevRequest = {
      headers: { accept: "text/markdown" },
      method: "GET",
      url: "/guide",
    };

    handle(req, { setHeader: () => {} }, () => {});
    expect(req.url).toBe("/guide.md");
  });
});

describe("refreshBlumeContent", () => {
  it("re-runs the content loaders through the server's refreshContent", async () => {
    let calls = 0;
    serverSetup({}, {}, () => {
      calls += 1;

      return Promise.resolve();
    });
    expect(await refreshBlumeContent()).toBe(true);
    expect(calls).toBe(1);
  });

  it("reports false when no server has registered a refresh", async () => {
    // Before the first `astro:server:setup`, or outside `blume dev`: the
    // caller (the dev loop) falls back to a cold restart.
    serverSetup();
    expect(await refreshBlumeContent()).toBe(false);
  });
});

describe("showBlumeErrorOverlay", () => {
  it("pushes error diagnostics into the dev-server overlay channel", () => {
    let payload: OverlayPayload | undefined;
    serverSetup(
      {},
      {
        ws: {
          send: (p) => {
            payload = p;
          },
        },
      }
    );

    showBlumeErrorOverlay([
      {
        code: "BLUME_CONFIG_INVALID",
        docsUrl: "https://useblume.dev/custom",
        file: "blume.config.ts",
        line: 5,
        message: "bad config",
        severity: "error",
        suggestion: "set it right",
      },
    ]);

    expect(payload).toEqual({
      err: {
        id: "blume.config.ts",
        message:
          "Blume found 1 error(s):\n\n[BLUME_CONFIG_INVALID] bad config\n  at blume.config.ts:5\n  fix: set it right\n  docs: https://useblume.dev/custom",
        plugin: "blume",
        stack: "",
      },
      type: "error",
    });
  });

  it("filters out non-errors and omits absent location, fix, and docs", () => {
    let payload: OverlayPayload | undefined;
    serverSetup(
      {},
      {
        // Vite 6+ exposes the HMR channel as `.hot`; the overlay falls back to it.
        hot: {
          send: (p) => {
            payload = p;
          },
        },
      }
    );

    showBlumeErrorOverlay([
      { code: "BLUME_WARN", message: "just a warning", severity: "warning" },
      { code: "BLUME_UNMAPPED", message: "boom", severity: "error" },
    ]);

    expect(payload).toEqual({
      err: {
        // Asserts the overlay payload carries an explicit `id: undefined`;
        // null would change the equality check.
        // oxlint-disable-next-line sonarjs/no-undefined-assignment
        id: undefined,
        message: "Blume found 1 error(s):\n\n[BLUME_UNMAPPED] boom",
        plugin: "blume",
        stack: "",
      },
      type: "error",
    });
  });

  it("is a no-op when there are no error diagnostics", () => {
    let sent = false;
    serverSetup(
      {},
      {
        ws: {
          send: () => {
            sent = true;
          },
        },
      }
    );

    showBlumeErrorOverlay([
      { code: "BLUME_WARN", message: "warn", severity: "warning" },
    ]);

    expect(sent).toBe(false);
  });

  it("is a no-op when the dev server exposes no HMR channel", () => {
    serverSetup();

    const diagnostics: Diagnostic[] = [
      { code: "BLUME_UNMAPPED", message: "boom", severity: "error" },
    ];

    expect(() => showBlumeErrorOverlay(diagnostics)).not.toThrow();
  });

  it("shares the dev-server handle across module copies through globalThis", () => {
    // The CLI bundle and the copy of `blume/astro` Vite loads are separate
    // module instances on a published install; the handle the hook records
    // must be the one `showBlumeErrorOverlay` reads from either copy.
    const channel: OverlayChannelStub = {
      send: () => {
        // Presence is what matters here, not the payload.
      },
    };

    serverSetup({}, { hot: channel });
    const key = Symbol.for("blume.integration");

    // SAFETY: the registry lives on globalThis under that symbol; the
    // intersection only names the slot the test inspects.
    const host = globalThis as typeof globalThis & {
      [key]?: { overlay: DevServerStub | null };
    };

    expect(host[key]?.overlay?.hot).toBe(channel);
  });
});

/**
 * Run the config and server hooks against a real HTTP server whose own
 * handler echoes the URL it was handed, as Vite's middleware would see it.
 */
const devServer = async (poweredBy?: boolean) => {
  const { root } = await projectFixture({
    "public/demo/index.html": "<p>Demo</p>",
  });

  const http = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(request.url);
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const integration = blumeIntegration({ pages: [], poweredBy });
  // SAFETY: the done hook reads `root`, `srcDir`, `base`, and `publicDir`
  // and calls `injectTypes`, all provided by the fixture.
  integration.hooks["astro:config:done"]?.({
    config: {
      base: "/docs/",
      publicDir: pathToFileURL(`${root}/public/`),
      root: pathToFileURL(`${root}/`),
      srcDir: pathToFileURL(`${root}/src/`),
    },
    injectTypes: () => pathToFileURL(`${root}/.astro/x.d.ts`),
  } as never);
  // SAFETY: the setup hook only touches the fields provided here.
  integration.hooks["astro:server:setup"]?.({
    server: {
      environments: {},
      httpServer: http,
      middlewares: { stack: [] },
      watcher: { on: () => {} },
    },
  } as never);
  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  const { port } = http.address() as AddressInfo;

  const get = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

  return { get, http };
};

describe("trailing slashes in dev", () => {
  it("answers a trailing slash ahead of Astro's middleware", async () => {
    const { get, http } = await devServer();

    try {
      const page = await get("/docs/guide/?tab=1");
      expect(page.status).toBe(301);
      expect(page.headers.get("location")).toBe("/docs/guide?tab=1");
      expect(page.headers.get("x-powered-by")).toBe("Blume");
      const folder = await get("/docs/demo");
      expect(folder.headers.get("location")).toBe("/docs/demo/");
      const index = await get("/docs/demo/");
      expect(await index.text()).toBe("/docs/demo/index.html");
      const untouched = await get("/docs/guide");
      expect(await untouched.text()).toBe("/docs/guide");
    } finally {
      http.close();
    }
  });

  it("leaves Blume's name off the redirect with poweredBy off", async () => {
    const { get, http } = await devServer(false);

    try {
      const page = await get("/docs/guide/");
      expect(page.status).toBe(301);
      expect(page.headers.get("x-powered-by")).toBeNull();
    } finally {
      http.close();
    }
  });
});

describe("pattern redirects in dev", () => {
  it("answers a path a pattern covers ahead of Astro, and passes the rest on", () => {
    const stack = serverSetup({
      redirects: compileRedirects([
        { from: "/beta/:slug*", status: 302, to: "/v2/:slug*" },
      ]),
    });

    // The pattern middleware, then Markdown negotiation.
    expect(stack).toHaveLength(2);
    const handle = handleOf(stack);
    const answers: [number, Record<string, string>][] = [];
    const passed: (string | undefined)[] = [];

    for (const url of ["/beta/a%20b?x=1", "/guide", undefined]) {
      handle(
        { headers: {}, method: "GET", url },
        {
          end: () => {},
          setHeader: () => {},
          writeHead: (status, headers) => {
            answers.push([status, headers]);
          },
        },
        () => {
          passed.push(url);
        }
      );
    }

    expect(answers).toStrictEqual([[302, { Location: "/v2/a%20b" }]]);
    expect(passed).toStrictEqual(["/guide", undefined]);
  });

  it("adds no middleware for a site without patterns", () => {
    expect(serverSetup()).toHaveLength(1);
  });
});
