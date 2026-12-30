import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { dirname, isAbsolute, join, relative } from "pathe";

import type { AskRetrievalOptions } from "../ai/ask-context.ts";
import { ASK_MAX_MESSAGES, ASK_MAX_MESSAGES_CHARS } from "../ai/ask-limits.ts";
import type { AskBackend } from "../ai/ask.ts";
import { buildHomeLinkHeader } from "../ai/link-headers.ts";
import type { CaptchaAdapter } from "../captcha/schema.ts";
import { CONSENT_CLIENT_MODULES } from "../consent/clients.ts";
import { normalizeBasePath } from "../core/base-path.ts";
import { TOC_HIDDEN_KEY, TOC_TEXT_KEY } from "../core/heading-markers.ts";
import {
  compileEveryRedirect,
  isPatternPath,
} from "../core/redirect-patterns.ts";
import type { CompiledRedirect } from "../core/redirect-patterns.ts";
import type { ResolvedConfig } from "../core/schema.ts";
import { resolveDocsCollection } from "../core/sources/collection.ts";
import { BLUME_IGNORE_DIRS } from "../core/sources/watch.ts";
import { trimChar } from "../core/trim.ts";
import type { ProjectContext } from "../core/types.ts";
import { hasVariables } from "../core/variables.ts";
import { getBlumeVersion } from "../core/version.ts";
import { deployPassthrough } from "../deploy/adapters/types.ts";
import { SVG_ASSET_HEADERS } from "../deploy/headers.ts";
import { deployPlatform } from "../deploy/platforms/index.ts";
import { adapterRoot, distDir } from "../deploy/platforms/paths.ts";
import {
  applyBaseToAstroRedirects,
  isPageIndexFile,
  withMirrorRedirects,
} from "../deploy/redirects.ts";
import { API_RAIL_KEY } from "../markdown/api-rail.ts";
import { FAQ_KEY } from "../markdown/faq.ts";
import { TITLE_ID_KEY } from "../markdown/title-heading.ts";
import { VIEWS_KEY } from "../markdown/views.ts";
import type { OgCache } from "../og/cache.ts";
import type { OgFont, OgFontFamilies, OgGoogleFont } from "../og/card.ts";
import { RATE_LIMIT_BINDING } from "../ratelimit/cloudflare.ts";
import type { RateLimitAdapter } from "../ratelimit/schema.ts";
import type { MixedbreadOptions } from "../search/adapters/mixedbread.ts";
import type {
  ResolvedSearchAdapter,
  SearchAdapterKind,
} from "../search/adapters/registry.ts";
import type { SourcePage } from "../search/source-pages.ts";
import { buildFontEntries, fontLocaleCodes } from "../theme/fonts.ts";
import { importSpecifier, wrapperPropsType } from "./component-slots.ts";
import type { ExampleSpec } from "./examples.ts";
import type { BlumeIntegrationOptions, BlumePageRoute } from "./integration.ts";
import type { OgCustomRoute } from "./pages.ts";
import { RUNTIME_MODULE_FILES } from "./runtime-modules.ts";

const WORKSPACE_MARKERS = [
  ".git",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
];

/** True when the package.json at this path declares a `workspaces` field. */
const hasWorkspacesField = (pkgPath: string): boolean => {
  if (!existsSync(pkgPath)) {
    return false;
  }

  try {
    // SAFETY: parsed from the user's own package.json; only the presence of a
    // `workspaces` field is read, so this loose shape is all the cast claims.
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      workspaces?: unknown;
    };

    return pkg.workspaces !== undefined;
  } catch {
    return false;
  }
};

/** True when a directory looks like a workspace/monorepo root. */
const hasWorkspaceMarker = (dir: string): boolean =>
  hasWorkspacesField(join(dir, "package.json")) ||
  WORKSPACE_MARKERS.some((marker) => existsSync(join(dir, marker)));

/**
 * Walk up from the project root to the workspace/monorepo root so Vite's
 * `fs.allow` can reach hoisted dependencies — e.g. KaTeX fonts that resolve to
 * a monorepo root `node_modules` outside the project directory. Falls back to
 * the project root when no workspace markers are found.
 */
const findWorkspaceRoot = (start: string): string => {
  let dir = start;

  for (;;) {
    if (hasWorkspaceMarker(dir)) {
      return dir;
    }

    const parent = dirname(dir);

    if (parent === dir) {
      return start;
    }

    dir = parent;
  }
};

/**
 * The `adapter:` entry of the generated config plus the import that backs it,
 * for a server build. The platform (see `deploy/platforms/*`) names the
 * `@astrojs/*` package and Blume's own constructor options; the descriptor's
 * passthrough options are spread over those, verbatim, so anything the
 * adapter was given reaches the real adapter. A platform that resolves its
 * output against Astro's root is handed the project root instead of the
 * hidden runtime (`withAdapterRoot`).
 */
interface AstroAdapterRender {
  /** Extra top-level `defineConfig` entries the adapter needs. */
  configEntries: string;
  importLine: string;
  /** The `adapter:` entry, or empty for a static build. */
  option: string;
}

const renderAstroAdapter = (
  deployment: ResolvedConfig["deployment"],
  context: ProjectContext,
  ejected: boolean
): AstroAdapterRender => {
  const platform = deployPlatform(deployment);

  if (deployment.options.output !== "server" || !platform.astro) {
    return { configEntries: "", importLine: "", option: "" };
  }

  const { astro } = platform;

  const args = {
    ...astro.options(context),
    ...deployPassthrough(deployment.options, astro.configOptions),
  };

  const argsLiteral = Object.keys(args).length > 0 ? JSON.stringify(args) : "";
  const construct = `adapter(${argsLiteral})`;

  // An ejected app's Astro root is the project root already, so its adapter
  // needs no redirect (and the config no machine-specific path).
  const expression =
    platform.hiddenRuntime.showProjectRoot && !ejected
      ? `withAdapterRoot(${construct}, ${JSON.stringify(adapterRoot(context))})`
      : construct;

  return {
    configEntries: Object.entries(astro.config(deployment.options))
      .map(([key, value]) => `\n  ${key}: ${JSON.stringify(value)},`)
      .join(""),
    importLine: `import adapter from "${astro.package}";\n`,
    option: `\n  adapter: ${expression},`,
  };
};

/**
 * A font weight as Astro's Fonts API spells it: a variable range is
 * `"100 900"` there, where Blume's config (and Takumi's Google Fonts helper,
 * which the OG cards use) write `"100..900"`. Astro treats the dotted form as
 * an unknown discrete weight and loads nothing for it.
 */
const astroFontWeights = (weights: (number | string)[]): string =>
  JSON.stringify(weights).replaceAll(
    /(?<min>\d+)\.\.(?<max>\d+)/gu,
    "$<min> $<max>"
  );

/** The named imports the generated config pulls from `astro/config`. */
const astroConfigImportLine = (options: { hasFonts: boolean }): string => {
  const names = ["defineConfig"];

  if (options.hasFonts) {
    names.push("fontProviders");
  }

  return `import { ${names.join(", ")} } from "astro/config";`;
};

/**
 * Integration packages the generated runtime imports. Declaring them in
 * `.blume/package.json` lets Astro's framework-package crawl discover and bundle
 * them — notably the React renderer's server entry, which imports the
 * `astro:react:opts` virtual module and must not be externalized (this applies
 * across the `ssr`, `prerender`, and `client` Vite environments).
 */
export const runtimeDependencies = (options: {
  config: ResolvedConfig;
  needsReact: boolean;
  needsVue?: boolean;
  needsSvelte?: boolean;
}): string[] => {
  const { config, needsReact, needsSvelte, needsVue } = options;
  const deps = ["@astrojs/mdx"];

  if (needsReact) {
    deps.push("@astrojs/react");
  }

  if (needsVue) {
    deps.push("@astrojs/vue");
  }

  if (needsSvelte) {
    deps.push("@astrojs/svelte");
  }

  // Each reference adapter declares what it needs: Blume's own renderer
  // parses at generate time and needs nothing, while `scalar()` declares
  // `@scalar/astro` so the framework crawl bundles the embed (two Scalar
  // adapters declare it twice, hence the set). Only the configured
  // search adapter's SDK is declared, so a project pulls in (and the user
  // installs) exactly the backend it uses — nothing more. Each analytics
  // adapter declares what it needs the same way; the built-ins need nothing
  // beyond Blume's own deps, so their share is usually empty.
  deps.push(
    ...new Set(config.reference.flatMap((adapter) => adapter.runtimeDeps)),
    ...config.search.provider.runtimeDeps,
    ...config.analytics.flatMap((adapter) => adapter.runtimeDeps),
    ...(config.consent?.runtimeDeps ?? [])
  );

  // Each content source adapter declares the SDK its fetch imports (Notion,
  // Sanity); the descriptor is the one place that knows.
  for (const source of config.content.sources) {
    for (const dep of source.runtimeDeps) {
      if (!deps.includes(dep)) {
        deps.push(dep);
      }
    }
  }

  // The assistant's provider SDK, as its adapter declares it (the gateway needs
  // nothing beyond core `ai`, so it declares none).
  if (config.ai.assistant?.enabled && !config.ai.assistant.endpoint) {
    deps.push(...config.ai.assistant.provider.runtimeDeps);
  }

  // The deployment adapter's `@astrojs/*` package, for a server build; the
  // descriptor declares it (and nothing for a static build).
  deps.push(...config.deployment.runtimeDeps);

  return deps;
};

/** Generate `.blume/astro.config.mjs`. */
/**
 * Render project tsconfig path aliases as `vite.resolve.alias` object entries.
 * Longest find first, so a more specific prefix (`@components`) is matched
 * before a broader one (`@`); these follow Blume's `blume:*` aliases, which
 * never overlap with a project's.
 */
/**
 * Blume's render-time dependencies, forced external on the build's SSR and
 * static-prerender Vite environments.
 *
 * Two reasons a dep lands here:
 *   - `takumi-js` (OG image rendering) loads `@takumi-rs/core`, a native NAPI
 *     addon that finds its platform-specific `.node` binding via
 *     `createRequire(import.meta.url)`. Bundling it relocates `import.meta.url`
 *     and breaks the binding lookup ("Cannot find native binding") on other
 *     platforms (e.g. the Linux CI runner), so it must resolve from
 *     `node_modules` at runtime instead. The prerender env matches these by
 *     exact specifier, so every entry point Blume imports has to be listed:
 *     the bare `takumi-js` (render) plus `takumi-js/helpers` (the `googleFonts`
 *     OG-font loader). The `@takumi-rs/*` packages are listed too so the native
 *     backend is never pulled into a chunk down any transitive path.
 *   - The rest are pure-JS packages kept external so an isolated linker (Bun's
 *     `isolated` mode, pnpm) doesn't bundle their symlinked store copies. When
 *     Vite bundles such a package but leaves its own `node_modules` child
 *     external, that child surfaces as an unresolvable bare import in the
 *     prerender chunk (e.g. `batchwork` via `@astrojs/markdown-satteri`). Kept
 *     external, each package's transitive imports resolve relative to its real
 *     store location — reachable through the `node_modules` junction {@link
 *     prerenderDepsPlugin} drops beside the prerender bundle.
 *
 * Astro 7 configures externalization per Vite environment, so this must be
 * applied to both `prerender` (static) and `ssr` (server) — a top-level
 * `ssr.external` only reaches the latter.
 */
const RENDER_EXTERNAL_DEPS = [
  "@astrojs/markdown-satteri",
  "@pierre/diffs",
  "@shikijs/transformers",
  "@takumi-rs/core",
  "@takumi-rs/helpers",
  "@takumi-rs/wasm",
  "github-slugger",
  "katex",
  "shiki",
  "simple-icons",
  "takumi-js",
  "takumi-js/helpers",
  "zod",
];

const renderUserAliases = (
  aliases: Record<string, string> | undefined
): string =>
  Object.entries(aliases ?? {})
    .toSorted(([a], [b]) => b.length - a.length)
    .map(
      ([find, replacement]) =>
        `\n        ${JSON.stringify(find)}: ${JSON.stringify(replacement)},`
    )
    .join("");

/**
 * Excludes the hidden runtime's pre-bundled dep cache from @vitejs/plugin-react.
 * Astro's react() already excludes `/node_modules/`, which covers Vite's
 * default `node_modules/.vite` cache, but the hidden runtime relocates that
 * cache to `<runtime>/.cache/vite` (see `cacheOptions`). Without this the React
 * Compiler re-transforms every optimized dep chunk served from there — a 500KB+
 * vendor bundle per chunk, re-done on each re-optimization.
 */
const REACT_EXCLUDE = String.raw`exclude: [/\/\.cache\/vite\//]`;

/**
 * The `cacheDir` entries for the generated config's top level and its `vite`
 * block. The hidden runtime's `node_modules` is a junction into Blume's own
 * package directory, and Astro (`node_modules/.astro`: the content data store,
 * the fonts cache) and Vite (`node_modules/.vite`: pre-bundled deps) both
 * default their caches under the project's `node_modules`. Two Blume projects
 * that resolve the same package (a monorepo building docs and a sandbox in
 * parallel) would therefore share one data store, and each build would serve
 * the other's content — or 404 on entries the other cleared. Keep every cache
 * inside the runtime dir instead. An ejected project (`generatedModulesDir`
 * set) has real `node_modules`, so it keeps the defaults.
 */
const runtimeCacheOptions = (
  context: ProjectContext,
  generatedModulesDir: string | undefined
) => {
  if (generatedModulesDir !== undefined) {
    return { astro: "", vite: "" };
  }

  return {
    astro: `
  cacheDir: ${JSON.stringify(`${context.outDir}/.cache/astro`)},`,
    vite: `
    cacheDir: ${JSON.stringify(`${context.outDir}/.cache/vite`)},`,
  };
};

/**
 * The `react()` integration call. `compiler` turns on @astrojs/react's React
 * Compiler, which runs on `oxc-transform-react` and targets the installed
 * React major; false/absent (compiler off or unresolvable) leaves it out. Both
 * variants carry the pre-bundle exclude above.
 */
const reactIntegration = (compiler: boolean | undefined): string =>
  compiler
    ? `react({ compiler: true, ${REACT_EXCLUDE} })`
    : `react({ ${REACT_EXCLUDE} })`;

interface IntegrationBridgeOptions {
  /** Config path relative to the generated Astro config. */
  configFile: string;
  /** SHA-256 used to invalidate Astro's generated config. */
  sourceHash?: string;
}

const renderIntegrationBridge = (
  bridge: IntegrationBridgeOptions | undefined
) => {
  if (!bridge) {
    return {
      configSourceMarker: "",
      userConfigImports: "",
      userConfigSetup: "",
      userIntegrationSpread: "",
    };
  }

  return {
    configSourceMarker: bridge.sourceHash
      ? `// Blume config source SHA-256: ${bridge.sourceHash}\n`
      : "",
    userConfigImports: `import { dirname, resolve } from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { createModuleLoader } from "blume/core/load-module.ts";\n`,
    userConfigSetup: `const loadBlumeConfig = createModuleLoader();\nconst blumeConfig = await loadBlumeConfig(resolve(dirname(fileURLToPath(import.meta.url)), ${JSON.stringify(
      bridge.configFile
    )}));\n\n`,
    userIntegrationSpread: ", ...(blumeConfig?.integrations ?? [])",
  };
};

/**
 * The generated config's `image` block. Remote images are only optimized when
 * their host is authorized; local (relative-path) images need no
 * configuration. Emitted only when set, so the generated config stays minimal.
 */
const renderImageOption = (config: ResolvedConfig): string =>
  config.image.domains.length > 0 || config.image.remotePatterns.length > 0
    ? `\n  image: ${JSON.stringify(config.image)},`
    : "";

/** What `resolveOptimizeDeps` feeds the generated `optimizeDeps` block. */
interface OptimizeDepsConfig {
  optimizeDepsEntries: string[];
  optimizeDepsInclude: string[];
}

/**
 * Startup-scan entry points and forced includes for the dev dep optimizer:
 * the Vite root is the generated runtime, so user pages, convention islands,
 * and alias-reachable components all live outside it and are otherwise only
 * crawled when first requested. The compiler runtime rides the include list
 * because the compiler injects its import and no source scan can see it. The
 * compiler plugin in `@vitejs/plugin-react` lists it too; Blume keeps it
 * explicit so the guard doesn't hinge on that plugin's internals. See the
 * optimizeDeps comment in the generated config for the failure this prevents.
 */
/**
 * The client-side libraries a site needs, decided at generation time. A
 * feature no page uses is left out of the module graph entirely (see
 * {@link featuresTemplate}), so its library never enters the client bundle —
 * Pele alone is about 730 kB (every diagram type) and most of the build's
 * client-bundle memory for a docs site.
 */
export interface ClientFeatures {
  /** `export.epub` is on: the EPUB generator's browser bundle is needed. */
  epub: boolean;
  /** Some page has a mermaid fence: the diagram element is needed. */
  mermaid: boolean;
}

/** Every feature on: what a checkout that predates the detection shipped. */
const ALL_CLIENT_FEATURES: ClientFeatures = { epub: true, mermaid: true };

/**
 * The npm module each browser-queried search adapter's client imports (see
 * `components/layout/search/`). The `<Search>` dialog lazy-imports that client
 * on first open, after the dev dep optimizer's startup run, so the first
 * search of a fresh `blume dev` session discovered the library, re-ran the
 * optimizer, and reloaded the page. Pagefind loads its script from the build
 * output and Mixedbread queries through the server, so neither has one.
 */
const SEARCH_CLIENT_DEPS: Partial<Record<SearchAdapterKind, string>> = {
  algolia: "algoliasearch/lite",
  flexsearch: "flexsearch",
  orama: "@orama/orama",
  "orama-cloud": "@oramacloud/client",
  typesense: "typesense",
};

const resolveOptimizeDeps = (options: {
  aliases: Record<string, string> | undefined;
  context: ProjectContext;
  features: ClientFeatures;
  needsReact: boolean;
  reactCompiler: boolean | undefined;
  searchKind: SearchAdapterKind;
}): OptimizeDepsConfig => {
  const { context, features } = options;
  const searchDep = SEARCH_CLIENT_DEPS[options.searchKind];

  const optimizeDepsEntries = [
    ...(context.pagesRoot ? [`${context.pagesRoot}/**/*.astro`] : []),
    `${context.root}/islands/**/*.{jsx,svelte,tsx,vue}`,
    ...[...new Set(Object.values(options.aliases ?? {}))]
      .toSorted()
      .map((dir) => `${dir}/**/*.{astro,jsx,svelte,tsx,vue}`),
  ];

  const optimizeDepsInclude = [
    // Only the libraries the site's features actually import: pre-bundling
    // Pele costs the dev server time at startup for nothing otherwise.
    ...(features.mermaid ? ["blume > pele"] : []),
    ...(features.epub ? ["blume > epub-gen-memory/bundle"] : []),
    // Only the configured search adapter's client library.
    ...(searchDep ? [`blume > ${searchDep}`] : []),
    // Astro's own client-router/prefetch virtual modules are deliberately NOT
    // forced in here: they read Vite `define`-injected constants
    // (__PREFETCH_PREFETCH_ALL__ and friends) that a pre-bundled copy loses,
    // throwing ReferenceError on every page. Astro manages their optimization
    // itself, without a mid-session reload.
    ...(options.needsReact && options.reactCompiler
      ? ["react/compiler-runtime"]
      : []),
  ];

  return { optimizeDepsEntries, optimizeDepsInclude };
};

/**
 * A path the generated config hands Vite or a plugin. The ejected config
 * resolves it against the config file itself when it loads, so the project
 * builds from any checkout and working directory, and Vite gets the absolute
 * alias target it expects (it warns on every relative one). The hidden
 * runtime's paths are absolute already.
 */
const configPath = (path: string, ejected: boolean): string =>
  ejected
    ? `fileURLToPath(new URL(${JSON.stringify(path)}, import.meta.url))`
    : JSON.stringify(path);

/**
 * The first line of an ejected `astro.config.mjs`, which also marks the
 * project as ejected for the CLI (`blume dev`/`build` step aside, and a second
 * `blume eject` refuses to overwrite the app).
 */
export const EJECTED_CONFIG_HEADER =
  "// Written by `blume eject`. This is your Astro config now: edit it freely.";

/**
 * The generated config's first line. The hidden runtime's config is rewritten
 * on every run; an ejected one belongs to the project from then on.
 */
const astroConfigHeader = (ejected: boolean): string =>
  ejected
    ? EJECTED_CONFIG_HEADER
    : "// Generated by Blume. Do not edit; this file is recreated on each run.";

/**
 * The client build's chunk-size warning threshold (kB) on a site with diagrams.
 * Pele ships as one ~730 kB chunk (every diagram type, no runtime
 * dependencies), which the `blume:features` loader fetches only on a page with
 * a diagram — so Vite's default 500 kB warning fired on every such build
 * without anything to fix. A chunk past this still warns.
 */
const DIAGRAM_CHUNK_LIMIT = "\n      chunkSizeWarningLimit: 1024,";

/**
 * Rolldown's log hook for the build. Astro's content-assets plugin opens each
 * page's `?astroPropagatedAssets` module with a `"use astro:head-inject"`
 * directive that nothing reads once bundled (head propagation rides on the
 * module's `__astroPropagation` export), and Rolldown 1.2.10+ warns about it
 * in nine lines per page, on every build. That one warning is dropped; every
 * other log goes to Vite's default handler.
 */
const ROLLDOWN_ON_LOG = `onLog(level, log, handler) {
          if (log.code === "MODULE_LEVEL_DIRECTIVE" && String(log.message).includes("use astro:head-inject")) {
            return;
          }
          handler(level, log);
        }`;

/**
 * How the generated config reaches the runtime data modules (`blume:data`,
 * the search index, …): served from memory by `runtimeModulesPlugin` in the
 * hidden runtime, or aliased to JSON files under `generatedModulesDir` for an
 * ejected project, which has no CLI to publish them (see `runtime-modules.ts`).
 */
interface RuntimeModuleWiring {
  /** `resolve.alias` entries (one per module), empty in the in-memory form. */
  aliasLines: string;
  /** Extra `blume/astro` imports the wiring needs. */
  imports: string[];
  /** Leading `vite.plugins` entry, empty in the file-alias form. */
  pluginEntry: string;
}

const renderRuntimeModuleWiring = (
  generatedModulesDir: string | undefined
): RuntimeModuleWiring => {
  if (generatedModulesDir === undefined) {
    return {
      aliasLines: "",
      imports: ["runtimeModulesPlugin"],
      pluginEntry: "runtimeModulesPlugin(), ",
    };
  }

  const aliasLines = [...RUNTIME_MODULE_FILES]
    .map(
      ([id, file]) =>
        `\n        ${JSON.stringify(id)}: ${configPath(`${generatedModulesDir}/${file}`, true)},`
    )
    .join("");

  return { aliasLines, imports: [], pluginEntry: "" };
};

/**
 * The options baked into the generated config's `blumeIntegration(...)` call.
 * The hidden runtime gets the content routes and homepage `Link` header from
 * the CLI in memory (`publishDevNegotiation`, republished on every
 * regeneration), so a content-route change never rewrites the config — Astro
 * restarts the dev server in place on a config change — and its scanned
 * project from `blume build` for the deploy artifacts. An ejected project has
 * no CLI, so the negotiation inputs are baked in and `astro:build:done` scans
 * the project root (the Astro root, after eject) for the artifacts.
 */
const blumeIntegrationOptions = (options: {
  config: ResolvedConfig;
  contentRoutes: string[];
  ejected: boolean;
  pages: BlumePageRoute[];
  redirects: CompiledRedirect[];
}): BlumeIntegrationOptions => {
  const shared: BlumeIntegrationOptions = {
    licenseInventory: options.config.licenseInventory,
    pages: options.pages,
    poweredBy: options.config.poweredBy,
  };

  if (options.redirects.length > 0) {
    shared.redirects = options.redirects;
  }

  return options.ejected
    ? {
        ...shared,
        buildArtifactsRoot: ".",
        contentRoutes: options.contentRoutes,
        homeLinkHeader:
          buildHomeLinkHeader(options.config, options.contentRoutes, "dev") ??
          undefined,
      }
    : shared;
};

export const astroConfigTemplate = (options: {
  context: ProjectContext;
  config: ResolvedConfig;
  needsReact: boolean;
  needsVue?: boolean;
  needsSvelte?: boolean;
  pages: BlumePageRoute[];
  contentRoutes: string[];
  /** The generated Ask trigger (`blume:ask`); renders nothing when Ask is off. */
  askPath: string;
  examplesPath: string;
  /** The example-preview Tailwind entry (`blume:examples-theme`). */
  examplesThemePath: string;
  themePath: string;
  /** The configured consent adapter's browser module (`blume:consent-client`). */
  consentClientPath: string;
  searchClientPath: string;
  /** The generated client-feature loaders (`blume:features`). */
  featuresPath: string;
  /** Which client features the site uses; every feature on when omitted. */
  features?: ClientFeatures;
  /**
   * Where the runtime data modules (`blume:data`, the search index, …) live as
   * JSON files, for a project with no CLI to publish them in memory (eject):
   * each id is aliased to its file under this directory. Absent, the modules
   * are served from memory by `runtimeModulesPlugin` — the hidden runtime.
   */
  generatedModulesDir?: string;
  /**
   * Turn on the React Compiler (the caller checked that `oxc-transform-react`
   * resolves); false/absent emits `react()` without it.
   */
  reactCompiler?: boolean;
  /** Project tsconfig path aliases (`find` -> absolute dir), e.g. `@` -> src. */
  aliases?: Record<string, string>;
  /**
   * The docs collection's content root; bounds `<include>` resolution in the
   * processors and locates the include graph for dev-server invalidation.
   */
  contentRoot?: string;
  /** Bridge used to load configured integrations without serializing them. */
  integrationBridge?: IntegrationBridgeOptions;
}): string => {
  const { context, config, needsReact, pages, themePath } = options;

  const { astro: cacheOptions, vite: viteCacheOption } = runtimeCacheOptions(
    context,
    options.generatedModulesDir
  );

  const {
    askPath,
    consentClientPath,
    contentRoutes,
    examplesPath,
    examplesThemePath,
    features = ALL_CLIENT_FEATURES,
    featuresPath,
    generatedModulesDir,
    needsSvelte,
    needsVue,
    searchClientPath,
  } = options;

  const ejected = generatedModulesDir !== undefined;

  const {
    aliasLines: runtimeModuleAliasLines,
    imports: runtimeModuleImports,
    pluginEntry: runtimeModulesPluginEntry,
  } = renderRuntimeModuleWiring(generatedModulesDir);

  const { deployment } = config;
  const userAliasLines = renderUserAliases(options.aliases);

  // The project root plus the workspace root, so hoisted dependencies (e.g.
  // KaTeX fonts under a monorepo's root node_modules) stay servable in dev.
  const fsAllow = [...new Set([findWorkspaceRoot(context.root), context.root])];

  const { optimizeDepsEntries, optimizeDepsInclude } = resolveOptimizeDeps({
    aliases: options.aliases,
    context,
    features,
    needsReact,
    reactCompiler: options.reactCompiler,
    searchKind: config.search.provider.kind,
  });

  const {
    configEntries: adapterConfigEntries,
    importLine: adapterImport,
    option: adapterOption,
  } = renderAstroAdapter(deployment, context, ejected);

  const siteOption = deployment.options.site
    ? `\n  site: ${JSON.stringify(deployment.options.site)},`
    : "";

  const baseOption = deployment.options.base
    ? `\n  base: ${JSON.stringify(deployment.options.base)},`
    : "";

  const imageOption = renderImageOption(config);

  // Astro's native i18n resolves `Astro.currentLocale` from the URL, which the
  // document shells fall back to for `<html lang>`/`dir` on pages the content
  // catch-all doesn't drive (custom pages, the 404, the reference shell).
  // Blume owns getStaticPaths and materializes fallback routes in the manifest,
  // so we deliberately omit Astro's `fallback` to keep one source of routing.
  const i18nOption = config.i18n
    ? `\n  i18n: ${JSON.stringify({
        defaultLocale: config.i18n.defaultLocale,
        locales: config.i18n.locales.map((locale) => locale.code),
        routing: {
          prefixDefaultLocale: !config.i18n.hideDefaultLocalePrefix,
        },
      })},`
    : "";

  // Base the redirect paths the same way routes are based, so a redirect lands
  // under `basePath` too. Astro layers its own `base` (deployment.base) onto
  // `from` when matching, but never onto `to` — see applyBaseToAstroRedirects.
  // A moved page's Markdown copies move with it (see withMirrorRedirects).
  const redirectPages = new Set(contentRoutes);

  const basedRedirects = withMirrorRedirects(
    applyBaseToAstroRedirects(
      config.redirects,
      config.basePath,
      deployment.options.base ?? "",
      redirectPages
    ),
    redirectPages,
    { from: "", to: normalizeBasePath(deployment.options.base) }
  );

  // Only exact redirects: Astro can't prerender a pattern's redirect pages
  // (it would need every path the pattern covers), so a pattern reaches the
  // dev server through the integration and each host through its own rules.
  // Nor one from a page's own `index.html` in a static build, where Astro
  // would write its redirect page inside the page's file (see
  // `isPageIndexFile`); the host files and the dev server still carry it.
  const staticOutput = deployment.options.output === "static";

  const exactRedirects = basedRedirects.filter(
    (redirect) =>
      !(
        isPatternPath(redirect.from) ||
        (staticOutput && isPageIndexFile(redirect.from, redirectPages))
      )
  );

  const redirectsOption =
    exactRedirects.length > 0
      ? `\n  redirects: ${JSON.stringify(
          Object.fromEntries(
            exactRedirects.map((redirect) => [
              redirect.from,
              { destination: redirect.to, status: redirect.status },
            ])
          )
        )},`
      : "";

  // Self-hosted fonts via Astro's Fonts API, derived from theme.fonts.
  // `fontProviders` is only imported when at least one font is configured.
  // Local variant sources are emitted as absolute paths (the Astro root is
  // `.blume/`, not the user's project, so root-relative paths would miss).
  // Subsets follow the configured locales (a Vietnamese site loads the
  // `vietnamese` faces) unless a family pins its own.
  const fontEntries = buildFontEntries(
    config.theme.fonts,
    fontLocaleCodes(config.i18n)
  );

  const fontsOption = fontEntries.length
    ? `\n  fonts: [${fontEntries
        .map((font) =>
          font.kind === "local"
            ? `{ provider: fontProviders.local(), name: ${JSON.stringify(
                font.name
              )}, cssVariable: ${JSON.stringify(
                font.cssVariable
              )}, fallbacks: ${JSON.stringify(
                font.fallbacks
              )}, options: { variants: ${JSON.stringify(
                font.variants.map((variant) => {
                  const face: Pick<typeof variant, "style" | "weight"> = {};

                  if (variant.weight !== undefined) {
                    face.weight = variant.weight;
                  }

                  if (variant.style !== undefined) {
                    face.style = variant.style;
                  }

                  return {
                    ...face,
                    src: [
                      isAbsolute(variant.src)
                        ? variant.src
                        : join(context.root, variant.src),
                    ],
                  };
                })
              )} } }`
            : `{ provider: fontProviders.${font.provider}(), name: ${JSON.stringify(
                font.name
              )}, cssVariable: ${JSON.stringify(
                font.cssVariable
              )}, weights: ${astroFontWeights(font.weights)}, subsets: ${JSON.stringify(
                font.subsets
              )}, fallbacks: ${JSON.stringify(font.fallbacks)} }`
        )
        .join(", ")}],`
    : "";

  const defineConfigImport = astroConfigImportLine({
    hasFonts: fontEntries.length > 0,
  });

  // Framework renderers are only wired in when an island (or the assistant, for React)
  // needs them. The core theme is Astro-first and ships no client JS.
  const reactImport = needsReact ? `import react from "@astrojs/react";\n` : "";
  const vueImport = needsVue ? `import vue from "@astrojs/vue";\n` : "";

  const svelteImport = needsSvelte
    ? `import svelte from "@astrojs/svelte";\n`
    : "";

  // Content variables in `.mdx` are replaced before the MDX compiler parses
  // the source, which reads `{{name}}` as a JavaScript expression.
  const substitutesVariables = hasVariables(config.variables);

  const variablesPluginEntry = substitutesVariables
    ? `variablesVitePlugin(${JSON.stringify(config.variables)}), `
    : "";

  const blumeImports = [
    "blumeIntegration",
    "includeHmrPlugin",
    "mdxSourceErrorsPlugin",
    "prerenderDepsPlugin",
    ...runtimeModuleImports,
    ...(adapterOption.includes("withAdapterRoot") ? ["withAdapterRoot"] : []),
    ...(substitutesVariables ? ["variablesVitePlugin"] : []),
  ];

  const blumeImport = `import { ${blumeImports.join(", ")} } from "blume/astro";\n`;

  // Twoslash runs first, before the always-on transformers, but only on fences
  // with the `twoslash` meta (explicitTrigger) — so it's opt-in per block with
  // no config flag; the TypeScript compiler only spins up when a block uses it.
  // Blume's preconfigured transformer compiles with the package's own pinned
  // classic TypeScript, so the user's project can be on any version (see
  // markdown/twoslash.ts).
  const twoslashTransformer = "blumeTwoslashTransformer(), ";

  // Content links are rewritten to their real served URL: the `deployment.base`
  // subdirectory (Astro doesn't rewrite `<a href>`) layered over the site-wide
  // `basePath` baked into routes. The layers are passed separately so a
  // hand-written `basePath` link (`/docs/x`) isn't double-prefixed (see
  // `withComposedBasePath`). The link checker validates the base-less authored
  // path against `basePath` routes separately.
  const deployBase = normalizeBasePath(deployment.options.base);

  // Both processors take the same options. An ejected app has no CLI to
  // publish the `blume:data` snapshot that relative page links resolve
  // through, so its processors read the snapshot file instead, resolved
  // against the config file like the module aliases.
  const processorLiteral = JSON.stringify({
    basePath: config.basePath,
    codeThemes: config.markdown.code.theme,
    contentRoot: options.contentRoot,
    deployBase,
    externalLinks: config.markdown.externalLinks,
    headingAnchors: config.markdown.headingAnchors,
    variables: config.variables,
  });

  const processorOptions =
    options.generatedModulesDir === undefined
      ? processorLiteral
      : `{ ...${processorLiteral}, dataFile: ${configPath(`${options.generatedModulesDir}/data.json`, true)} }`;

  const integrations = [
    `mdx({ processor: blumeMdxProcessor(${processorOptions}) })`,
  ];

  if (needsReact) {
    integrations.push(reactIntegration(options.reactCompiler));
  }

  if (needsVue) {
    integrations.push("vue()");
  }

  if (needsSvelte) {
    integrations.push("svelte()");
  }

  // Always mounted: injects user pages (a no-op when there are none) and wires
  // up dev-server `Accept: text/markdown` negotiation over the content routes,
  // plus the homepage agent-discovery `Link` header.
  integrations.push(
    `blumeIntegration(${JSON.stringify(
      blumeIntegrationOptions({
        config,
        contentRoutes,
        ejected,
        pages,
        redirects: compileEveryRedirect(basedRedirects),
      })
    )})`
  );

  const {
    configSourceMarker,
    userConfigImports,
    userConfigSetup,
    userIntegrationSpread,
  } = renderIntegrationBridge(options.integrationBridge);

  const fileUrlImport = ejected
    ? `import { fileURLToPath } from "node:url";\n`
    : "";

  return `${astroConfigHeader(ejected)}
${configSourceMarker}${userConfigImports}import { availableParallelism } from "node:os";
${fileUrlImport}${defineConfigImport}
import mdx from "@astrojs/mdx";
import tailwindcss from "@tailwindcss/vite";
import { blumeMarkdownProcessor, blumeMdxProcessor, blumeShikiTransformers, blumeTwoslashTransformer } from "blume/markdown";
${reactImport}${vueImport}${svelteImport}${blumeImport}${adapterImport}
${userConfigSetup}export default defineConfig({
  root: ${JSON.stringify(context.outDir)},
  srcDir: ${JSON.stringify(`${context.outDir}/src`)},
  outDir: ${JSON.stringify(distDir(context))},
  publicDir: ${JSON.stringify(`${context.root}/public`)},${cacheOptions}
  output: ${JSON.stringify(deployment.options.output)},${adapterOption}${adapterConfigEntries}${siteOption}${baseOption}${imageOption}${redirectsOption}${i18nOption}${fontsOption}
  integrations: [${integrations.join(", ")}${userIntegrationSpread}],
  markdown: {
    processor: blumeMarkdownProcessor(${processorOptions}),
    shikiConfig: {
      themes: {
        light: ${JSON.stringify(config.markdown.code.theme.light)},
        dark: ${JSON.stringify(config.markdown.code.theme.dark)},
      },
      defaultColor: false,
      transformers: [${twoslashTransformer}...blumeShikiTransformers(${JSON.stringify(
        { icons: config.markdown.code.icons }
      )})],
    },
  },
  devToolbar: { enabled: false },
  // One canonical URL per page: canonicals, the sitemap, and hreflang all use
  // the slashless form, so the slashed spelling is not a second address. Astro
  // applies this itself — an on-demand route redirects, and the integration
  // has the dev server redirect too, ahead of Astro's own 404 — and the Vercel
  // adapter turns it into the platform's 308 route, so the Build Output config
  // needs no hand-spliced redirect (see deploy/vercel-negotiation.ts). Static hosts
  // serve the \`index.html\` directory layout as they always did.
  trailingSlash: "never",
  // The layouts render Astro's <ClientRouter />, and its in-place swaps read
  // from the prefetch cache — fetching every link on hover/viewport hides the
  // request latency behind the user's intent, so most navigations swap
  // instantly.
  prefetch: { prefetchAll: true },
  // Prerender several pages at once. Rendering is single-threaded, but a
  // page's OG card renders on a native thread and its HTML is written
  // asynchronously, so the main thread would otherwise idle behind each
  // page's off-thread work. Capped at 8: the gain flattens there and beyond it
  // the overlap only adds memory.
  build: { concurrency: Math.min(8, availableParallelism()) },
  vite: {${viteCacheOption}
    plugins: [${runtimeModulesPluginEntry}${variablesPluginEntry}tailwindcss(), includeHmrPlugin(${configPath(
      `${context.outDir}/src/generated/includes.json`,
      ejected
    )}), mdxSourceErrorsPlugin(), prerenderDepsPlugin()],
    build: {${features.mermaid ? DIAGRAM_CHUNK_LIMIT : ""}
      rolldownOptions: {
        ${ROLLDOWN_ON_LOG},
      },
    },
    // Everything hydration can reach must be part of the dev dep optimizer's
    // FIRST run. The Vite root is the generated runtime, so user pages,
    // islands, and aliased components live outside it and are only crawled
    // when first requested — and \`react/compiler-runtime\` is injected by the
    // React Compiler, so no source scan can ever see it. A dependency discovered after
    // hydration begins triggers a mid-session re-optimization whose new
    // generation imports React through new \`?v=\` URLs; the browser then
    // evaluates a second React copy and every island tears down with
    // "Invalid hook call" (#157). \`entries\` points the startup scanner at
    // the user's files (the scanner follows their imports, so their deps land
    // in the initial optimization); the compiler runtime rides the include
    // list because only the transform pipeline knows it exists.
    //
    // The epub include fixes CJS/UMD interop: the EPUB export's lazy client
    // import lands on a browserified UMD bundle that breaks when served as raw
    // ESM — the export throws \`epub is not a function\`. It resolves through
    // the \`blume\` package (not a direct dep of the generated project), so the
    // nested \`blume > x\` form is required, and it must name the \`/bundle\`
    // subpath that is actually imported: optimizing the package root leaves
    // that entry out. Production (Rollup) already handles the interop, so this
    // only affects dev.
    //
    // The diagram and search-adapter includes ride the list for the other
    // reason: their imports live inside \`node_modules/blume\`, a path the
    // optimizer's startup scan doesn't crawl, so discovering them on the first
    // diagram or search re-optimizes and reloads the page.
    optimizeDeps: {
      entries: ${JSON.stringify(optimizeDepsEntries)},
      include: ${JSON.stringify(optimizeDepsInclude)},
    },
    // Blume's render-time deps are forced external on both build environments so
    // native bindings resolve at runtime and isolated linkers don't bundle
    // symlinked store copies (which would surface their children as unresolvable
    // imports). See RENDER_EXTERNAL_DEPS / prerenderDepsPlugin.
    //
    // The SSR externals go through the legacy \`ssr.external\` key rather than
    // \`environments.ssr\`: defining a user-owned \`environments.ssr\` block
    // collides with the internal environment Astro 7 builds the server under and
    // detaches the adapter's server entrypoint from the rolldown input, so the
    // SSR entry is emitted as \`index.mjs\` instead of the \`entry.mjs\` the
    // Vercel adapter's \`astro:build:done\` hook then fails to find. \`prerender\`
    // is Astro-only and has no legacy equivalent, so it stays under \`environments\`.
    ssr: { external: ${JSON.stringify(RENDER_EXTERNAL_DEPS)} },
    environments: {
      prerender: { resolve: { external: ${JSON.stringify(RENDER_EXTERNAL_DEPS)} } },
    },
    resolve: {
      alias: {
        "blume:ask": ${configPath(askPath, ejected)},
        "blume:consent-client": ${configPath(consentClientPath, ejected)},
        "blume:examples": ${configPath(examplesPath, ejected)},
        "blume:examples-theme": ${configPath(examplesThemePath, ejected)},
        "blume:features": ${configPath(featuresPath, ejected)},
        "blume:search-client": ${configPath(searchClientPath, ejected)},
        "blume:theme": ${configPath(themePath, ejected)},${runtimeModuleAliasLines}${userAliasLines}
      },
    },
    server: {
      fs: {
        allow: ${JSON.stringify(fsAllow)},
      },
    },
  },
});
`;
};

/** The default staged-content base, relative to the runtime `outDir`. */
export const stagedContentDir = (outDir: string): string =>
  join(outDir, "content");

/**
 * The runtime dir relative to the docs collection `base` when it sits inside
 * it (a migrated, `content.root: "."` project) — null when it lives elsewhere.
 * Drives the collection's negative glob in `contentConfigTemplate`, which both
 * keeps runtime-dir files out of the collection and (Astro's watcher honors
 * negated patterns) keeps the content watcher off Astro's own `.astro` writes.
 */
const runtimeDirWithin = (base: string, outDir: string): string | null => {
  const rel = relative(base, outDir);

  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
};

/**
 * Astro's glob loader resolves `base` with `new URL(base, config.root)`. On
 * Windows an absolute path like `C:\\docs\\content` makes `new URL` parse the
 * drive letter as a URL scheme, so the result isn't a `file:` URL and Astro's
 * subsequent `fileURLToPath` throws "The URL must be of scheme file". Emit an
 * absolute base as a proper `file://` URL so the drive letter can't be mistaken
 * for a scheme; relative bases resolve against `config.root` unchanged.
 */
const astroGlobBase = (base: string): string =>
  isAbsolute(base) ? pathToFileURL(base).href : base;

// The characters a glob reads as syntax; a `(group)` folder has two.
const GLOB_SYNTAX = /[!()*+?@[\\\]{|}]/gu;

/** A relative path as a glob that matches only that file. */
const escapeGlob = (path: string): string =>
  path.replaceAll(GLOB_SYNTAX, String.raw`\$&`);

/** Generate `.blume/src/content.config.ts`. */
export const contentConfigTemplate = (options: {
  context: ProjectContext;
  config: ResolvedConfig;
  /** Whether any non-filesystem source materialized MDX into the staged dir. */
  staged?: boolean;
  /** Base dir for the staged collection; defaults to `<outDir>/content`. */
  stagedBase?: string;
  /**
   * The `docs` collection's base + include/exclude globs. Defaults to what
   * `resolveDocsCollection` derives from the filesystem sources: the collection
   * roots at the first one so entry ids resolve.
   */
  collection?: { base: string; include: string[]; exclude: string[] };
  /**
   * Whether any filesystem (non-staged) source feeds the `docs` collection.
   * When false (e.g. an all-staged project where every page is materialized by
   * a non-filesystem source), the collection globs nothing — see below.
   */
  filesystem?: boolean;
  /**
   * Absolute paths of `.mdx` files the build dropped because they don't
   * parse. Astro compiles every `.mdx` file in the collection, routed or
   * not, so each is left out of the glob, or a `--no-strict` build would
   * still fail on it.
   */
  unparsable?: readonly string[];
}): string => {
  const { context, config } = options;
  const stagedBase = options.stagedBase ?? stagedContentDir(context.outDir);

  const collection =
    options.collection ?? resolveDocsCollection(config, context.root);

  const collectionBase = collection.base;
  const includeGlobs = collection.include;
  const excludeGlobs = collection.exclude;

  // Fold the content excludes into the glob as negative patterns so the `docs`
  // collection doesn't ingest ignored trees (`node_modules`, `snippets`, the
  // staged bodies under `.blume/content`, …) as entries. This matters when
  // the collection base is the project root (a migrated `.`-rooted project).
  const outDirRel = runtimeDirWithin(collectionBase, context.outDir);
  const outDirIgnore = outDirRel ? [`!${outDirRel}/**`] : [];

  // With no filesystem source, no route renders through `docs`, so glob
  // nothing: an all-staged project roots the collection at the project dir,
  // and a patterned glob would scan (and watch) the whole project for nothing.
  // The collection is still declared below so `getCollection("docs")` /
  // `getEntry` resolve (to empty).
  const filesystem = options.filesystem ?? true;

  const docsPattern = filesystem
    ? [
        ...includeGlobs,
        ...(excludeGlobs ?? []).map((pattern) => `!${pattern}`),
        // Mirror the filesystem scan's baseline ignores (see BLUME_IGNORE_DIRS):
        // Astro's content layer roots at the project dir, so a `.`-wide content
        // root would otherwise re-ingest dependency trees and build output —
        // e.g. a prior `dist/*.mdx` render — and crash the content-module graph.
        // The runtime dir (`.blume`, or a custom distDir) is excluded precisely
        // by `outDirIgnore` instead, so it's left out of this baseline.
        ...BLUME_IGNORE_DIRS.flatMap((dir) =>
          dir === ".blume" ? [] : [`!**/${dir}/**`]
        ),
        ...outDirIgnore,
        ...(options.unparsable ?? []).flatMap((file) => {
          const rel = relative(collectionBase, file);

          return rel.startsWith("..") || isAbsolute(rel)
            ? []
            : [`!${escapeGlob(rel)}`];
        }),
      ]
    : [];

  // Non-filesystem sources render through a parallel `staged` collection backed
  // by materialized MDX, so the filesystem `docs` collection stays untouched.
  const stagedBlock = options.staged
    ? `
const staged = defineCollection({
  loader: glob({
    pattern: ["**/*.{md,mdx}"],
    base: ${JSON.stringify(astroGlobBase(stagedBase))},
    generateId: ({ entry }) => entry,
  }),
  schema: pageCollectionSchema,
});
`
    : "";

  return `// Generated by Blume. Do not edit.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { withIncludeRefresh } from "blume/astro";
import { pageCollectionSchema } from "blume/core/schema.ts";

// withIncludeRefresh keeps <include>-bearing pages fresh: plain .md entries
// are rendered at sync time and digest-cached on the page file alone, so a
// partial edit (or a warm-cache rebuild after one) would serve stale HTML.
//
// pageCollectionSchema is the scan's page front-matter schema, so entry.data
// is typed and normalized the same way; it passes custom keys through and
// falls back to defaults for a page the scan already dropped as invalid.
//
// Astro's content store re-parses an entry only when its file or this config
// changes, so naming the Blume version (${getBlumeVersion()}) here re-parses
// every entry after an upgrade: none keeps what an older schema produced.
const docs = defineCollection({
  loader: withIncludeRefresh(glob({
    pattern: ${JSON.stringify(docsPattern)},
    base: ${JSON.stringify(astroGlobBase(collectionBase))},
    generateId: ({ entry }) => entry,
  }), ${JSON.stringify(`${context.outDir}/src/generated/includes.json`)}),
  schema: pageCollectionSchema,
});
${stagedBlock}
export const collections = { docs${options.staged ? ", staged" : ""} };
`;
};

/** Generate `.blume/src/pages/[...slug].astro`, the docs catch-all route. */
/** The plain prompt used when there is no grounding context to inject. */
const ASK_FALLBACK_PROMPT =
  "You are a helpful documentation assistant. Answer using the project's documentation.";

/** The `ai.assistant` values the generated endpoint has to carry with it. */
export interface AskEndpointOptions {
  /** `ai.assistant.captcha` — the bot check the route verifies first. */
  captcha?: CaptchaAdapter;
  /** `ai.assistant.cors` — origins allowed to call the route from another site. */
  cors?: string[];
  /** `rateLimit` — the limiter the route checks before any work. */
  rateLimit?: RateLimitAdapter | null;
  /** `ai.assistant.instructions` — extra system-prompt text. */
  instructions?: string;
  /** `ai.assistant.retrieval` — how much documentation each question carries. */
  retrieval?: AskRetrievalOptions;
  /**
   * `ai.assistant.tools`, resolved against the adapter's default: give the
   * model the docs search and read-page tools.
   */
  tools?: boolean;
}

/** The pieces `askEndpointTemplate` splices in for `ai.assistant.cors`. */
interface AskCorsTemplate {
  /** The route's closing token: `});` when the POST is wrapped, `};` otherwise. */
  close: string;
  /** The runtime import, when anything is listed. */
  imports: string[];
  /** The opening of `export const POST: APIRoute = `. */
  open: string;
  /** The allow list and the `OPTIONS` handler, spliced after the provider setup. */
  setup: string;
}

/**
 * `ai.assistant.cors`: a browser only lets another origin read the stream when the
 * response names that origin, and a JSON POST preflights first, so the route
 * answers `OPTIONS` and wraps the `POST` in `withCors`, which stamps a listed
 * origin on every response — errors included, so a cross-origin caller can
 * tell a 400 from a 500 — without each `return` having to remember to.
 * Unlisted origins get no allow header and stay subject to the same-origin
 * rule. Left out entirely when nothing is listed, so the default route is
 * unchanged.
 */
const askCorsTemplate = (cors: readonly string[] = []): AskCorsTemplate =>
  cors.length > 0
    ? {
        close: "});",
        imports: [
          'import { preflightResponse, withCors } from "blume/ai/cors.ts";',
        ],
        open: "withCors(ALLOWED_ORIGINS, async (context) => {",
        setup: `
const ALLOWED_ORIGINS = ${JSON.stringify(cors)};

export const OPTIONS: APIRoute = ({ request }) =>
  preflightResponse(request, ALLOWED_ORIGINS);
`,
      }
    : { close: "};", imports: [], open: "async (context) => {", setup: "" };

/** The pieces a server route splices in to check `rateLimit` first. */
interface RateLimitTemplate {
  /** The check at the top of the handler; reads `context`. */
  check: string;
  /** The runtime import, plus what the adapter's store needs. */
  imports: string[];
  /** The route's limiter, built once at module scope. */
  setup: string;
}

/**
 * `rateLimit` for one server route: a limiter built at module scope from the
 * configured adapter, checked against every request, keyed by the reader's
 * address and `scope` so each route keeps its own budget (see
 * `ratelimit/runtime.ts`). An adapter that names secrets reads them through
 * `getSecret`; Cloudflare's binding comes from the Worker's env. Nothing at
 * all when rate limiting is off.
 */
export const rateLimitTemplate = (
  adapter: RateLimitAdapter | null | undefined,
  scope: string
): RateLimitTemplate => {
  if (!adapter) {
    return { check: "", imports: [], setup: "" };
  }

  const imports = [
    'import { createLimiter, rateLimited } from "blume/ratelimit/runtime.ts";',
  ];

  let runtime = "";

  if (adapter.requiredSecrets.length > 0) {
    imports.push('import { getSecret } from "astro:env/server";');
    runtime = ", { secret: getSecret }";
  } else if (adapter.kind === "cloudflare") {
    imports.push(
      "// @ts-ignore `cloudflare:workers` is typed once `wrangler types` has run.",
      'import { env } from "cloudflare:workers";'
    );
    runtime = `, { binding: Reflect.get(env, ${JSON.stringify(RATE_LIMIT_BINDING)}) }`;
  }

  return {
    check: `  const limited = await rateLimited(limiter, context, ${JSON.stringify(scope)});
  if (limited) {
    return limited;
  }
`,
    imports,
    setup: `\nconst limiter = createLimiter(${JSON.stringify(adapter)}${runtime});\n`,
  };
};

/**
 * `ai.assistant.captcha` for the ask route: verify the question's token with
 * the provider before the model runs (see `captcha/verify.ts`). A missing
 * secret answers with the same "not configured" notice as a missing
 * provider key, which the panel shows as is; a failed check answers `403`.
 */
const askCaptchaTemplate = (adapter?: CaptchaAdapter): RateLimitTemplate => {
  if (!adapter) {
    return { check: "", imports: [], setup: "" };
  }

  const [secret = ""] = adapter.requiredSecrets;

  return {
    check: `  const captchaSecret = getSecret(${JSON.stringify(secret)});
  if (!captchaSecret) {
    return new Response(
      ${JSON.stringify(`The assistant is not configured: set ${secret}.`)},
      { status: 503 }
    );
  }
  const captchaToken =
    typeof body.captcha === "string" ? body.captcha : undefined;
  if (!(await verifyCaptcha(CAPTCHA, captchaToken, context, { secret: captchaSecret }))) {
    return new Response("Verification failed: the bot check didn't pass.", {
      status: 403,
    });
  }
`,
    imports: ['import { verifyCaptcha } from "blume/captcha/verify.ts";'],
    setup: `\nconst CAPTCHA = ${JSON.stringify(adapter)};\n`,
  };
};

/**
 * Largest request body the assistant route reads: 64 KB, well above the
 * message budget it validates next (`ai/ask-limits.ts`), so a real
 * conversation never meets it.
 */
const ASK_BODY_LIMIT_BYTES = 65_536;

/**
 * Generate the assistant server endpoint (`.blume/src/pages/api/ask.ts`).
 *
 * The provider-specific pieces — imports, the provider factory call, the model
 * expression, the credential guard, and the adapter's reasoning mapping and
 * `providerOptions` — come from the resolved `backend` descriptor, inlined as
 * literals so the route imports the provider SDK by bare name and never
 * `blume.config.ts`. `backend.grounded` decides whether answers are grounded
 * in the retrieved docs (every adapter but Inkeep, which retrieves itself).
 *
 * `options.instructions` (the `ai.assistant.instructions` config) is appended to the
 * built-in prompt on every path: the grounded prompt via `createAskContext`,
 * and the plain fallback here. `options.retrieval` (the `ai.assistant.retrieval`
 * config) is forwarded to `createAskContext` on the grounded path, where it
 * sizes retrieval. `options.cors` (the `ai.assistant.cors` config) adds a preflight
 * handler and wraps the `POST` so every response names a listed origin. All
 * three travel in one options object so a new call site can't silently drop
 * one of them.
 */
export const askEndpointTemplate = (
  backend: AskBackend,
  options?: AskEndpointOptions
): string => {
  const { instructions, retrieval } = options ?? {};
  const { grounded } = backend;
  // The tools read the grounding snapshot, so an ungrounded backend has none.
  const tools = grounded && Boolean(options?.tools);

  const fallbackPrompt = instructions
    ? `${ASK_FALLBACK_PROMPT}\n\n${instructions}`
    : ASK_FALLBACK_PROMPT;

  // Secrets go through Astro's `getSecret` rather than `process.env`, so each
  // adapter supplies them its own way (Cloudflare from the Worker's bindings,
  // Node and Vercel from the environment).
  const imports = [
    'import type { APIRoute } from "astro";',
    'import { getSecret } from "astro:env/server";',
    'import { readCappedText } from "blume/core/request-body.ts";',
    ...backend.template.imports,
  ];

  let { setup } = backend.template;

  // Ground the answer in retrieved docs, except for RAG-native backends (Inkeep),
  // which run their own retrieval and would conflict with injected context.
  if (grounded) {
    imports.push(
      'import { createAskContext } from "blume/ai/ask-context.ts";',
      'import askData from "blume:ask-data";'
    );
    const groundFields: string[] = [];

    if (instructions) {
      groundFields.push(`instructions: ${JSON.stringify(instructions)}`);
    }

    if (retrieval) {
      groundFields.push(`retrieval: ${JSON.stringify(retrieval)}`);
    }

    if (tools) {
      groundFields.push("tools: true");
    }

    const groundOptions =
      groundFields.length > 0 ? `, { ${groundFields.join(", ")} }` : "";

    setup += `\nconst ground = createAskContext(askData${groundOptions});\n`;

    if (tools) {
      imports.push(
        'import { stepCountIs } from "ai";',
        'import { ASK_MAX_STEPS, createAskTools } from "blume/ai/ask-tools.ts";'
      );
      setup += "const askTools = createAskTools(askData);\n";
    }
  }

  const cors = askCorsTemplate(options?.cors);
  imports.push(...cors.imports);
  const limit = rateLimitTemplate(options?.rateLimit, "ask");

  for (const line of limit.imports) {
    if (!imports.includes(line)) {
      imports.push(line);
    }
  }

  setup += limit.setup;
  const captcha = askCaptchaTemplate(options?.captcha);
  imports.push(...captcha.imports);
  setup += captcha.setup;

  // Validate the client-supplied body and cap its size. The endpoint is
  // unauthenticated, so bounding message count/length limits how much a caller
  // can spend against the model per request, and restricting roles to
  // user/assistant keeps callers from injecting their own system prompt and
  // repurposing the endpoint as a general LLM proxy; front it with a rate
  // limiter (or your provider's limits) for stronger protection. The body is
  // read under a 64 KB cap before any parsing, since a self-hosted Node server
  // would otherwise buffer an arbitrarily large POST in memory first.
  const validate = `  const { request } = context;
${limit.check}  const text = await readCappedText(request, ${ASK_BODY_LIMIT_BYTES});
  if (text === undefined) {
    return new Response("Request too large: the body must be at most 64 KB.", {
      status: 413,
    });
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const raw = body?.messages;
  const valid =
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.length <= ${ASK_MAX_MESSAGES} &&
    raw.every(
      (m: unknown) =>
        typeof m === "object" &&
        m !== null &&
        ("role" in m && (m.role === "user" || m.role === "assistant")) &&
        ("content" in m && typeof m.content === "string")
    ) &&
    JSON.stringify(raw).length <= ${ASK_MAX_MESSAGES_CHARS};
  if (!valid) {
    return new Response(
      "Invalid request: send 1-${ASK_MAX_MESSAGES} user/assistant messages with string content.",
      { status: 400 }
    );
  }
  // Re-build the array so only role/content ever reach the model.
  const messages = raw.map((m: { role: "user" | "assistant"; content: string }) => ({
    content: m.content,
    role: m.role,
  }));`;

  // `streamText` returns synchronously and defers provider/auth/network errors
  // to stream consumption, so the handler's try/catch never sees them: without
  // these the client gets a 200 whose stream aborts mid-flight and nothing is
  // logged server-side. A missing credential is rejected up front with a 503
  // (the adapter's `keyCheck`); everything else is at least logged via
  // `onError`.
  const { keyCheck } = backend.template;

  // Provider errors can contain the full request body and provider response.
  // Only log the HTTP status when the stream fails after the 200 is committed.
  const onError = `      onError({ error }) {
        const status = error && typeof error === "object" && "statusCode" in error
          ? error.statusCode : undefined;
        console.error("Assistant provider error:", typeof status === "number" ? status : "unknown status");
      },`;

  // The `streamText` argument list, built once so the grounded and plain
  // paths can't drift: they differ only in where the instructions come from.
  // The adapter appends its own call-level fields (its reasoning mapping when
  // that is a call option, and the verbatim `providerOptions`).
  const streamFields = [
    `model: ${backend.template.model}`,
    grounded
      ? "instructions"
      : `instructions:\n        ${JSON.stringify(fallbackPrompt)}`,
    "messages",
    // The model may search and read pages, then answer, within one request:
    // tool calls run here on the server and only the text reaches the reader.
    ...(tools
      ? ["tools: askTools(body.page)", "stopWhen: stepCountIs(ASK_MAX_STEPS)"]
      : []),
    ...backend.template.fields,
  ];

  // The request's signal aborts when the reader closes the panel mid-answer
  // (the client drops the connection): passing it on stops the model call,
  // which otherwise kept generating, and billing, to completion into a closed
  // connection. `streamText` ends an aborted call through its abort path, not
  // `onError`, so the reader leaving is never logged as a provider error.
  const call = `    const result = streamText({
      ${streamFields.join(",\n      ")},
${onError}
      abortSignal: request.signal,
    });`;

  const stream = grounded
    ? `    const instructions =
      (await ground(messages, body.page)) ??
      ${JSON.stringify(fallbackPrompt)};
${call}`
    : call;

  const handler = `export const POST: APIRoute = ${cors.open}
${validate}
${keyCheck}
${captcha.check}  try {
${stream}
    return createTextStreamResponse({
      stream: toTextStream({ stream: result.stream }),
    });
  } catch {
    return new Response("Failed to generate a response.", { status: 500 });
  }
${cors.close}`;

  return `// Generated by Blume. Do not edit.
${imports.join("\n")}

export const prerender = false;
${setup}${cors.setup}
${handler}
`;
};

/**
 * Generate `.blume/src/generated/Ask.astro` — the component behind the
 * `blume:ask` alias that the shared header renders in place of a per-page slot.
 *
 * The header can't import the assistant island directly: it's a React component, so
 * the import alone would drag the JSX renderer into the module graph of every
 * project — including the ones that never enable the assistant and therefore have no
 * React integration wired into their generated Astro config (see `needsReact`).
 * Routing the import through a generated component keeps that dependency behind
 * the config switch: enabled projects get the island, disabled ones get a
 * component that renders nothing and imports no React.
 *
 * `strings` comes from the header (the active locale's dictionary); the empty-
 * state suggestions are read straight from the data snapshot, which is why no
 * page has to pass them.
 */
export const askComponentTemplate = (assistantEnabled: boolean): string =>
  assistantEnabled
    ? `---
// Generated by Blume. Do not edit.
import Assistant from "blume/components/islands/Assistant.astro";
import data from "blume:data";

const { strings } = Astro.props;
---

<Assistant
  captcha={data.config.assistant?.captcha ?? undefined}
  disclosure={data.config.assistant?.disclosure}
  endpoint={data.config.assistant?.endpoint ?? undefined}
  strings={strings ?? data.ui.assistant}
  suggestions={data.config.assistant?.suggestions ?? []}
  support={data.config.assistant?.support ?? undefined}
/>
`
    : `---
// Generated by Blume. Do not edit.
// The assistant is off (\`ai.assistant.enabled\`), so the header's Ask trigger renders nothing.
// Deliberately imports no React island, keeping the JSX renderer out of projects
// that don't need it.
---
`;

/** Generate the static search index endpoint (`/blume-search.json`). */
export const searchEndpointTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import documents from "blume:search-index";

export const prerender = true;

export function GET() {
  return new Response(JSON.stringify(documents), {
    headers: { "Content-Type": "application/json" },
  });
}
`;

const SEARCH_CLIENT_HEADER = "// Generated by Blume. Do not edit.\n";

/** Import the chosen provider's `createSearch` from the Blume package. */
const searchClientImport = (module: string): string =>
  `import { createSearch as create } from "blume/components/layout/search/${module}.ts";\n`;

// Joins a base-relative path onto the deployment base, which arrives with or without a
// trailing slash (Astro normalizes `base` by `trailingSlash`, which the
// generated config pins to "never" but an owned config may set either way —
// naive concatenation of a bare `/docs` would yield `/docsblume-search.json`).
const SEARCH_BASE_IMPORT =
  'import { deployBase, joinBase } from "blume/components/islands/base-path.ts";\n';

/**
 * A client that loads a static `blume-search.json` index (Orama, FlexSearch).
 * `locale` (Orama only) is the site's `i18n.defaultLocale`, which selects a
 * word-segmenting tokenizer for every non-Latin script.
 */
const staticSearchClient = (module: string, locale?: string): string =>
  `${SEARCH_CLIENT_HEADER}${searchClientImport(module)}${SEARCH_BASE_IMPORT}
const indexUrl = joinBase(deployBase(), "blume-search.json");

export const createSearch = () => create({ indexUrl${
    locale ? `, locale: ${JSON.stringify(locale)}` : ""
  } });
`;

/**
 * A client that passes the adapter's options — public credentials, by
 * contract — straight to the provider SDK. The options are inlined verbatim
 * as a literal: Blume maps only the fields it names, and any extra option
 * the adapter was given rides along untouched.
 */
const hostedSearchClient = (
  provider: Extract<ResolvedSearchAdapter, { mode: "hosted" }>
): string =>
  `${SEARCH_CLIENT_HEADER}${searchClientImport(provider.kind)}
export const createSearch = () => create(${JSON.stringify(provider.options)});
`;

/**
 * Generate `.blume/src/generated/features.ts` — the client-feature loaders
 * behind the `blume:features` alias. Each loader is a dynamic import when the
 * site uses the feature and `null` otherwise, so an unused library is absent
 * from the module graph (never bundled, never pre-bundled in dev) rather than
 * merely lazy. Regenerated on every pass: a page that gains a mermaid fence
 * turns the loader on; the element it loads imports Pele only when a diagram
 * mounts. The EPUB module is named — even in a type — only when `export.epub`
 * is on: an ejected app depends on `epub-gen-memory` only then, and a type
 * import of a package it can't resolve fails its type check under a strict
 * linker such as pnpm.
 */
export const featuresTemplate = (features: ClientFeatures): string =>
  `// Generated by Blume. Do not edit.
//
// The client features this site uses. A feature no page needs stays out of
// the module graph entirely: its loader is null and its library never enters
// the client bundle.

/** Registers the diagram element; null when no page has a mermaid fence. */
export const loadMermaid: (() => Promise<unknown>) | null = ${
    features.mermaid
      ? '() => import("blume/components/content/mermaid-element.ts")'
      : "null"
  };

/** The EPUB generator's browser bundle; null when export.epub is off. */
${
  features.epub
    ? `export const loadEpub:
  | (() => Promise<typeof import("epub-gen-memory/bundle")>)
  | null = () => import("epub-gen-memory/bundle");`
    : "export const loadEpub: (() => Promise<unknown>) | null = null;"
}
`;

/**
 * Generate `.blume/src/generated/consent-client.ts`, behind the
 * `blume:consent-client` alias: the configured consent adapter's browser
 * module (see `consent/clients.ts`), started by `ConsentHead.astro` with the
 * adapter's options baked in. Only that adapter's module is referenced, so a
 * site bundles no other adapter's code. An adapter without one (a hosted
 * manager), or no `consent` at all, gets a no-op so the alias always resolves.
 */
export const consentClientTemplate = (
  consent: ResolvedConfig["consent"]
): string => {
  const module = consent ? CONSENT_CLIENT_MODULES.get(consent.kind) : undefined;

  if (!(consent && module)) {
    return `// Generated by Blume. Do not edit.
// The consent adapter has no browser module, or consent is off.
export const startConsentClient = (): void => {};
`;
  }

  return `// Generated by Blume. Do not edit.
// The \`${consent.kind}\` consent adapter's browser module, with its options.
import { start } from ${JSON.stringify(module)};

export const startConsentClient = (
  consent: Parameters<typeof start>[0]
): void => {
  start(consent, ${JSON.stringify(consent.options)});
};
`;
};

/**
 * Generate `.blume/src/generated/search-client.ts` — the provider-specific
 * loader the `<Search>` component lazy-imports via the `blume:search-client`
 * alias. Only the configured provider's module (and therefore its SDK) is
 * referenced, so the build bundles exactly one backend. Public credentials are
 * baked in here; secret keys never reach the client.
 */
export const searchClientTemplate = (config: ResolvedConfig): string => {
  const { provider } = config.search;

  switch (provider.mode) {
    case "static": {
      // Only Orama derives a tokenizer from the locale; FlexSearch has no
      // equivalent hook, so its client keeps the bare index URL.
      const locale =
        provider.kind === "orama" ? config.i18n?.defaultLocale : undefined;

      return staticSearchClient(provider.kind, locale);
    }

    case "hosted": {
      return hostedSearchClient(provider);
    }

    case "server": {
      // The dialog passes `typing`, which paces its queries (see endpoint.ts).
      return `${SEARCH_CLIENT_HEADER}${searchClientImport("endpoint")}${SEARCH_BASE_IMPORT}import type { SearchClientOptions } from "blume/components/layout/search/types.ts";
const api = joinBase(deployBase(), "api/search");

export const createSearch = (options: SearchClientOptions = {}) =>
  create({ ...options, api });
`;
    }

    case "pagefind": {
      return `${SEARCH_CLIENT_HEADER}${searchClientImport("pagefind")}${SEARCH_BASE_IMPORT}
const url = joinBase(deployBase(), "pagefind/pagefind.js");

export const createSearch = () => create({ url });
`;
    }

    default: {
      // Search disabled: a no-op client so the alias always resolves.
      return `${SEARCH_CLIENT_HEADER}export const createSearch = () => () =>
  Promise.resolve({ hits: [], sections: [] });
`;
    }
  }
};

/**
 * Generate the Mixedbread search endpoint (`/api/search`). It holds the secret
 * key server-side and proxies semantic queries to the configured store. The
 * adapter's options are inlined as literals so the route never imports the
 * config. `pages` (see `sourcePages`) maps each source file to its page: a
 * chunk links to the page whose file `mxbai store sync` uploaded it from,
 * found by the longest trailing run of the path the CLI recorded.
 */
export const mixedbreadSearchEndpointTemplate = (
  options: MixedbreadOptions,
  pages: [string, SourcePage][],
  rateLimit?: RateLimitAdapter | null
): string => {
  const { search_options: tuning, storeId, ...searchOptions } = options;
  const limit = rateLimitTemplate(rateLimit, "search");

  const imports = [
    'import type { APIRoute } from "astro";',
    'import { getSecret } from "astro:env/server";',
    'import Mixedbread from "@mixedbread/sdk";',
    'import { readCappedText } from "blume/core/request-body.ts";',
    ...limit.imports.filter((line) => !line.includes('"astro:env/server"')),
  ];

  return `// Generated by Blume. Do not edit.
${imports.join("\n")}

export const prerender = false;

const client = new Mixedbread({ apiKey: getSecret("MIXEDBREAD_API_KEY") ?? "" });
const STORE_ID = ${JSON.stringify(storeId)};
// Every other option reaches the search call verbatim.
const SEARCH_OPTIONS = ${JSON.stringify(searchOptions)};
const SEARCH_TUNING = ${JSON.stringify(tuning ?? {})};
// Each page's source file, relative to the project root, and the page it renders.
const PAGES = new Map<string, { title: string; url: string }>(${JSON.stringify(pages)});

// The page a synced file renders. \`mxbai store sync\` records the path
// relative to where it ran (the project root, or a monorepo root above it), so
// the longest trailing run of that path that names a page's file wins.
const pageFor = (path: string) => {
  const segments = path.replaceAll("\\\\", "/").split("/");
  for (let start = 0; start < segments.length; start += 1) {
    const page = PAGES.get(segments.slice(start).join("/"));
    if (page) {
      return page;
    }
  }
  return undefined;
};
${limit.setup}
export const POST: APIRoute = async (context) => {
  const { request } = context;
${limit.check}  // A search body is one short query: read it under a 16 KB cap, so a
  // self-hosted server never buffers an arbitrarily large POST first.
  const text = await readCappedText(request, 16_384);
  if (text === undefined) {
    return new Response("Request too large: the body must be at most 16 KB.", {
      status: 413,
    });
  }
  // The endpoint is public: a malformed body must 200-empty, not 500.
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const query = body?.query;
  if (!query || typeof query !== "string") {
    return new Response("[]", {
      headers: { "Content-Type": "application/json" },
    });
  }
  // \`top_k\` defaults to 8 unless an option sets it; the query and store
  // always come from the request and \`storeId\`. File metadata is always
  // returned: it holds the path \`mxbai store sync\` recorded for the file.
  const response = await client.stores.search({
    top_k: 8,
    ...SEARCH_OPTIONS,
    query,
    search_options: { ...SEARCH_TUNING, return_metadata: true },
    store_identifiers: [STORE_ID],
  });
  const seen = new Set<string>();
  const hits = (response.data ?? []).flatMap((chunk) => {
    const { file_path: path } = (chunk.metadata ?? {}) as { file_path?: unknown };
    const page = typeof path === "string" ? pageFor(path) : undefined;
    // A file no page renders has nowhere to link, and a page's later chunks
    // would repeat it: one hit per page, at its best chunk.
    if (!page || seen.has(page.url)) {
      return [];
    }
    seen.add(page.url);
    const meta = chunk.generated_metadata ?? {};
    // Only a text chunk carries \`text\`; image, audio, and video chunks fall
    // back to the excerpt the store generated for them.
    const text = "text" in chunk ? chunk.text : undefined;
    return [
      { excerpt: text ?? meta.excerpt ?? "", title: page.title, url: page.url },
    ];
  });
  return new Response(JSON.stringify(hits), {
    headers: { "Content-Type": "application/json" },
  });
};
`;
};

/**
 * Generate the raw-Markdown endpoints (`[...slug].md.ts` and `[...slug].mdx.ts`).
 * Both read `raw-markdown.json`, whose entries hold the verbatim source (`mdx`)
 * plus a component-downleveled variant (`md`) when the page uses components:
 * `/<route>.mdx` serves the source exactly as written, `/<route>.md` serves
 * plain Markdown with `<TypeTable>`-style components converted for consumers
 * that can't interpret JSX.
 */
export const rawMarkdownEndpointTemplate = (kind: "md" | "mdx"): string =>
  `// Generated by Blume. Do not edit.
import raw from "blume:raw-markdown";

export const prerender = true;

export function getStaticPaths() {
  return Object.keys(raw).map((route) => ({
    params: { slug: route === "/" ? "index" : route.slice(1) },
    props: { route },
  }));
}

export function GET({ props }: { props: { route: string } }) {
  const entries = raw as Record<string, { md?: string; mdx?: string }>;
  const entry = entries[props.route];
  const body = entry ? ${
    kind === "md" ? '(entry.md ?? entry.mdx ?? "")' : '(entry.mdx ?? "")'
  } : "";
  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      // ~4 characters per token; keep in sync with markdownTokenCount.
      "x-markdown-tokens": String(Math.ceil(body.length / 4)),
    },
  });
}
`;

/**
 * Generate the `/blume-assets/[...asset]` endpoint. It serves two families of
 * files that exist on disk but outside the public dir:
 *   - `content/<project-relative path>` — colocated content images
 *     (`![alt](./diagram.png)`), served as originals for the agent-facing
 *     Markdown endpoints (the HTML render uses the `astro:assets`-optimized
 *     copies instead), and the other files beside a page that its links and
 *     element URLs name (`[spec](./spec.pdf)`, `<img src="./a.png">`), which
 *     the HTML render points here too. The mapping comes from
 *     `generated/content-assets.json`.
 *   - `<source>/<hash>.<ext>` — remote-source images the scan pipeline
 *     materializes under `.blume/public/blume-assets` (see
 *     `core/sources/assets.ts`). That directory is NOT Astro's `publicDir`
 *     (which points at the user project's `public/`), so without this endpoint
 *     those references 404. `null` for an ejected app, which copies those
 *     files into its own `public/blume-assets` instead.
 * Prerendered: every asset becomes a static file in the build output; the dev
 * server renders on demand, so new images appear without a restart.
 */
export const contentAssetsEndpointTemplate = (
  stagedAssetsDir: string | null
): string =>
  `// Generated by Blume. Do not edit.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { APIRoute } from "astro";
import assets from "blume:content-assets";

export const prerender = true;

const files = assets as Record<string, string>;
const STAGED_DIR = ${JSON.stringify(stagedAssetsDir)};

const TYPES: Record<string, string> = {
  ".apng": "image/apng",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".ogv": "video/ogg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".tiff": "image/tiff",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

// The other files a page's links name beside it, typed so the dev server
// opens them the way a static host would. Anything else downloads.
const FILE_TYPES: Record<string, string> = {
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".wav": "audio/wav",
  ".zip": "application/zip",
};

const extensionOf = (path: string): string =>
  path.slice(path.lastIndexOf(".")).toLowerCase();

const contentType = (path: string): string =>
  TYPES[extensionOf(path)] ??
  FILE_TYPES[extensionOf(path)] ??
  "application/octet-stream";

// A source downloads only images and videos; anything else in the staged
// directory (a page an older build saved under its URL's extension) is never
// published from the docs origin.
const isMedia = (path: string): boolean => Object.hasOwn(TYPES, extensionOf(path));

const stagedParams = async (): Promise<string[]> => {
  if (STAGED_DIR === null || !existsSync(STAGED_DIR)) {
    return [];
  }
  const entries = await readdir(STAGED_DIR, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && isMedia(entry.name))
    .map((entry) =>
      relative(STAGED_DIR, join(entry.parentPath, entry.name)).replaceAll(
        "\\\\",
        "/"
      )
    );
};

export async function getStaticPaths() {
  const params = [
    ...Object.keys(files).map((key) => "content/" + key),
    ...(await stagedParams()),
  ];
  return params.map((asset) => ({ params: { asset } }));
}

const resolveAsset = (asset: string): string | null => {
  if (asset.startsWith("content/")) {
    return files[asset.slice("content/".length)] ?? null;
  }
  if (STAGED_DIR === null) {
    return null;
  }
  const abs = resolve(STAGED_DIR, asset);
  // Traversal guard: the dev server renders on demand, so the param is
  // attacker-controlled there — never step outside the staged directory.
  // path.relative rather than a string-prefix test: STAGED_DIR is baked in
  // with forward slashes while resolve() answers in the platform's
  // separators, so on Windows the prefix test 404'd every legitimate staged
  // asset — and a bare prefix also admits a sibling directory that merely
  // shares the name.
  const rel = relative(STAGED_DIR, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || !isMedia(rel)) {
    return null;
  }
  return existsSync(abs) ? abs : null;
};

export const GET: APIRoute = async ({ params }) => {
  const path = resolveAsset(String(params.asset ?? ""));
  if (!path) {
    return new Response(null, { status: 404 });
  }
  const body = await readFile(path);
  const type = contentType(path);
  // An SVG opened directly is a document that can run script; the sandbox
  // keeps an uploaded one inert on the docs origin. This endpoint
  // prerenders, so these headers reach dev only: a build serves the files
  // with the same headers from its host's rules (see deploy/headers.ts).
  const headers: Record<string, string> =
    type === "image/svg+xml"
      ? { ...${JSON.stringify(SVG_ASSET_HEADERS)}, "Content-Type": type }
      : { "Content-Type": type };
  return new Response(new Uint8Array(body), { headers });
};
`;

/** The `src/pages` file that serves a route, e.g. `/mcp` -> `mcp.ts`. */
export const mcpPageFile = (route: string): string =>
  `${trimChar(route, "/")}.ts`;

/**
 * Generate the hosted MCP server endpoint (e.g. `.blume/src/pages/mcp.ts`). A
 * thin wrapper around the shipped `createMcpFetchHandler`, served from the
 * generated data snapshot. Runs server-side (no prerender) so agents can query
 * the docs over Streamable HTTP.
 */
export const mcpEndpointTemplate = (
  rateLimit?: RateLimitAdapter | null
): string => {
  const limit = rateLimitTemplate(rateLimit, "mcp");

  // Only POST dispatches RPCs. Browser preflights must remain available even
  // when a client has used up its budget.
  const route = limit.check
    ? `export const ALL: APIRoute = async (context) => {
  if (context.request.method !== "POST") {
    return handler(context.request);
  }
${limit.check}  return handler(context.request);
};`
    : "export const ALL: APIRoute = ({ request }) => handler(request);";

  return `// Generated by Blume. Do not edit.
${['import type { APIRoute } from "astro";', 'import { createMcpFetchHandler } from "blume/ai/mcp/server.ts";', 'import data from "blume:mcp-data";', ...limit.imports].join("\n")}

export const prerender = false;

const handler = createMcpFetchHandler(data);
${limit.setup}
${route}
`;
};

/**
 * Generate the playground's CORS proxy endpoint
 * (`.blume/src/blume-openapi/api-proxy.ts`), behind
 * `playground: { proxy: true }` on an `openapi()` reference. A thin
 * server-rendered wrapper around the
 * shipped `createPlaygroundProxyHandler`; injected at `/_api-proxy` rather
 * than written under `pages/` because Astro treats `_`-prefixed page files as
 * private.
 *
 * `origins` — the origins of the servers the documented specs declare — is
 * baked in as the handler's allowlist. It cannot come from the request or from
 * client-side data: that is the whole trust boundary keeping the endpoint from
 * being an open proxy onto the deployment's own network.
 */
export const playgroundProxyTemplate = (
  origins: string[],
  rateLimit?: RateLimitAdapter | null
): string => {
  const limit = rateLimitTemplate(rateLimit, "api-proxy");

  const route = limit.check
    ? `export const ALL: APIRoute = async (context) => {
${limit.check}  return handler(context.request);
};`
    : "export const ALL: APIRoute = ({ request }) => handler(request);";

  return `// Generated by Blume. Do not edit.
${['import type { APIRoute } from "astro";', 'import { createPlaygroundProxyHandler } from "blume/openapi/proxy.ts";', ...limit.imports].join("\n")}

export const prerender = false;

const handler = createPlaygroundProxyHandler(${JSON.stringify(origins)});
${limit.setup}
${route}
`;
};

/** Generate a prerendered endpoint that serves a fixed JSON payload. */
export const staticJsonEndpointTemplate = <Payload extends object>(
  payload: Payload
): string =>
  `// Generated by Blume. Do not edit.
export const prerender = true;

const payload = ${JSON.stringify(payload, null, 2)};

export function GET() {
  return new Response(JSON.stringify(payload), {
    headers: { "Content-Type": "application/json" },
  });
}
`;

/**
 * Generate the RSS endpoint (`[section]/rss.xml.ts`). One feed per content
 * type is served from the generated `rss.json`, e.g. `/blog/rss.xml`.
 */
export const rssEndpointTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import feeds from "blume:rss";

export const prerender = true;

export function getStaticPaths() {
  return Object.keys(feeds).map((section) => ({
    params: { section },
    props: { section },
  }));
}

export function GET({ props }: { props: { section: string } }) {
  const bySection = feeds as Record<string, string>;
  return new Response(bySection[props.section] ?? "", {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
}
`;

/**
 * Generate the deferred sidebar fragments page
 * (`.blume/src/pages/blume-nav/[version]/[locale]/[id].astro`): one
 * prerendered partial per collapsible or drill-in group, holding just that
 * group's rows, which the sidebar fetches on first open instead of carrying
 * every collapsed section on every page. Ids are `navGroupIds` over the full
 * tree, the same ids the pages' sidebars use; the `version`/`locale`
 * segments pick the navigation variant (`current`/`default` for the
 * unversioned, unlocalized tree, and `default` again for the default locale
 * while its URL prefix is hidden: Astro's i18n routing 404s a page URL that
 * carries the default locale's code as a segment). Rendered with no current
 * route — a section that isn't on the active path has no active row by
 * definition.
 */
export const navFragmentTemplate = (): string =>
  `---
// Generated by Blume. Do not edit.
import NavTree from "blume/components/layout/NavTree.astro";
import { withMountedBase } from "blume/components/islands/base-path.ts";
import {
  hiddenDefaultLocale,
  navGroupIds,
  navVariants,
} from "blume/components/layout/nav-utils.ts";
import type { NavNode } from "blume/core/types.ts";
import data from "blume:data";

export const prerender = true;
// A partial: no doctype, head, or script/style injection — the rows only.
export const partial = true;

// Only imports are in scope here (Astro hoists getStaticPaths), which is why
// the variant walk lives in nav-utils.
export function getStaticPaths() {
  return navVariants(data, hiddenDefaultLocale(data.config.i18n)).flatMap(
    ({ locale, navigation, version }) =>
      [...navGroupIds(navigation.sidebar)]
        .filter(
          ([node]) => node.kind === "group" && (node.display ?? "flat") !== "flat"
        )
        .map(([, id]) => ({ params: { id, locale, version } }))
  );
}

const { id, locale, version } = Astro.params;
const variant = navVariants(data, hiddenDefaultLocale(data.config.i18n)).find(
  (entry) => entry.version === version && entry.locale === locale
);
const ids = variant
  ? navGroupIds(variant.navigation.sidebar)
  : new Map<NavNode, string>();
const node = [...ids].find(([, groupId]) => groupId === id)?.[0];
if (!(variant && node && node.kind === "group")) {
  return new Response(null, { status: 404 });
}
const strings =
  locale === "default" ? data.ui.nav : (data.uiByLocale[locale] ?? data.ui).nav;
const fragmentBase = withMountedBase(\`/blume-nav/\${version}/\${locale}\`);
---

<NavTree
  currentRoute=""
  depth={1}
  fragmentBase={fragmentBase}
  idPrefix={id}
  ids={ids}
  items={node.children}
  root={false}
  strings={strings}
/>
`;

/** Generate the OG image endpoint (`.blume/src/pages/og/[...slug].png.ts`). */
export const ogEndpointTemplate = (
  customRoutes: OgCustomRoute[] = [],
  og: {
    /**
     * The on-disk card cache (directory plus the rendering Blume version).
     * Absent, every card renders on every build.
     */
    cache?: OgCache;
    fallbacks?: OgGoogleFont[];
    families?: OgFontFamilies;
    fonts?: OgFont[];
    /**
     * Whether a page's own description may replace the site-wide subtitle.
     * `false` when `seo.og.description` is `false`, which hides the subtitle
     * on every card, page text included. Defaults to `true`.
     */
    pageDescriptions?: boolean;
  } = {},
  includeChangelog = false,
  blog?: {
    /**
     * Each blog post's cover for its card, by route: a local file's absolute
     * path, or a URL.
     */
    covers: Record<string, string>;
    /** Whether the generated `/blog` index needs its card. */
    index: boolean;
    /** Whether the generated tag pages need theirs. */
    tags: boolean;
  }
): string =>
  `// Generated by Blume. Do not edit.
import { entryDateFormats } from "blume/components/content/entry-dates.ts";
import { parseEntryDate } from "blume/core/dated-list.ts";
import { cachedOgImage } from "blume/og";
import type {
  OgArticle,
  OgCache,
  OgFont,
  OgFontFamilies,
  OgGoogleFont,
} from "blume/og";
import data from "blume:data";

export const prerender = true;

// Custom (non-content) pages opted into a generated card, baked in at build.
// The annotation keeps the empty-array case from being an implicit any[]
// (ts(7034)) under a strict tsconfig.
const customRoutes: { slug: string; title: string }[] = ${JSON.stringify(customRoutes)};

// Card fonts, resolved at generation time (explicit seo.og.fonts, or derived
// from theme.fonts). Local entries carry absolute build-machine paths, which
// is why they are baked into this build-only endpoint instead of the runtime
// data that pages serialize into HTML.
const fonts: OgFont[] = ${JSON.stringify(og.fonts ?? [])};
const families: OgFontFamilies | undefined = ${
    og.families ? JSON.stringify(og.families) : "undefined"
  };
// Script fallbacks (Noto families, the configured locales' first). A card
// fetches them only when its text has a glyph Takumi's built-in font lacks.
const fallbacks: OgGoogleFont[] = ${JSON.stringify(og.fallbacks ?? [])};

// Rendered cards are kept on disk between builds, keyed by everything that
// decides their pixels, so a rebuild renders only the cards whose title,
// description, branding, or fonts changed. The directory is a build-machine
// path, baked in for the same reason as the local font paths above.
const cache: OgCache | undefined = ${
    og.cache ? JSON.stringify(og.cache) : "undefined"
  };

// A page's own description (its \`seo.description\`, else \`description\`) is
// the card subtitle, so the image says what the page's og:description says.
// Pages without one fall back to the site-wide subtitle at render time.
// \`seo.og.description: false\` hides the subtitle on every card, page text
// included, which is what switches this off.
const pageDescriptions = ${og.pageDescriptions !== false};

interface CardProps {
  title: string;
  description: string | null;
  article?: OgArticle;
}

// A blog post's card adds its authors and date, and its cover: a local file
// (baked in here, a build-machine path like the fonts') or a URL.
const covers: Record<string, string> = ${JSON.stringify(blog?.covers ?? {})};
const postArticle = (route: { locale: string; path: string }) => {
  const post = (data.blog?.posts ?? []).find((entry) => entry.route === route.path);
  if (!post) {
    return;
  }
  const date = parseEntryDate(post.date);
  const cover = covers[route.path];
  const article: OgArticle = { authors: post.authors.map((author) => author.name) };
  if (cover) {
    article.cover = cover;
  }
  if (date) {
    // A single-language site's routes carry no locale; its pages read English.
    const locale = data.config.i18n ? route.locale : "en";
    article.date = entryDateFormats(data.config.dateFormat, locale).full(date);
  }
  return article;
};

export function getStaticPaths() {
  const seen = new Set<string>();
  const paths: { params: { slug: string }; props: CardProps }[] = [];
  const add = (
    slug: string,
    title: string,
    description: string | null,
    article?: OgArticle
  ) => {
    if (seen.has(slug)) {
      return;
    }
    seen.add(slug);
    paths.push({
      params: { slug },
      props: {
        title,
        description: pageDescriptions ? description : null,
        ...(article ? { article } : {}),
      },
    });
  };
  // A custom page wins over a content route sharing its path, so add it first.
  // Its description is unknown at generate time, so it takes the site subtitle.
  for (const route of customRoutes) {
    add(route.slug, route.title, null);
  }
  for (const route of data.routes) {
    add(
      route.path === "/" ? "index" : route.path.slice(1),
      route.title,
      route.description,
      postArticle(route)
    );
  }${
    includeChangelog
      ? `
  // The generated changelog index is not a content route, so it needs its own
  // card. Added last: a custom page or content route owning /changelog wins.
  add(
    "changelog",
    data.ui.changelog?.title ?? "Changelog",
    data.ui.changelog?.description ?? null
  );`
      : ""
  }${
    blog?.index
      ? `
  // So does the generated blog index, after a page that owns its route.
  add("blog", data.ui.blog?.title ?? "Blog", data.ui.blog?.description ?? null);`
      : ""
  }${
    blog?.tags
      ? `
  // And each generated tag page; a tag whose route a page owns already has
  // that page's card.
  for (const tag of data.blog?.tags ?? []) {
    add(
      \`blog/tags/\${tag.slug}\`,
      (data.ui.blog?.tagged ?? "Posts tagged “{tag}”").replace("{tag}", () => tag.label),
      data.ui.blog?.description ?? null
    );
  }`
      : ""
  }
  return paths;
}

// Footer branding shared by every card. The slug comes from the configured
// repo rather than the URL, so an Enterprise host reads the same as github.com;
// the site text (host plus deployment base) is resolved at generate time.
const repoSlug = data.config.github
  ? \`\${data.config.github.owner}/\${data.config.github.repo}\`
  : undefined;

export async function GET({ props }: { props: CardProps }) {
  const png = await cachedOgImage(cache, {
    accent: data.config.og.palette?.accent ?? data.config.theme.accent.light,
    brand: data.config.title,
    description: props.description ?? data.config.og.description,
    fallbacks,
    families,
    fonts,
    logo: data.config.og.logo,
    palette: data.config.og.palette,
    repo: repoSlug,
    site: data.config.og.site,
    title: props.title,
    ...(props.article ? { article: props.article } : {}),
  });
  return new Response(new Uint8Array(png), {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": "image/png",
    },
  });
}
`;

/**
 * Generate a Scalar API/AsyncAPI reference page (`.blume/src/pages/<route>.astro`).
 * The reference UI is owned by Scalar (its standalone bundle, loaded from a CDN)
 * but mounted inside Blume's {@link ReferenceLayout} so the page keeps Blume's
 * navbar on top. `renderMode: "client"` mounts the reference into a container
 * element (rather than emitting a full HTML document), which is what lets it
 * live inside our shell.
 */
export const scalarReferenceTemplate = <Configuration extends object>(options: {
  /** Scalar options forwarded verbatim (spec/theme config plus the author's `scalar` escape hatch). */
  configuration: Configuration;
  noindex?: boolean;
  route: string;
  title: string;
}): string =>
  `---
// Generated by Blume. Do not edit.
import { ScalarComponent } from "@scalar/astro";
import ReferenceLayout from "blume/components/layout/ReferenceLayout.astro";
import data from "blume:data";

export const prerender = true;

const configuration = ${JSON.stringify(options.configuration, null, 2)};

// The reference is an unlocalized route, so its chrome renders in the default
// locale's language and direction (\`data.ui\` is the default locale's resolved
// dictionary), mirroring the changelog index's locale wiring.
const i18n = data.config.i18n;
const localeMeta = i18n
  ? i18n.locales.find((l) => l.code === i18n.defaultLocale)
  : null;
const dir = localeMeta?.dir ?? "ltr";
const htmlLang = i18n ? i18n.defaultLocale : "en";
---

<ReferenceLayout
  analytics={data.config.analytics}
  banner={data.config.banner}
  dir={dir}
  fontCssVars={data.fontCssVars}
  locale={htmlLang}
  logo={data.config.logo}
  favicon={data.config.favicon}
  appleIcon={data.config.appleIcon}
  navigation={data.navigation}
  noindex={${options.noindex === true}}
  pageTitle={${JSON.stringify(options.title)}}
  route={${JSON.stringify(options.route)}}
  searchEnabled={data.config.search.enabled}
  site={{ title: data.config.title, description: data.config.description }}
  themeMode={data.config.theme.mode}
  ui={data.ui}
>
  <ScalarComponent configuration={configuration} renderMode="client" />
</ReferenceLayout>
`;

/**
 * The component map every rendered entry body receives via
 * `<Content components={...} />`: Blume's content components, `<Math>` when
 * math is enabled, the island wrappers, and the user's `mdxComponents`
 * overrides. Shared by the catch-all page and the changelog index so a
 * `:::` directive (compiled to `<Callout>`) or an explicit `<Steps>` renders
 * wherever an entry is rendered — an MDX body throws "Expected component
 * `X` to be defined" the moment a page renders it without this map.
 */
const contentComponentsSource = (mathEnabled: boolean) => {
  const mathImport = mathEnabled
    ? 'import Math from "blume/components/content/Math.astro";\n'
    : "";

  const mathEntry = mathEnabled ? "Math,\n  " : "";

  return {
    imports: `import Accordion from "blume/components/content/Accordion.astro";
import AccordionItem from "blume/components/content/AccordionItem.astro";
import ApiEndpoint from "blume/components/content/ApiEndpoint.astro";
import ApiPlayground from "blume/components/content/ApiPlayground.astro";
import ApiRail from "blume/components/content/ApiRail.astro";
import AutoTypeTable from "blume/components/content/AutoTypeTable.astro";
import Badge from "blume/components/content/Badge.astro";
import Blog from "blume/components/content/Blog.astro";
import Callout from "blume/components/content/Callout.astro";
import Card from "blume/components/content/Card.astro";
import CardGroup from "blume/components/content/CardGroup.astro";
import Changelog from "blume/components/content/Changelog.astro";
import CodeBlock from "blume/components/content/CodeBlock.astro";
import CodeGroup from "blume/components/content/CodeGroup.astro";
import ColorRoot from "blume/components/content/Color.astro";
import ColorItem from "blume/components/content/ColorItem.astro";
import ColorRow from "blume/components/content/ColorRow.astro";
import Column from "blume/components/content/Column.astro";
import Columns from "blume/components/content/Columns.astro";
import Component from "blume/components/content/Component.astro";
import Diff from "blume/components/content/Diff.astro";
import Expandable from "blume/components/content/Expandable.astro";
import FileTree from "blume/components/content/FileTree.astro";
import Frame from "blume/components/content/Frame.astro";
import GithubInfo from "blume/components/content/GithubInfo.astro";
import Panel from "blume/components/content/Panel.astro";
import ParamField from "blume/components/content/ParamField.astro";
import Prompt from "blume/components/content/Prompt.astro";
import RequestExample from "blume/components/content/RequestExample.astro";
import ResponseExample from "blume/components/content/ResponseExample.astro";
import ResponseField from "blume/components/content/ResponseField.astro";
import Step from "blume/components/content/Step.astro";
import Steps from "blume/components/content/Steps.astro";
import Tab from "blume/components/content/Tab.astro";
import Tabs from "blume/components/content/Tabs.astro";
import Tile from "blume/components/content/Tile.astro";
import Tooltip from "blume/components/content/Tooltip.astro";
import TreeRoot from "blume/components/content/Tree.astro";
import TreeFile from "blume/components/content/TreeFile.astro";
import TreeFolder from "blume/components/content/TreeFolder.astro";
import TypeTable from "blume/components/content/TypeTable.astro";
import View from "blume/components/content/View.astro";
import Visibility from "blume/components/content/Visibility.astro";
import YouTube from "blume/components/content/YouTube.astro";
import Icon from "blume/components/Icon.astro";
import LocaleLinks from "blume/components/layout/LocaleLinks.astro";
import NarrationPlayer from "blume/components/layout/NarrationPlayer.astro";
import ViewSwitcher from "blume/components/content/ViewSwitcher.astro";
import ApiOverview from "blume/components/openapi/ApiOverview.astro";
import ApiTagOperations from "blume/components/openapi/ApiTagOperations.astro";
import Operation from "blume/components/openapi/Operation.astro";
${mathImport}import { mdxComponents as userMdx, layoutOverrides } from "../generated/components.ts";`,
    map: `{
  Accordion,
  AccordionItem,
  ApiEndpoint,
  ApiOverview,
  ApiPlayground,
  ApiRail,
  ApiTagOperations,
  AutoTypeTable,
  Badge,
  Blog,
  Callout,
  Card,
  CardGroup,
  Changelog,
  CodeBlock,
  CodeGroup,
  Color,
  Column,
  Columns,
  Component,
  Diff,
  Expandable,
  FileTree,
  Frame,
  GithubInfo,
  Icon,
  Operation,
  Panel,
  ParamField,
  Prompt,
  RequestExample,
  ResponseExample,
  ResponseField,
  Step,
  Steps,
  Tab,
  Tabs,
  Tile,
  Tooltip,
  Tree,
  TypeTable,
  View,
  Visibility,
  YouTube,
  ${mathEntry}...userMdx,
}`,
  };
};

export const catchAllPageTemplate = (options: {
  exportEpub: boolean;
  exportPdf: boolean;
  mathEnabled: boolean;
  /**
   * Whether the sidebar defers collapsed sections to prerendered fragments
   * (see `navFragmentTemplate`); true when some group renders as a
   * disclosure or a drill-in panel.
   */
  navFragments?: boolean;
  /** Serialize the island-hooks snapshot; only needed when React is enabled. */
  needsReact: boolean;
}): string => {
  const { imports: componentImports, map: componentMap } =
    contentComponentsSource(options.mathEnabled);

  // The island-hooks snapshot (config + navigation + page) for `blume/hooks`.
  const clientData = options.needsReact
    ? "\n  clientData={{ config: data.config, navigation, page: { route, title: seo.title ?? title } }}"
    : "";

  return `---
// Generated by Blume. Do not edit.
import { getEntry, render } from "astro:content";
import { pageModeLayout } from "blume/core/page-modes.ts";
import type { CollectionKey } from "astro:content";
import RootLayout from "blume/components/layout/RootLayout.astro";
import PostByline from "blume/components/layout/PostByline.astro";
import PostMeta from "blume/components/layout/PostMeta.astro";
import { withBase, withMountedBase } from "blume/components/islands/base-path.ts";
import { mountBasePath, stripBasePath } from "blume/core/base-path.ts";
import { routeSetFor, servesRoute } from "blume/core/locale-links.ts";
import { resolveLocalizable } from "blume/core/localizable.ts";
import { resolveSlot } from "blume/components/layout/overrides.ts";
${componentImports}
import data from "blume:data";

const Color = Object.assign(ColorRoot, { Item: ColorItem, Row: ColorRow });
const Tree = Object.assign(TreeRoot, { File: TreeFile, Folder: TreeFolder });

// Docs content is file-based and always prerendered, even in server output
// (where only endpoints like /api/ask render on demand). Without this, server
// builds would render this route on demand and ignore getStaticPaths, leaving
// the entry id undefined.
export const prerender = true;

const components = ${componentMap};

export function getStaticPaths() {
  return data.routes.map((route) => ({
    params: { slug: route.path === "/" ? undefined : route.path.slice(1) },
    props: {
      alternates: route.alternates,
      collection: route.collection,
      contentType: route.contentType,
      editUrl: route.editUrl,
      entryId: route.entryId,
      fallback: route.fallback,
      hreflang: route.hreflang,
      indexable: route.indexable,
      lastModified: route.lastModified,
      published: route.published,
      locale: route.locale,
      monolingual: route.monolingual,
      route: route.path,
      title: route.title,
      version: route.version,
      versionAlternates: route.versionAlternates,
    },
  }));
}

const { entryId, collection, contentType, route, title, indexable, editUrl, lastModified, published, locale, alternates, hreflang, fallback, monolingual, version, versionAlternates } = Astro.props;
const entry = await getEntry(collection as CollectionKey, entryId);
if (!entry) {
  return new Response(null, { status: 404 });
}
const { Content, headings: allHeadings, remarkPluginFrontmatter } = await render(entry);
// \`[!toc]\`-marked headings render on the page but stay out of the table of
// contents; the heading plugin reports their slugs through the render's
// frontmatter (see markdown/heading-anchors.ts). Only the plugin's array
// counts: \`frontmatter.extend\` can declare the same key, and on a page with
// no headings that user-supplied value would pass straight through.
// A page written in \`<View>\` blocks gets their picker above the content;
// the views plugin lists them through the render's frontmatter (see
// markdown/views.ts), and only a list of titled entries counts.
// A page with \`seo.faq: true\` gets a FAQPage node from its question
// headings, which the FAQ plugin reports the same way (see markdown/faq.ts).
const faqRaw = remarkPluginFrontmatter?.${FAQ_KEY};
const faq = Array.isArray(faqRaw) ? faqRaw : undefined;
const viewsRaw = remarkPluginFrontmatter?.${VIEWS_KEY};
const views = Array.isArray(viewsRaw)
  ? viewsRaw.filter((view) => typeof view?.title === "string")
  : [];
const tocHiddenRaw = remarkPluginFrontmatter?.${TOC_HIDDEN_KEY};
const tocHidden = new Set(Array.isArray(tocHiddenRaw) ? tocHiddenRaw : []);
// A heading holding a \`<Badge>\` lists without the badge's text, which the
// heading plugin reports by slug the same way.
const tocTextRaw = remarkPluginFrontmatter?.${TOC_TEXT_KEY};
const tocText = tocTextRaw && typeof tocTextRaw === "object" ? tocTextRaw : {};
const headings = (
  tocHidden.size > 0
    ? allHeadings.filter((heading) => !tocHidden.has(heading.slug))
    : allHeadings
).map((heading) =>
  typeof tocText[heading.slug] === "string"
    ? { ...heading, text: tocText[heading.slug] }
    : heading
);
// An untitled page's opening \`# Heading\` is its title, so the title-heading
// plugin drops it from the body and reports its id here: the title \`<h1>\`
// below takes it, so links to the heading's anchor still land (see
// markdown/title-heading.ts).
const titleIdRaw = remarkPluginFrontmatter?.${TITLE_ID_KEY};
const titleId = typeof titleIdRaw === "string" ? titleIdRaw : undefined;
const frontmatter = entry.data;

const seo = frontmatter.seo;
const base = data.config.site ? data.config.site.replace(/\\/$/, "") : null;

// Percent-encode the route-derived path (the sitemap convention): a Unicode
// slug (\`/api/größe\`) is not legal in a raw URI, and crawlers compare
// canonical against the sitemap's encoded <loc> byte-for-byte.
const ogPath = data.config.og.enabled
  ? encodeURI(\`/og/\${route === "/" ? "index" : route.slice(1)}.png\`)
  : null;
// Root-relative paths carry the deployment base (the page is served under it),
// and the site too once it's known: \`site + base + path\`. \`seo.image\` may be
// an external URL, which passes through verbatim (mirrors PageLayout). An
// authored image keeps a base written by hand; the generated card is always
// mounted under it.
const absoluteOg = (path: string, based: (path: string) => string) =>
  path.startsWith("/") ? \`\${base ?? ""}\${based(path)}\` : path;
// The page's own image, else the site's default for its locale.
const selectedOgImage =
  seo.image ??
  (data.config.og.image && resolveLocalizable(data.config.og.image, locale, data.config.i18n?.defaultLocale));
const ogImage = selectedOgImage
  ? absoluteOg(selectedOgImage, withBase)
  : ogPath && absoluteOg(ogPath, withMountedBase);
// Blume's generated card has known dimensions the layout can declare; an
// authored image could be any size or format, so it gets none.
const ogGenerated = !selectedOgImage && Boolean(ogPath);

// X attribution: the site's account, plus a creator the page can claim for
// itself (a guest post crediting its own author) over the configured default.
const x = { ...data.config.x, ...(seo.x?.creator ? { creator: seo.x.creator } : {}) };

const basedRoute = withMountedBase(route);

// Locale resolution. With i18n on, pick the active locale's nav + dictionary,
// build hreflang alternates, and derive the language-switcher targets.
const i18n = data.config.i18n;
const localePrefix = (codeArg: string) =>
  i18n && codeArg === i18n.defaultLocale && i18n.hideDefaultLocalePrefix
    ? ""
    : \`/\${codeArg}\`;
const localizeRoute = (logical: string, codeArg: string) => {
  const prefix = localePrefix(codeArg);
  if (!prefix) {
    return logical;
  }
  return logical === "/" ? prefix : \`\${prefix}\${logical}\`;
};
const stripLocale = (path: string, codeArg: string) => {
  const prefix = localePrefix(codeArg);
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) || "/" : path;
};

// Version resolution. An archived page renders its snapshot's navigation tree,
// points its canonical at the latest equivalent (unless configured otherwise),
// and shows the old-version notice.
const versionsConfig = data.config.versions;
const archived = versionsConfig && version
  ? (versionsConfig.archived.find((v) => v.id === version) ?? null)
  : null;
const latestVersionAlt = (versionAlternates ?? []).find((alt) => alt.version === "");

const navigation = version
  ? (data.navigationByVersion[version]?.[i18n ? locale : ""] ?? data.navigation)
  : i18n
    ? (data.navigationByLocale[locale] ?? data.navigation)
    : data.navigation;
const ui = i18n ? (data.uiByLocale[locale] ?? data.ui) : data.ui;
const localeMeta = i18n ? i18n.locales.find((l) => l.code === locale) : null;
const dir = localeMeta?.dir ?? "ltr";
const htmlLang = i18n ? locale : "en";
// A fallback page renders the fallback locale's content, so its text direction
// follows that language — not the (mirrored) page locale.
const contentLocale =
  fallback && i18n?.fallbackLocale ? i18n.fallbackLocale : locale;
// "Listen to this page", unless the page opts out. The spoken cues are read
// between the content's own sentences, so they come from the content's
// language (a fallback page's), while the player's labels follow the page.
// A \`custom\` or \`frame\` page brings its own heading: no title, description,
// or narration player above its content.
const pageChrome = pageModeLayout(frontmatter.mode).chrome;
// A blog post, typed in its front matter or by \`content.defaultType\`: its
// date, reading time, tags, authors, and cover frame its title (see PostMeta
// and PostByline) unless its \`mode\` brings its own chrome.
const post = (data.blog?.posts ?? []).find((entry) => entry.route === route);
const blogPost = pageChrome ? (post ?? null) : null;
const narration = pageChrome && frontmatter.narration ? data.config.narration : null;
const narrationCues = (i18n ? (data.uiByLocale[contentLocale] ?? data.ui) : data.ui).narration;
const contentDir = i18n
  ? (i18n.locales.find((l) => l.code === contentLocale)?.dir ?? "ltr")
  : "ltr";
// The root route keeps its trailing slash (\`https://site/\`) so canonical and
// hreflang URLs byte-match the sitemap's <loc> for the home page.
const absolute = (path: string) => base + withMountedBase(path);

// A fallback page renders the fallback locale's page at this locale's URL, so
// its canonical names the page it copies, and search engines never rank the
// copy against the original.
const fallbackSource =
  fallback && i18n?.fallbackLocale
    ? (alternates ?? []).find((alt) => alt.locale === i18n.fallbackLocale)
    : undefined;
// The page it copies, when that page is archived too, points on to the latest
// docs; the copy names that final page directly, the fallback locale's
// version of the latest one, so the canonical is never a chain.
const fallbackLatest =
  fallbackSource && archived && archived.canonical === "latest" && latestVersionAlt
    ? (data.routes.find((entry) => entry.path === latestVersionAlt.path)?.alternates ?? []).find(
        (alt) => alt.locale === i18n?.fallbackLocale
      )
    : undefined;
const fallbackTarget = fallbackLatest ?? fallbackSource;
// An archived page defaults its canonical to the same page in the latest docs
// when that page still exists — search engines treat the live page as
// authoritative without deindexing version-only content. A page's own
// \`seo.canonical\` always wins, and \`canonical: "self"\` keeps the default.
const canonical =
  seo.canonical ??
  (fallbackTarget && base
    ? absolute(fallbackTarget.path)
    : archived && archived.canonical === "latest" && latestVersionAlt && base
    ? absolute(latestVersionAlt.path)
    : base
      ? \`\${base}\${basedRoute === "/" ? "/" : encodeURI(basedRoute)}\`
      : null);
const effectiveNoindex = Boolean(seo.noindex) || (archived?.noindex ?? false);

// hreflang names only indexable translations (see \`hreflangAlternates\`).
const localeAlternates =
  i18n && base
    ? (hreflang ?? []).map((alt) => ({ hreflang: alt.locale, href: absolute(alt.path) }))
    : [];
const defaultAlt = i18n ? (hreflang ?? []).find((alt) => alt.locale === i18n.defaultLocale) : null;
const xDefault = defaultAlt && base ? absolute(defaultAlt.path) : null;

// \`route\` arrives with \`basePath\` already applied, so the locale segment it
// carries sits *after* the base (\`/docs/ja/guide\`), while \`localePrefix\` is
// base-less (\`/ja\`). Stripping and re-adding a locale therefore happen in
// base-less space, with the base re-applied at the end — the same
// \`mountBasePath(basePath, localizeRoute(...))\` composition the manifest uses to
// build every real route. Done in based space, \`stripLocale\` matches nothing
// and \`localizeRoute\` prepends a second prefix (\`/ja/docs/ja/guide\`). Only a
// switcher entry for a locale with no real translation reaches this fallback:
// a partially translated hand-written page for its missing locales, or a
// generated reference (which has no \`alternates\` at all) for every locale
// but its own.
const mountLocalized = (logical: string, codeArg: string) =>
  mountBasePath(data.config.basePath, localizeRoute(logical, codeArg));
const logicalRoute = i18n
  ? stripLocale(stripBasePath(data.config.basePath, route), locale)
  : route;
// A page from a one-language source (GitHub Releases) gets no switcher: every
// other locale would only repeat the same text. A locale with no real
// translation links the page's fallback copy, which exists only while
// fallbacks are on; where nothing is served at that URL (\`fallbackLocale:
// null\`), the locale is left out rather than linked to a 404.
const localeSwitch = i18n && !monolingual
  ? i18n.locales.flatMap((l) => {
      const alt = (alternates ?? []).find((x) => x.locale === l.code);
      const href = alt ? alt.path : mountLocalized(logicalRoute, l.code);
      return alt || servesRoute(routeSetFor(data.routes), href)
        ? [{
            code: l.code,
            current: l.code === locale,
            dir: l.dir,
            href,
            label: l.label,
            untranslated: !alt,
          }]
        : [];
    })
  : [];

// Version switcher + old-version notice. The switcher auto-populates from the
// versions config as a \`kind: "version"\` selector; a user-declared version
// selector in \`navigation.selectors\` suppresses it (theirs renders instead).
// Fallback version roots compose like real routes — \`{basePath}/{locale?}/{id}\`
// (manifest \`versionAlternates\` paths arrive with the base already applied).
const versionRootFor = (id: string) => {
  const logical = id ? \`/\${id}\` : "/";
  return i18n
    ? mountLocalized(logical, locale)
    : mountBasePath(data.config.basePath, logical);
};
const samePageSwitch = versionsConfig
  ? versionsConfig.switcher.redirect === "same-page"
  : true;
const userHasVersionSelector = navigation.selectors.some(
  (selector) => selector.kind === "version"
);
const versionSelector =
  versionsConfig && !userHasVersionSelector
    ? {
        items: [
          {
            id: "",
            label: versionsConfig.current.label,
            tag: versionsConfig.current.badge,
          },
          ...versionsConfig.archived.map((v) => ({
            id: v.id,
            label: v.label ?? v.id,
            tag: undefined,
          })),
        ].map((entry) => {
          const alt = (versionAlternates ?? []).find(
            (a) => a.version === entry.id
          );
          return {
            label: entry.label,
            path: samePageSwitch && alt ? alt.path : versionRootFor(entry.id),
            ...(entry.tag ? { tag: entry.tag } : {}),
          };
        }),
        kind: "version" as const,
        label: ui.versions.switcher,
      }
    : null;

const versionNotice =
  archived && archived.banner !== false
    ? {
        latestHref: latestVersionAlt
          ? latestVersionAlt.path
          : versionRootFor(""),
        latestLabel: ui.versions.latest,
        message:
          typeof archived.banner === "string"
            ? archived.banner
            : ui.versions.notice.replace(
                "{version}",
                archived.label ?? archived.id
              ),
      }
    : null;

// The whole page shell is overridable via \`layout.Layout\`; it receives the same
// props as the built-in RootLayout, plus the \`layout\` map for its inner slots.
const LayoutComponent = resolveSlot(layoutOverrides.Layout, RootLayout);
---

<LayoutComponent
  site={{ title: data.config.title, description: data.config.description }}
  layout={layoutOverrides}${clientData}
  logo={data.config.logo}
  mcp={data.config.mcp}
  favicon={data.config.favicon}
  appleIcon={data.config.appleIcon}
  banner={data.config.banner}
  analytics={data.config.analytics}
  imageZoom={data.config.imageZoom}
  codeWrap={data.config.codeWrap}
  navigation={navigation}
  locale={htmlLang}
  dir={dir}
  contentDir={contentDir}
  contentLocale={contentLocale}
  ui={ui}
  localeAlternates={localeAlternates}
  xDefault={xDefault}
  localeSwitch={localeSwitch}
  versionSelector={versionSelector}
  versionNotice={versionNotice}
  searchVersion={versionsConfig ? version : null}
  page={{ title: seo.title ?? title, description: seo.description ?? frontmatter.description, route }}
  headings={headings}
  toc={data.config.toc}
  dateFormat={data.config.dateFormat}
  themeMode={data.config.theme.mode}
  fontCssVars={data.fontCssVars}
  searchEnabled={data.config.search.enabled}
  indexable={indexable}
  ogImage={ogImage}
  ogGenerated={ogGenerated}
  x={x}
  canonical={canonical}
  editUrl={editUrl}
  feedback={data.config.feedback}
  feedbackComments={data.config.feedbackComments}
  pagination={frontmatter.pagination}
  related={frontmatter.related}
  search={frontmatter.search}
  exportPdf={${options.exportPdf}}
  exportEpub={${options.exportEpub}}${
    options.navFragments
      ? `
  navFragmentBase={withMountedBase(\`/blume-nav/\${version || "current"}/\${i18n && localePrefix(locale) ? locale : "default"}\`)}`
      : ""
  }
  openInChat={data.config.openInChat}
  feeds={data.feeds}
  discovery={data.config.discovery}
  siteUrl={data.config.site}
  pageType={post ? "blog" : (frontmatter.type ?? contentType)}
  apiRail={remarkPluginFrontmatter?.${API_RAIL_KEY} === true}
  pageMode={frontmatter.mode}
  published={frontmatter.date ?? frontmatter.changelog?.date ?? published}
  authors={frontmatter.authors}
  faq={faq}
  lastModified={lastModified}
  noindex={effectiveNoindex}
  structuredDataEnabled={data.config.structuredData}
>
  {blogPost && <PostMeta locale={htmlLang} post={blogPost} strings={ui.blog} />}
  {pageChrome && <h1 id={titleId}>{title}</h1>}
  {pageChrome && frontmatter.description && <p class="text-lg text-muted-foreground">{frontmatter.description}</p>}
  {blogPost && <PostByline post={blogPost} />}
  {narration && (
    <NarrationPlayer
      audioBase={narration.generated ? withMountedBase("/blume-narration/audio/") : undefined}
      cues={narrationCues}
      lang={i18n ? contentLocale : htmlLang}
      manifest={narration.generated ? withMountedBase(encodeURI(\`/blume-narration/\${route === "/" ? "index" : route.slice(1)}.json\`)) : undefined}
      strings={ui.narration}
    />
  )}
  {views.length > 1 && <ViewSwitcher label={ui.content.selectView} views={views} />}
  <LocaleLinks locale={locale}>
    <Content components={components} />
  </LocaleLinks>
</LayoutComponent>
`;
};

/**
 * Generate `.blume/src/pages/changelog.astro` — the changelog index. Collects
 * every `type: changelog` entry, sorts newest-first, and lists them grouped by
 * year: one row per release with its title (linked to the entry's own page),
 * its `category` tag, and its date. Bodies are deliberately not rendered — a
 * long-lived project's index otherwise grows past what an agent can read in
 * one context window (and what a reader will scroll), while every entry
 * already has a page of its own. Only written by
 * {@link generateAstroProject} when changelog entries exist.
 */
export const changelogIndexTemplate = (options: {
  exportEpub: boolean;
  exportPdf: boolean;
  /** Serialize the island-hooks snapshot; only needed when React is enabled. */
  needsReact: boolean;
}): string => {
  const clientData = options.needsReact
    ? '\n  clientData={{ config: data.config, navigation: data.navigation, page: { route: "/changelog", title: pageTitle } }}'
    : "";

  return `---
// Generated by Blume. Do not edit.
import RootLayout from "blume/components/layout/RootLayout.astro";
import Changelog from "blume/components/content/Changelog.astro";
import { withBase, withMountedBase } from "blume/components/islands/base-path.ts";
import { resolveSlot } from "blume/components/layout/overrides.ts";
import { resolveLocalizable } from "blume/core/localizable.ts";
import { layoutOverrides } from "../generated/components.ts";
import data from "blume:data";

export const prerender = true;

// The changelog is an unlocalized route, so its chrome renders in the default
// locale's dictionary and direction (\`data.ui\` is the default locale's resolved
// dictionary), mirroring the catch-all's locale wiring.
const i18n = data.config.i18n;
const localeMeta = i18n
  ? i18n.locales.find((l) => l.code === i18n.defaultLocale)
  : null;
const dir = localeMeta?.dir ?? "ltr";
const htmlLang = i18n ? i18n.defaultLocale : "en";

const base = data.config.site ? data.config.site.replace(/\\/$/, "") : null;
// The canonical URL carries the deployment base (the page is served under it),
// matching how the catch-all canonicalizes via \`withMountedBase(route)\`.
const basedRoute = withMountedBase("/changelog");
const canonical = base ? base + basedRoute : null;

// The site's default image, else the generated OG card for this route (the /og
// endpoint emits it alongside the content-route cards), absolutized like the
// catch-all's so crawlers get a full URL when the site is known.
const defaultOgImage =
  data.config.og.image && resolveLocalizable(data.config.og.image, htmlLang, i18n?.defaultLocale);
const ogPath = data.config.og.enabled ? withMountedBase("/og/changelog.png") : null;
const ogImage = defaultOgImage
  ? defaultOgImage.startsWith("/")
    ? (base ?? "") + withBase(defaultOgImage)
    : defaultOgImage
  : ogPath && base ? base + ogPath : ogPath;

// The page chrome (h1, title, description) comes from the translatable
// \`changelog\` group, which carries the \`changelog\` config's title and
// description when it sets them; optional chaining tolerates a
// not-yet-regenerated data snapshot from before these keys existed. The list
// itself is \`<Changelog />\`, the same component an authored page can place to
// put prose above it.
const changelogTitle = data.ui.changelog?.title ?? "Changelog";
const changelogDescription =
  data.ui.changelog?.description ??
  "Product updates, new features, and fixes from every release.";
// The layout suffixes "- {site title}" itself, so the page title is just the
// changelog's own name — prefixing the site title too would double it
// ("Acme Changelog - Acme").
const pageTitle = changelogTitle;

const LayoutComponent = resolveSlot(layoutOverrides.Layout, RootLayout);
---

<LayoutComponent
  site={{ title: data.config.title, description: data.config.description }}
  layout={layoutOverrides}${clientData}
  logo={data.config.logo}
  mcp={data.config.mcp}
  favicon={data.config.favicon}
  appleIcon={data.config.appleIcon}
  banner={data.config.banner}
  analytics={data.config.analytics}
  imageZoom={data.config.imageZoom}
  codeWrap={data.config.codeWrap}
  navigation={data.navigation}
  locale={htmlLang}
  dir={dir}
  ui={data.ui}
  page={{
    title: pageTitle,
    description: changelogDescription,
    route: "/changelog",
  }}
  headings={[]}
  toc={data.config.toc}
  contentLayout="bare"
  themeMode={data.config.theme.mode}
  fontCssVars={data.fontCssVars}
  searchEnabled={data.config.search.enabled}
  indexable={true}
  ogImage={ogImage}
  ogGenerated={!defaultOgImage && Boolean(ogImage)}
  x={data.config.x}
  canonical={canonical}
  exportPdf={${options.exportPdf}}
  exportEpub={${options.exportEpub}}
  openInChat={data.config.openInChat}
  feeds={data.feeds}
  discovery={data.config.discovery}
  siteUrl={data.config.site}
  lastModified={data.changelogModified}
  noindex={false}
  structuredDataEnabled={data.config.structuredData}
>
  <h1>{changelogTitle}</h1>
  <p class="text-lg text-muted-foreground">{changelogDescription}</p>
  <Changelog />
</LayoutComponent>
`;
};

/**
 * Generate the blog's pages: `.blume/src/pages/blog.astro`, the index of
 * every post (newest first, grouped by year, with the tag filter above), or
 * with `tags`, `.blume/src/pages/blog/tags/[tag].astro`, a page per tag
 * listing that tag's posts. Both render `<Blog />` under the translatable
 * `blog` strings, which carry the `blog` config's title and description.
 * Written by {@link generateAstroProject} when the site has blog posts.
 */
export const blogPageTemplate = (options: {
  exportEpub: boolean;
  exportPdf: boolean;
  /** Serialize the island-hooks snapshot; only needed when React is enabled. */
  needsReact: boolean;
  /**
   * Write the tag page, skipping the tags whose route a user page already
   * owns (by slug).
   */
  tags?: { taken: string[] };
}): string => {
  const tagPage = options.tags !== undefined;

  const clientData = options.needsReact
    ? "\n  clientData={{ config: data.config, navigation: data.navigation, page: { route, title: pageTitle } }}"
    : "";

  const paths = tagPage
    ? `
// One page per tag the index lists, less any a user page already owns.
// (Astro runs getStaticPaths in its own scope: only imports reach it.)
export function getStaticPaths() {
  const taken = new Set<string>(${JSON.stringify(options.tags?.taken ?? [])});
  return (data.blog?.tags ?? [])
    .filter((tag) => !taken.has(tag.slug))
    .map((tag) => ({ params: { tag: tag.slug }, props: { label: tag.label } }));
}

const { tag } = Astro.params;
const { label } = Astro.props;
const route = blogTagRoute(tag);
`
    : `
const route = BLOG_INDEX_ROUTE;
`;

  return `---
// Generated by Blume. Do not edit.
import RootLayout from "blume/components/layout/RootLayout.astro";
import Blog from "blume/components/content/Blog.astro";
import { withBase, withMountedBase } from "blume/components/islands/base-path.ts";
import { resolveSlot } from "blume/components/layout/overrides.ts";
import { ${tagPage ? "blogTagRoute" : "BLOG_INDEX_ROUTE"} } from "blume/core/blog.ts";
import { resolveLocalizable } from "blume/core/localizable.ts";
import { layoutOverrides } from "${tagPage ? "../../../" : "../"}generated/components.ts";
import data from "blume:data";

export const prerender = true;
${paths}
// Like the changelog, the blog's pages are unlocalized routes: their chrome
// renders in the default locale's dictionary and direction.
const i18n = data.config.i18n;
const localeMeta = i18n
  ? i18n.locales.find((l) => l.code === i18n.defaultLocale)
  : null;
const dir = localeMeta?.dir ?? "ltr";
const htmlLang = i18n ? i18n.defaultLocale : "en";

const base = data.config.site ? data.config.site.replace(/\\/$/, "") : null;
const basedRoute = withMountedBase(route);
const canonical = base ? base + encodeURI(basedRoute) : null;

// The site's default image, else the generated OG card for this route.
const defaultOgImage =
  data.config.og.image && resolveLocalizable(data.config.og.image, htmlLang, i18n?.defaultLocale);
const ogPath = data.config.og.enabled
  ? withMountedBase(encodeURI(\`/og\${route}.png\`))
  : null;
const ogImage = defaultOgImage
  ? defaultOgImage.startsWith("/")
    ? (base ?? "") + withBase(defaultOgImage)
    : defaultOgImage
  : ogPath && base ? base + ogPath : ogPath;

// The \`blog\` strings carry the \`blog\` config's title and description;
// optional chaining tolerates a not-yet-regenerated data snapshot.
const blogTitle = data.ui.blog?.title ?? "Blog";
const blogDescription =
  data.ui.blog?.description ?? "News, updates, and stories from the team.";
${
  tagPage
    ? `const heading = (data.ui.blog?.tagged ?? "Posts tagged “{tag}”").replace("{tag}", () => label);
const pageTitle = \`\${heading} - \${blogTitle}\`;`
    : `const heading = blogTitle;
const pageTitle = blogTitle;`
}

const LayoutComponent = resolveSlot(layoutOverrides.Layout, RootLayout);
---

<LayoutComponent
  site={{ title: data.config.title, description: data.config.description }}
  layout={layoutOverrides}${clientData}
  logo={data.config.logo}
  mcp={data.config.mcp}
  favicon={data.config.favicon}
  appleIcon={data.config.appleIcon}
  banner={data.config.banner}
  analytics={data.config.analytics}
  imageZoom={data.config.imageZoom}
  codeWrap={data.config.codeWrap}
  navigation={data.navigation}
  locale={htmlLang}
  dir={dir}
  ui={data.ui}
  page={{
    title: pageTitle,
    description: blogDescription,
    route,
  }}
  headings={[]}
  toc={data.config.toc}
  contentLayout="bare"
  themeMode={data.config.theme.mode}
  fontCssVars={data.fontCssVars}
  searchEnabled={data.config.search.enabled}
  indexable={true}
  ogImage={ogImage}
  ogGenerated={!defaultOgImage && Boolean(ogImage)}
  x={data.config.x}
  canonical={canonical}
  exportPdf={${options.exportPdf}}
  exportEpub={${options.exportEpub}}
  openInChat={data.config.openInChat}
  feeds={data.feeds}
  discovery={data.config.discovery}
  siteUrl={data.config.site}
  noindex={false}
  structuredDataEnabled={data.config.structuredData}
>
  <h1>{heading}</h1>
  <p class="text-lg text-muted-foreground">{blogDescription}</p>
  <Blog${tagPage ? " tag={tag}" : ""} />
</LayoutComponent>
`;
};

/**
 * Generate `.blume/src/pages/404.astro`: the default not-found page. Rendered
 * through `PageLayout` (header + search, no sidebar) so it stays consistent with
 * the rest of the site, with copy pulled from the translatable `notFound` UI
 * strings. Written at Astro's reserved `src/pages/404.astro` path so static
 * builds emit `dist/404.html` and the dev server serves it for unmatched routes.
 * Skipped by the generator when a user `pages/404.astro` already occupies the
 * `/404` route, so projects can fully override it.
 */
export const notFoundPageTemplate = (): string => `---
// Generated by Blume. Do not edit. Override by adding \`pages/404.astro\`.
import Icon from "blume/components/Icon.astro";
import PageLayout from "blume/components/layout/PageLayout.astro";
import { withMountedBase } from "blume/components/islands/base-path.ts";
import { mountBasePath } from "blume/core/base-path.ts";
import data from "blume:data";

export const prerender = true;

const nf = data.ui.notFound;

// The 404 page is an unlocalized route, so its chrome renders in the default
// locale's dictionary and direction (\`data.ui\` is the default locale's resolved
// dictionary), mirroring the catch-all's locale wiring.
const i18n = data.config.i18n;
const localeMeta = i18n
  ? i18n.locales.find((l) => l.code === i18n.defaultLocale)
  : null;
const dir = localeMeta?.dir ?? "ltr";
const htmlLang = i18n ? i18n.defaultLocale : "en";

// Recovery links, so a reader — or an agent that followed a stale URL — can
// get back on track without guessing: every top-level section, then the
// machine-readable indexes the build emits (the sitemap only exists with a
// \`deployment.site\`; llms.txt only when \`agents.llmsTxt\` is on). Tabs link to
// their resolved target when the section has no index page of its own.
const suggestions = [
  ...data.navigation.tabs.map((tab) => ({
    href: withMountedBase(tab.href ?? tab.path),
    label: tab.label,
  })),
  ...(data.config.discovery.sitemap
    ? [{ href: withMountedBase("/sitemap.xml"), label: nf.sitemap }]
    : []),
  ...(data.config.discovery.llmsTxt
    ? [{ href: withMountedBase("/llms.txt"), label: nf.llms }]
    : []),
];

// Every host serves this one page for any missing URL, so a reader who
// mistyped \`/ar/…\` would get the default locale's message. The other locales'
// copy rides along, and the script below swaps it in when the URL's first
// segment past the site's base names one of them — the message, its language
// and direction, the tab title, and the home link (to that locale's root).
// Localized routes sit under both bases (\`{deployment.base}/{basePath}/ar/…\`),
// so the script strips the two together, trailing slash included.
const { basePath } = data.config;
const siteRoot = withMountedBase(mountBasePath(basePath, "/"));
const localeBase = siteRoot.endsWith("/") ? siteRoot : siteRoot + "/";
const localized = Object.fromEntries(
  (i18n?.locales ?? [])
    .filter((l) => l.code !== i18n?.defaultLocale && data.uiByLocale[l.code])
    .map((l) => {
      const strings = data.uiByLocale[l.code].notFound;
      return [
        l.code,
        {
          description: strings.description,
          dir: l.dir ?? "ltr",
          home: strings.home,
          homeHref: withMountedBase(mountBasePath(basePath, "/" + l.code)),
          suggestions: strings.suggestions,
          title: strings.title,
        },
      ];
    })
);
const localizedJson = JSON.stringify(localized).replaceAll("<", "\\\\u003c");
---

<PageLayout
  site={{ title: data.config.title, description: data.config.description }}
  logo={data.config.logo}
  favicon={data.config.favicon}
  appleIcon={data.config.appleIcon}
  banner={data.config.banner}
  analytics={data.config.analytics}
  navigation={data.navigation}
  page={{ title: nf.title, route: "/404" }}
  themeMode={data.config.theme.mode}
  fontCssVars={data.fontCssVars}
  searchEnabled={data.config.search.enabled}
  locale={htmlLang}
  dir={dir}
  ui={data.ui}
  noindex={true}
>
  <div
    class="mx-auto grid w-full max-w-5xl gap-12 px-6 py-20 sm:py-28 md:grid-cols-[3fr_2fr] md:gap-16 lg:gap-24 lg:py-36"
    data-base={localeBase}
    data-blume-not-found
  >
    <div class="flex flex-col items-start">
      <p
        class="font-mono text-xs font-medium tracking-widest text-muted-foreground"
      >
        404
      </p>
      <h1
        class="mt-4 text-balance text-4xl font-semibold tracking-tight text-foreground sm:text-5xl"
        data-nf="title"
      >
        {nf.title}
      </h1>
      <p class="mt-4 max-w-md text-pretty text-lg text-muted-foreground" data-nf="description">
        {nf.description}
      </p>
      <a
        class="mt-8 inline-flex items-center gap-1.5 rounded-full bg-accent py-2 pe-4 ps-3.5 text-sm font-medium text-accent-foreground transition-opacity hover:opacity-90"
        data-nf-home
        href={withMountedBase("/")}
      >
        <Icon class="rtl:-scale-x-100" name="arrow-left" size={14} />
        <span data-nf="home">{nf.home}</span>
      </a>
    </div>
    {
      suggestions.length > 0 && (
        <nav aria-label={nf.suggestions} class="md:border-s md:border-border md:ps-12 lg:ps-16" data-nf-suggestions>
          <h2 class="text-xs font-medium uppercase tracking-widest text-muted-foreground" data-nf="suggestions">
            {nf.suggestions}
          </h2>
          <ul class="mt-4 divide-y divide-border border-y border-border">
            {suggestions.map((link) => (
              <li>
                <a
                  class="group flex items-center justify-between gap-4 py-3 text-sm font-medium text-foreground transition-colors hover:text-accent"
                  href={link.href}
                >
                  <span>{link.label}</span>
                  <Icon
                    class="shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5"
                    name="arrow-right"
                    size={14}
                  />
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )
    }
  </div>
  <script id="blume-not-found-locales" is:inline type="application/json" set:html={localizedJson} />
  <script is:inline>
    (() => {
      const apply = () => {
        const root = document.querySelector("[data-blume-not-found]");
        const source = document.getElementById("blume-not-found-locales");
        if (!root || !source) {
          return;
        }
        const base = root.getAttribute("data-base") || "/";
        const path = location.pathname.startsWith(base)
          ? location.pathname.slice(base.length)
          : location.pathname.replace(/^\\/+/, "");
        const code = path.split("/")[0];
        const entry = JSON.parse(source.textContent || "{}")[code];
        if (!entry) {
          return;
        }
        root.setAttribute("lang", code);
        root.setAttribute("dir", entry.dir);
        for (const el of root.querySelectorAll("[data-nf]")) {
          el.textContent = entry[el.getAttribute("data-nf")];
        }
        root.querySelector("[data-nf-home]")?.setAttribute("href", entry.homeHref);
        root.querySelector("[data-nf-suggestions]")?.setAttribute("aria-label", entry.suggestions);
        document.title = entry.title;
      };
      apply();
      document.addEventListener("astro:page-load", apply);
    })();
  </script>
</PageLayout>
`;

/**
 * Generate `.blume/src/pages/404.md.ts`: the Markdown twin of the default 404
 * page, prerendered to `dist/404.md`. An agent that asked for a missing page
 * with `Accept: text/markdown` — or fetched a `.md` URL no page backs — gets
 * this body with the 404 status instead of the HTML shell; Vercel server
 * builds wire that into the routing config (`deploy/vercel-negotiation.ts`)
 * and Cloudflare server builds into the wrapper Worker
 * (`deploy/cloudflare-negotiation.ts`).
 * Same recovery links as the HTML page, absolute when the site URL is known:
 * the body is read out of context, so a relative link would leave the reader
 * guessing the host. Written alongside `404.astro` and skipped under the same
 * rule, so a project that owns `/404` owns both variants.
 */
export const notFoundMarkdownTemplate =
  (): string => `// Generated by Blume. Do not edit. Override by adding \`pages/404.astro\`.
import { withMountedBase } from "blume/components/islands/base-path.ts";
import { absoluteUrl } from "blume/core/site-url.ts";
import data from "blume:data";

export const prerender = true;

const nf = data.ui.notFound;

// Absolute for internal routes when the site is known; an external tab href
// passes through untouched.
const href = (path: string): string => {
  const based = withMountedBase(path);
  return data.config.site && based.startsWith("/") && !based.startsWith("//")
    ? absoluteUrl(data.config.site, based)
    : based;
};

// The recovery set of 404.astro: home, every top-level section (a tab links to
// its resolved target), then the machine-readable indexes that exist.
const links = [
  { href: href("/"), label: nf.home },
  ...data.navigation.tabs.map((tab) => ({
    href: href(tab.href ?? tab.path),
    label: tab.label,
  })),
  ...(data.config.discovery.sitemap
    ? [{ href: href("/sitemap.xml"), label: nf.sitemap }]
    : []),
  ...(data.config.discovery.llmsTxt
    ? [{ href: href("/llms.txt"), label: nf.llms }]
    : []),
  ...(data.config.discovery.api
    ? [{ href: href("/openapi.json"), label: nf.api }]
    : []),
];

const body = [
  "# " + nf.title,
  "",
  nf.description,
  "",
  "## " + nf.suggestions,
  "",
  ...links.map((link) => "- [" + link.label + "](" + link.href + ")"),
  "",
].join("\\n");

export function GET() {
  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      // ~4 characters per token; keep in sync with markdownTokenCount.
      "x-markdown-tokens": String(Math.ceil(body.length / 4)),
    },
  });
}
`;

/**
 * Generate `.blume/src/pages/404.json.ts`: the JSON twin of the default 404
 * page, prerendered to `dist/404.json` as RFC 9457 problem details. An agent
 * that asked for a missing page with `Accept: application/json` gets this body
 * with the 404 status instead of the HTML shell (Vercel and Cloudflare server
 * builds wire that into the deploy, like the Markdown twin). Same recovery links
 * as the other variants, carried as `links` and spelled out in `resolution`.
 * Written alongside `404.astro` and skipped under the same rule.
 */
export const notFoundJsonTemplate =
  (): string => `// Generated by Blume. Do not edit. Override by adding \`pages/404.astro\`.
import { problem } from "blume/ai/api/problem.ts";
import { withMountedBase } from "blume/components/islands/base-path.ts";
import { absoluteUrl } from "blume/core/site-url.ts";
import data from "blume:data";

export const prerender = true;

const nf = data.ui.notFound;

// Absolute for internal routes when the site is known; an external tab href
// passes through untouched.
const href = (path: string): string => {
  const based = withMountedBase(path);
  return data.config.site && based.startsWith("/") && !based.startsWith("//")
    ? absoluteUrl(data.config.site, based)
    : based;
};

// The recovery set of 404.astro: home, every top-level section (a tab links to
// its resolved target), then the machine-readable indexes that exist.
const links = [
  { href: href("/"), label: nf.home },
  ...data.navigation.tabs.map((tab) => ({
    href: href(tab.href ?? tab.path),
    label: tab.label,
  })),
  ...(data.config.discovery.sitemap
    ? [{ href: href("/sitemap.xml"), label: nf.sitemap }]
    : []),
  ...(data.config.discovery.llmsTxt
    ? [{ href: href("/llms.txt"), label: nf.llms }]
    : []),
  ...(data.config.discovery.api
    ? [{ href: href("/openapi.json"), label: nf.api }]
    : []),
];

const body = problem({
  code: "PAGE_NOT_FOUND",
  detail: nf.description,
  links,
  resolution: nf.suggestions + ": " + links.map((link) => link.href).join(", "),
  status: 404,
  title: nf.title,
});

export function GET() {
  return new Response(JSON.stringify(body, null, 2) + "\\n", {
    headers: { "Content-Type": "application/problem+json; charset=utf-8" },
  });
}
`;

/**
 * Generate the prerendered JSON docs API endpoints under
 * `.blume/src/pages/api/docs/`: the page index (`pages.json`), one JSON
 * document per page (`pages/[...route].json`), and the navigation tree
 * (`navigation.json`). Each is a thin wrapper over `blume/ai/api/handlers.ts`
 * reading the same snapshot the MCP server serves (`blume:mcp-data`), so the
 * REST and MCP answers can never diverge.
 */
export const apiPagesIndexTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import { pagesIndexResponse } from "blume/ai/api/handlers.ts";
import data from "blume:mcp-data";

export const prerender = true;

export function GET() {
  return pagesIndexResponse(data);
}
`;

export const apiPageTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import { pageParams, pageResponse } from "blume/ai/api/handlers.ts";
import data from "blume:mcp-data";

export const prerender = true;

export function getStaticPaths() {
  return pageParams(data);
}

export function GET({ props }: { props: { route: string } }) {
  return pageResponse(data, props.route);
}
`;

export const apiNavigationTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import { navigationResponse } from "blume/ai/api/handlers.ts";
import data from "blume:mcp-data";

export const prerender = true;

export function GET() {
  return navigationResponse(data);
}
`;

/**
 * Generate the live search endpoint (`.blume/src/pages/api/docs/search.ts`),
 * server output only: the REST twin of the MCP `search_docs` tool, over the
 * same snapshot and index.
 */
export const apiSearchTemplate = (): string =>
  `// Generated by Blume. Do not edit.
import type { APIRoute } from "astro";
import { createSearchHandler } from "blume/ai/api/handlers.ts";
import data from "blume:mcp-data";

export const prerender = false;

const handler = createSearchHandler(data);

export const GET: APIRoute = ({ request }) => handler(request);
`;

/**
 * Generate the API namespace's catch-all (`.blume/src/pages/api/[...path].ts`),
 * server output only: any `/api/…` request no endpoint answers gets an RFC
 * 9457 problem document with the 404 status instead of the HTML not-found
 * page. Static segments always beat the rest parameter, so `/api/ask`, the
 * search proxy, and every prerendered docs endpoint keep winning. The site
 * context is baked in so the resolution links are absolute when the site is
 * known.
 */
export const apiNotFoundTemplate = (context: {
  base: string;
  site: string | null;
}): string =>
  `// Generated by Blume. Do not edit.
import type { APIRoute } from "astro";
import { apiNotFoundResponse } from "blume/ai/api/handlers.ts";

export const prerender = false;

const context = ${JSON.stringify(context)};

export const ALL: APIRoute = ({ request }) => apiNotFoundResponse(request, context);
`;

/** The literal Astro hydration directive for an example's framework/client. */
const exampleDirective = (spec: ExampleSpec): string => {
  if (spec.framework === "astro" || !spec.client) {
    return "";
  }

  return spec.client === "only"
    ? `client:only="${spec.framework}" `
    : `client:${spec.client} `;
};

/** Filesystem-safe slug for an example's generated wrapper file. */
/**
 * A filesystem-safe, injective token for an example path. Distinct paths must
 * never share a wrapper file (`button.demo` vs `button-demo` used to collide),
 * so every non-alphanumeric character is hex-escaped rather than collapsed.
 */
export const exampleSlug = (path: string): string =>
  path.replaceAll(
    /[^a-zA-Z0-9]/gu,
    (char) => `_${(char.codePointAt(0) ?? 0).toString(16)}_`
  );

/**
 * Generate `.blume/src/generated/examples/<slug>.astro` — a wrapper that renders
 * one example live, with its hydration directive applied (none for `.astro`).
 * Mirrors the component-slot wrappers (`component-slots.ts`); `<Component>`
 * resolves these by path.
 */
export const exampleWrapperTemplate = (
  spec: ExampleSpec,
  /** The wrapper's directory, when its import must be relative (eject). */
  fromDir?: string
): string =>
  `---
// Generated by Blume. Do not edit.
import Example from ${JSON.stringify(importSpecifier(spec.file, fromDir))};
${wrapperPropsType("Example")}
---
<Example ${exampleDirective(spec)}{...Astro.props}><slot /></Example>
`;

/**
 * The route prefix `<Component />` preview frames are served under:
 * `{basePath}/blume-examples/<example path>`. `deployment.base` is layered on
 * top by Astro (components apply it with `withMountedBase`).
 */
export const examplesRouteBase = (basePath: string): string =>
  `${basePath}/blume-examples`;

/**
 * Generate `.blume/src/generated/examples.ts` — a map of example path to its live
 * wrapper component plus raw source and language for the code tab, and the route
 * base preview iframes point at. Reached by the shipped `Component.astro` and the
 * generated preview page via the `blume:examples` alias. Always written (an
 * empty object when there are no examples) so the alias resolves.
 */
export const exampleMapTemplate = (
  specs: ExampleSpec[],
  basePath: string
): string => {
  const base = `export const examplesBase = ${JSON.stringify(
    examplesRouteBase(basePath)
  )};`;

  if (specs.length === 0) {
    return `// Generated by Blume. Do not edit.
${base}
export const examples = {};
`;
  }

  const imports = specs
    .map(
      (spec, index) =>
        `import E${index} from "./examples/${exampleSlug(spec.path)}.astro";`
    )
    .join("\n");

  const entries = specs
    .map(
      (spec, index) =>
        `  ${JSON.stringify(spec.path)}: { Component: E${index}, code: ${JSON.stringify(
          spec.source
        )}, lang: ${JSON.stringify(spec.lang)} },`
    )
    .join("\n");

  return `// Generated by Blume. Do not edit.
${imports}
${base}
export const examples = {
${entries}
};
`;
};

/**
 * Generate the `<Component />` preview page — one prerendered route per
 * example under `{basePath}/blume-examples/`, rendered as a bare document
 * (no layout) that an iframe in the docs page embeds. The iframe boundary is
 * what isolates examples from the docs CSS: the only stylesheet here is the
 * example entry (`blume:examples-theme` — Tailwind, the Blume tokens, and the
 * user's configured examples css), so users can preview components styled by
 * their own design system (e.g. shadcn) with no prose styles bleeding in.
 *
 * The inline script mirrors the docs theme before first paint — same-document
 * reads of the parent's `data-theme` (same origin) with a MutationObserver for
 * live toggles — and sets both `data-theme` and a `dark` class so either
 * dark-mode convention works in user CSS. When the page is opened directly
 * (no parent), it falls back to the stored preference, then the OS setting.
 *
 * A second script reports the example's rendered height to the parent
 * (`blume:example-height` via postMessage) so the docs page can size the
 * preview pane to the content instead of guessing from the source line count.
 * A ResizeObserver keeps the report live, so examples that grow or shrink
 * after load (chat threads, accordions) stay in sync, and the frame re-reports
 * on request (`blume:example-height-request`) so a report posted before the
 * docs page's listener registered isn't lost.
 */
export const examplesPageTemplate = (): string =>
  `---
// Generated by Blume. Do not edit.
import { examples } from "blume:examples";
import "blume:examples-theme";
import ThirdPartyNotices from "blume/components/layout/ThirdPartyNotices.astro";

// Prerendered even in server output, like docs content.
export const prerender = true;

export const getStaticPaths = () =>
  Object.keys(examples).map((path) => ({ params: { path } }));

const { path } = Astro.params;
const entry = path ? examples[path] : undefined;
if (!entry) {
  return new Response(null, { status: 404 });
}
const Example = entry.Component;
---

<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>{path}</title>
    <ThirdPartyNotices />
    <script is:inline>
      (() => {
        const root = document.documentElement;
        const apply = (theme) => {
          root.dataset.theme = theme;
          root.classList.toggle("dark", theme === "dark");
        };
        // Blocked storage (a sandboxed or privacy-locked frame) throws on
        // access; it falls through to the OS setting like an unset preference.
        const stored = () => {
          let theme = null;
          try {
            theme = localStorage.getItem("blume-theme");
          } catch {}
          return (
            theme ??
            (matchMedia("(prefers-color-scheme: dark)").matches
              ? "dark"
              : "light")
          );
        };
        try {
          const host = window.parent.document.documentElement;
          apply(host.dataset.theme ?? stored());
          new MutationObserver(() => {
            apply(host.dataset.theme ?? stored());
          }).observe(host, { attributeFilter: ["data-theme"] });
        } catch {
          apply(stored());
        }
      })();
    </script>
  </head>
  <!-- Flex + margin:auto centers the example and, unlike place-items, keeps
       the top edge reachable when the example outgrows the frame. -->
  <body style="display:flex;min-height:100svh;padding:1.5rem">
    <div data-blume-example style="margin:auto"><Example /></div>
    <script is:inline>
      (() => {
        // Report the example's rendered height so the embedding docs page can
        // size the preview pane to the content. The wrapper is observed rather
        // than the body: the body stretches to the frame's own height, so it
        // would only echo the pane back. Direct opens have no distinct parent
        // and skip out; the frame is same-origin with the docs page (see the
        // theme sync above), so the origin is pinned on both ends.
        if (window.parent === window) {
          return;
        }
        const wrapper = document.querySelector("[data-blume-example]");
        if (!wrapper) {
          return;
        }
        // The body's padding frames the example; fold it into the report so
        // the parent can apply the number as-is. Read from the live value —
        // the user's examples.css is injected after Blume's defaults precisely
        // so their tokens win, so a root font-size override must be honored
        // rather than assuming 1.5rem is 48px.
        const bodyStyle = getComputedStyle(document.body);
        const paddingPx =
          parseFloat(bodyStyle.paddingTop) + parseFloat(bodyStyle.paddingBottom);
        const report = () => {
          window.parent.postMessage(
            {
              height:
                Math.ceil(wrapper.getBoundingClientRect().height) + paddingPx,
              type: "blume:example-height",
            },
            window.location.origin
          );
        };
        new ResizeObserver(report).observe(wrapper);
        // The parent asks for a fresh report when its listener comes up, in
        // case the first one above was posted before anyone was listening.
        window.addEventListener("message", (event) => {
          if (
            event.source === window.parent &&
            event.origin === window.location.origin &&
            event.data?.type === "blume:example-height-request"
          ) {
            report();
          }
        });
      })();
    </script>
  </body>
</html>
`;

/** Generate `.blume/package.json`. */
export const runtimePackageTemplate = (dependencies: string[] = []): string =>
  `${JSON.stringify(
    {
      dependencies: Object.fromEntries(
        [...dependencies].toSorted().map((name) => [name, "*"])
      ),
      name: "blume-runtime",
      private: true,
      type: "module",
      version: "0.0.0",
    },
    null,
    2
  )}\n`;

/** Generate `.blume/tsconfig.json`. */
export const runtimeTsconfigTemplate = (): string =>
  `${JSON.stringify(
    {
      exclude: ["dist"],
      extends: "astro/tsconfigs/strict",
      include: [".astro/types.d.ts", "**/*"],
    },
    null,
    2
  )}\n`;
