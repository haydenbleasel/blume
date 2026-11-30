import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import type { AstroIntegration } from "astro";
import { join } from "pathe";

import {
  ConfigValidationError,
  defineConfig,
  loadConfig,
} from "../src/core/config.ts";
import { BlumeError } from "../src/core/diagnostics.ts";

const dirs: string[] = [];
const setup = () => {};

type SetupHook = NonNullable<AstroIntegration["hooks"]["astro:config:setup"]>;

const isFunction = (value: SetupHook | undefined): value is SetupHook =>
  typeof value === "function";

const makeDir = async (configSource?: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "blume-config-"));
  dirs.push(dir);

  if (configSource !== undefined) {
    await writeFile(join(dir, "blume.config.ts"), configSource);
  }

  return dir;
};

const loadError = async (dir: string): Promise<BlumeError> => {
  try {
    await loadConfig(dir);
  } catch (error) {
    // SAFETY: loadConfig only throws BlumeError (load and validation failures
    // are both wrapped), and every fixture passed here triggers one.
    return error as BlumeError;
  }

  throw new Error("expected loadConfig to throw");
};

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("defineConfig", () => {
  it("returns the config and integration instances unchanged", () => {
    const integration = {
      hooks: { "astro:config:setup": setup },
      name: "probe",
    } satisfies AstroIntegration;

    const config = { integrations: [integration], title: "Docs" };

    const defined = defineConfig(config);

    expect(defined).toBe(config);
    expect(defined.integrations?.[0]).toBe(integration);
    expect(defined.integrations?.[0]?.hooks["astro:config:setup"]).toBe(setup);
  });
});

describe("loadConfig", () => {
  it("falls back to schema defaults when no config file exists", async () => {
    const result = await loadConfig(await makeDir());
    expect(result.configFile).toBeNull();
    expect(result.config.title).toBe("Documentation");
    expect(result.config.feedback).toStrictEqual({
      comments: false,
      enabled: true,
    });
    expect(result.config.integrations).toEqual([]);
    expect(result.diagnostics).toStrictEqual([]);
  });

  it("preserves function-bearing integration instances", async () => {
    const dir = await makeDir(`
      const setup = () => undefined;
      export default {
        integrations: [{ name: "probe", hooks: { "astro:config:setup": setup } }],
      };
    `);

    const result = await loadConfig(dir);
    const [integration] = result.config.integrations;

    expect(integration?.name).toBe("probe");
    expect(isFunction(integration?.hooks["astro:config:setup"])).toBe(true);
  });

  it("rejects a navigation.repo string that is not an absolute URL", async () => {
    // A forgotten scheme (`github.com/acme`) would render as a page-relative
    // link that 404s from every page, so it fails at config time instead.
    const dir = await makeDir(
      'export default { navigation: { repo: "github.com/acme" } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("rejects a github.host that is not http(s)", async () => {
    // The host lands in the header mark's `href`, so a `javascript:` URL would
    // become a script link on every page.
    const dir = await makeDir(
      'export default { github: { host: "javascript:alert(1)", owner: "acme", repo: "docs" } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("rejects a navigation.repo URL that is not http(s)", async () => {
    // Same sink as `github.host`: the header mark's `href`.
    const dir = await makeDir(
      'export default { navigation: { repo: "javascript:alert(1)" } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("rejects a github.api that is not http(s)", async () => {
    const dir = await makeDir(
      'export default { github: { api: "ftp://acme.com", owner: "acme", repo: "docs" } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("reduces github.host to a bare origin", async () => {
    // Repo, edit, and API URLs are all built by appending to the host, so a
    // path, credentials, or a trailing slash would land mid-link.
    const dir = await makeDir(
      'export default { github: { host: "https://user:pass@acme.ghe.com/gh/?q=1#f", owner: "acme", repo: "docs" } };'
    );

    const result = await loadConfig(dir);
    expect(result.config.github?.host).toBe("https://acme.ghe.com");
  });

  it("reduces github.api to an origin and path", async () => {
    // The lookup appends `/repos/{owner}/{repo}` as a string, so a query would
    // swallow that route and a fragment would drop it from the request.
    const dir = await makeDir(
      'export default { github: { api: "https://user:pass@ghe.acme.com/api/v3/?x=1#f", owner: "acme", repo: "docs" } };'
    );

    const result = await loadConfig(dir);
    expect(result.config.github?.api).toBe("https://ghe.acme.com/api/v3");
  });

  it("rejects a non-array integrations value", async () => {
    const dir = await makeDir('export default { integrations: "probe" };');
    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("leaves integration element validation to Astro", async () => {
    const dir = await makeDir(
      'export default { integrations: ["not-an-integration"] };'
    );

    const result = await loadConfig(dir);
    // SAFETY: Blume only validates the array boundary; an invalid element
    // passes through unchanged for Astro to reject, so the resolved
    // `AstroIntegration[]` really holds the raw string at runtime.
    expect(result.config.integrations as unknown[]).toEqual([
      "not-an-integration",
    ]);
  });

  it("lets the page-feedback rating be disabled", async () => {
    const dir = await makeDir("export default { feedback: false };");
    const result = await loadConfig(dir);
    expect(result.config.feedback).toStrictEqual({
      comments: false,
      enabled: false,
    });
  });

  it("asks for written comments with the object form", async () => {
    const dir = await makeDir(
      "export default { feedback: { comments: true } };"
    );

    const result = await loadConfig(dir);
    expect(result.config.feedback).toStrictEqual({
      comments: true,
      enabled: true,
    });

    const off = await loadConfig(
      await makeDir(
        "export default { feedback: { comments: true, enabled: false } };"
      )
    );

    expect(off.config.feedback).toStrictEqual({
      comments: false,
      enabled: false,
    });
  });

  it("enables the React Compiler by default and lets it be opted out", async () => {
    const on = await loadConfig(await makeDir());
    expect(on.config.react.compiler).toBe(true);
    const dir = await makeDir("export default { react: { compiler: false } };");
    const off = await loadConfig(dir);
    expect(off.config.react.compiler).toBe(false);
  });

  it("loads and validates a config module", async () => {
    const dir = await makeDir('export default { title: "My Docs" };');
    const result = await loadConfig(dir);
    expect(result.config.title).toBe("My Docs");
    expect(result.configFile).toBe(join(dir, "blume.config.ts"));
  });

  it("throws a BlumeError for an invalid config", async () => {
    const dir = await makeDir("export default { title: 123 };");
    const error = await loadError(dir);
    expect(error).toBeInstanceOf(BlumeError);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("reports every validation issue in one failing run", async () => {
    // Three mistakes must not take three fix-rerun-fail loops to surface.
    const dir = await makeDir(
      "export default { title: 123, feedback: 5, description: [] };"
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("more config issue");
  });

  // A dependency-free Standard Schema, so the temp config needs no imports.
  const OWNER_SCHEMA = `const owner = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        typeof value === "string"
          ? { value }
          : { issues: [{ message: "must be a string" }] },
    },
  };`;

  it("accepts frontmatter.extend schemas via the ~standard contract", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default { frontmatter: { extend: { owner } } };`
    );

    const result = await loadConfig(dir);
    expect(Object.keys(result.config.frontmatter.extend)).toStrictEqual([
      "owner",
    ]);
  });

  it("rejects a frontmatter.extend value that is not a schema", async () => {
    const dir = await makeDir(
      'export default { frontmatter: { extend: { owner: "string" } } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("Standard Schema");
  });

  it("rejects redeclaring a built-in frontmatter field via extend", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default { frontmatter: { extend: { title: owner } } };`
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("built-in frontmatter field");
  });

  it("accepts per-type frontmatter schemas under content.types", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default { content: { types: { rfc: { frontmatter: { owner } } } } };`
    );

    const result = await loadConfig(dir);
    expect(
      Object.keys(result.config.content.types.rfc?.frontmatter ?? {})
    ).toStrictEqual(["owner"]);
  });

  it("rejects redeclaring a built-in frontmatter field via content.types", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default { content: { types: { rfc: { frontmatter: { title: owner } } } } };`
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("built-in frontmatter field");
  });

  it("accepts facets naming declared per-type or site-wide keys", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default {
  content: { types: { rfc: { facets: ["status", "owner"], frontmatter: { status: owner } } } },
  frontmatter: { extend: { owner } },
};`
    );

    const result = await loadConfig(dir);
    expect(result.config.content.types.rfc?.facets).toStrictEqual([
      "status",
      "owner",
    ]);
  });

  it("rejects a facet that is not a declared custom key", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default { content: { types: { rfc: { facets: ["status"], frontmatter: { owner } } } } };`
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain(
      "not a declared custom frontmatter key"
    );
  });

  it("rejects a key declared in both frontmatter.extend and a content type", async () => {
    const dir = await makeDir(
      `${OWNER_SCHEMA}
export default {
  content: { types: { rfc: { frontmatter: { owner } } } },
  frontmatter: { extend: { owner } },
};`
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain(
      "already declared in frontmatter.extend"
    );
  });

  it("throws a BlumeError when the config module fails to load", async () => {
    const dir = await makeDir('throw new Error("boom");');
    const error = await loadError(dir);
    expect(error).toBeInstanceOf(BlumeError);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_LOAD_FAILED");
  });

  it("enables OG images by default once deployment.site is set", async () => {
    const dir = await makeDir(
      'export default { deployment: { site: "https://example.com" } };'
    );

    const result = await loadConfig(dir);
    expect(result.config.seo.og.enabled).toBe(true);
  });

  it("leaves OG images off by default without deployment.site", async () => {
    const result = await loadConfig(await makeDir());
    expect(result.config.seo.og.enabled).toBe(false);
  });

  it("falls back to the dev server URL for deployment.site (dev only)", async () => {
    const dir = await makeDir();

    const result = await loadConfig(dir, {
      devServerUrl: "http://localhost:4321",
    });

    expect(result.config.deployment.options.site).toBe("http://localhost:4321");
    // The localhost fallback is a known site URL, so OG turns on with it.
    expect(result.config.seo.og.enabled).toBe(true);
    // No fallback (the build path) leaves the site unset.
    const built = await loadConfig(dir);
    expect(built.config.deployment.options.site).toBeUndefined();
  });

  it("honors an explicit seo.og.enabled over the site-based default", async () => {
    const offDir = await makeDir(
      'export default { deployment: { site: "https://example.com" }, seo: { og: { enabled: false } } };'
    );

    const off = await loadConfig(offDir);
    expect(off.config.seo.og.enabled).toBe(false);

    const onDir = await makeDir(
      "export default { seo: { og: { enabled: true } } };"
    );

    const on = await loadConfig(onDir);
    expect(on.config.seo.og.enabled).toBe(true);
  });
});

/**
 * A config module that deletes its own file as it runs, as a checkout or a
 * delete can between the load and the read that locates its issues.
 */
const vanishing = async (config: string) => {
  const dir = await makeDir();
  const file = join(dir, "blume.config.ts");
  await writeFile(
    file,
    `import { unlinkSync } from "node:fs";\nunlinkSync(${JSON.stringify(file)});\nexport default ${config};\n`
  );

  return { dir, file };
};

describe("a config file removed while it loads", () => {
  it("still warns about a color that isn't a CSS color, without a line", async () => {
    const { dir, file } = await vanishing(
      '{ theme: { accent: "deep purple" } }'
    );

    const { diagnostics } = await loadConfig(dir);
    expect(diagnostics).toStrictEqual([
      expect.objectContaining({
        code: "BLUME_THEME_COLOR_INVALID",
        file,
        line: undefined,
        schemaPath: "theme.accent",
        severity: "warning",
      }),
    ]);
  });

  it("still reports an invalid config, without a line", async () => {
    const { dir, file } = await vanishing("{ title: 123 }");
    const error = await loadError(dir);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect(error.diagnostic).toMatchObject({
      code: "BLUME_CONFIG_INVALID",
      file,
      schemaPath: "title",
    });
    expect(error.diagnostic.line).toBeUndefined();
  });
});

// The adapters from `blume/analytics` return exactly these descriptors; the
// fixtures inline them because a tmp-dir config can't resolve the package.
const descriptor = (kind: string, options: string): string =>
  `{ kind: "${kind}", options: ${options}, requiredSecrets: [], runtimeDeps: [] }`;

describe("reference config", () => {
  it("accepts an inline adapter descriptor and resolves its options", async () => {
    // The `blume/reference` factories return exactly this descriptor; the
    // fixture inlines it because a tmp-dir config can't resolve the package.
    const dir = await makeDir(
      'export default { reference: [{ kind: "openapi", options: { spec: "./openapi.json", route: "/api" }, requiredSecrets: [], runtimeDeps: [] }] };'
    );

    const result = await loadConfig(dir);
    expect(result.config.reference.map((adapter) => adapter.kind)).toEqual([
      "openapi",
    ]);
    expect(result.config.reference[0]?.options).toMatchObject({
      route: "/api",
      sources: [{ spec: "./openapi.json" }],
    });
  });

  it("rejects the 1.x openapi/asyncapi/graphql blocks with a hint", async () => {
    const dir = await makeDir(
      'export default { asyncapi: { enabled: true, spec: "./asyncapi.yaml" }, openapi: { enabled: true, spec: "./openapi.json" } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("`asyncapi`, `openapi`");
    expect(error.diagnostic.message).toContain('"blume/reference"');
  });

  it("reports the 1.x blocks beside every other issue, each at its own line", async () => {
    // A `theme` without `fonts` used to fail the pre-schema probe and drop the
    // hint; now the hint rides in the schema with the rest.
    const dir = await makeDir(`export default {
  theme: { radius: "md" },
  lastModified: true,
  openapi: { enabled: true, spec: "./openapi.json" },
};
`);

    const error = await loadError(dir);
    expect(error).toBeInstanceOf(ConfigValidationError);
    // SAFETY: asserted to be a ConfigValidationError on the line above.
    const { issues } = error as ConfigValidationError;
    expect(issues.map((issue) => issue.line)).toEqual([4, 3]);
    expect(issues[0]?.message).toContain("replaced by `reference`");
    expect(issues[0]?.column).toBe(3);
    expect(issues[1]?.message).toContain('`true` became "git"');
    // The printed diagnostic folds both, the hint first.
    expect(error.diagnostic.line).toBe(4);
    expect(error.diagnostic.message).toContain("1 more config issue(s):");
    expect(error.diagnostic.message).toContain('`true` became "git"');
  });

  it("locates a removed nested key at its own line", async () => {
    const dir = await makeDir(`export default {
  ai: {
    assistant: { enabled: true },
    llmsTxt: true,
  },
};
`);

    const error = await loadError(dir);
    expect(error.diagnostic.message).toContain(
      "ai.llmsTxt moved to agents.llmsTxt."
    );
    expect(error.diagnostic.line).toBe(4);
  });

  it("keeps the schema's own wording for any other unrecognized key", async () => {
    const dir = await makeDir('export default { colour: "teal" };');
    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain("Unrecognized key");
    expect(error.diagnostic.message).not.toContain("blume/reference");
  });
});

describe("analytics config", () => {
  it("accepts vercel, posthog, and script adapters together, in order", async () => {
    const dir = await makeDir(
      `export default { analytics: [${descriptor("vercel", "{}")}, ${descriptor("posthog", '{ key: "phc_test" }')}, ${descriptor("script", '{ src: "https://plausible.io/js/script.js", strategy: "defer", attributes: { "data-domain": "example.com" } }')}] };`
    );

    const result = await loadConfig(dir);
    expect(result.config.analytics.map((adapter) => adapter.kind)).toEqual([
      "vercel",
      "posthog",
      "script",
    ]);
    expect(result.config.analytics[1]?.options).toEqual({ key: "phc_test" });
    expect(result.config.analytics[2]?.options).toMatchObject({
      src: "https://plausible.io/js/script.js",
    });
  });

  it("defaults to no adapters", async () => {
    const dir = await makeDir("export default {};");
    const result = await loadConfig(dir);
    expect(result.config.analytics).toEqual([]);
  });

  it("accepts a cloudflare web analytics token", async () => {
    const dir = await makeDir(
      `export default { analytics: [${descriptor("cloudflare", '{ token: "0123456789abcdef" }')}] };`
    );

    const result = await loadConfig(dir);
    expect(result.config.analytics[0]?.options).toEqual({
      token: "0123456789abcdef",
    });
  });

  it("rejects an empty cloudflare web analytics token", async () => {
    const dir = await makeDir(
      `export default { analytics: [${descriptor("cloudflare", '{ token: "" }')}] };`
    );

    const error = await loadError(dir);
    expect(error).toBeInstanceOf(BlumeError);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("rejects the pre-adapter object form with a hint", async () => {
    const dir = await makeDir(
      'export default { analytics: { vercel: true, posthog: { key: "phc_test" } } };'
    );

    const error = await loadError(dir);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
    expect(error.diagnostic.message).toContain('"blume/analytics"');
  });

  it("rejects a script with both src and content", async () => {
    const dir = await makeDir(
      `export default { analytics: [${descriptor("script", '{ src: "https://x.test/a.js", content: "noop()" }')}] };`
    );

    const error = await loadError(dir);
    expect(error).toBeInstanceOf(BlumeError);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });

  it("rejects a script with neither src nor content", async () => {
    const dir = await makeDir(
      `export default { analytics: [${descriptor("script", '{ strategy: "defer" }')}] };`
    );

    const error = await loadError(dir);
    expect(error).toBeInstanceOf(BlumeError);
    expect(error.diagnostic.code).toBe("BLUME_CONFIG_INVALID");
  });
});
