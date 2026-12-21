import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { dirname, join, normalize } from "pathe";
import { satisfies } from "semver";
import { z } from "zod";

import { expandIncludes, hasIncludeStatements } from "../core/includes.ts";
import type { LineOrigin } from "../core/includes.ts";
import type { ContentSource } from "../core/sources/types.ts";
import type { Diagnostic, PageRecord } from "../core/types.ts";

/**
 * UI SDK (`@ui-sdk/web`) web components in pages. A project turns it on by
 * installing `@ui-sdk/web`: it's an optional peer that Blume never installs,
 * so a site without it gets exactly the output it got before.
 *
 * Each `ui-*` tag lives in one entry module (`@ui-sdk/web/tabs` defines
 * `ui-tabs`, `ui-tabs-list`, …), and the installed package's
 * `custom-elements.json` says which. Blume reads that manifest from the
 * project's own install, never a vendored copy, so a renamed tag follows the
 * user's version. A page loads only the entries for the tags it uses: the
 * {@link uiSdkVitePlugin} gives each `.mdx` or `.astro` file that writes a
 * tag one generated component per entry, and that component's `<script>`
 * imports the entry. Astro adds a component's script and styles only to the
 * pages that render it, so a page without tags ships none of it.
 */

export const UI_SDK_WEB = "@ui-sdk/web";

export const UI_SDK_CORE = "@ui-sdk/core";

export const UI_SDK_REACT = "@ui-sdk/react";

/** The UI SDK versions Blume supports, the peer range in its package.json. */
export const UI_SDK_RANGE = ">=0.1.0-beta.24 <0.2.0";

/** What `uiSdk.styles` asks for: the default look, the layer only, or none. */
export type UiSdkStyles = "layer" | "web" | false;

/** The resolved `uiSdk` config block. */
export interface UiSdkConfig {
  enabled: "auto" | boolean;
  styles: UiSdkStyles;
  theme: boolean;
}

/** A package as the project resolves it: its directory and version. */
export interface InstalledPackage {
  dir: string;
  version: string;
}

/** The UI SDK packages (and React) the project resolves. */
export interface UiSdkInstall {
  core: InstalledPackage | null;
  /** React itself, for the React 19 check `@ui-sdk/react` needs. */
  react: InstalledPackage | null;
  uiReact: InstalledPackage | null;
  web: InstalledPackage | null;
}

/** UI SDK as one generate pass uses it. */
export interface ResolvedUiSdk {
  /** Every known tag → its entry name (`ui-tabs-list` → `tabs`). */
  entries: Map<string, string>;
  install: UiSdkInstall;
  styles: UiSdkStyles;
  theme: boolean;
}

/** `agents.uiSdk.confirm`: ask the reader in a dialog, or refuse. */
export type UiSdkConfirm = "deny" | "dialog";

/**
 * The agent bridge as one generate pass uses it (see
 * `components/islands/ui-sdk-agent.ts`): what a confirm step does, and the
 * nonce that marks the confirm dialog's template as Blume's. The layout
 * renders the nonce on the template and the generated loader hands it to
 * the bridge, which uses no other template, so HTML in a page can't swap in
 * its own dialog.
 */
export interface UiSdkAgent {
  confirm: UiSdkConfirm;
  nonce: string;
}

/**
 * The confirm template's nonce: random for each process, so it's new for
 * every `blume build`, and steady across a dev server's regenerations, which
 * would otherwise rewrite the loader and the data on every pass.
 */
const AGENT_NONCE = randomUUID();

/** The config the agent bridge follows: `agents.uiSdk` and `agents.webmcp`. */
export interface UiSdkAgentsConfig {
  uiSdk: { confirm: UiSdkConfirm; tools: boolean };
  webmcp: boolean;
}

/**
 * The agent bridge for this project, or null when it's off: it registers
 * through Blume's WebMCP, so it needs `agents.webmcp` as well as
 * `agents.uiSdk.tools`, and UI SDK itself (see {@link planUiSdk}).
 */
export const resolveUiSdkAgent = (
  agents: UiSdkAgentsConfig
): UiSdkAgent | null =>
  agents.webmcp && agents.uiSdk.tools
    ? { confirm: agents.uiSdk.confirm, nonce: AGENT_NONCE }
    : null;

/**
 * An export subpath's target as Blume reads it: the string form, or a
 * conditions object's `default`. Any other shape (types only, nested
 * conditions) names no file Blume imports, so it reads as null.
 */
const exportTargetSchema = z
  .union([
    z.string(),
    z.object({ default: z.string() }).transform((target) => target.default),
  ])
  .nullable()
  .catch(null);

/** The slice of a package manifest Blume reads. */
const packageManifestSchema = z.object({
  exports: z.record(z.string(), exportTargetSchema).optional(),
  version: z.string().optional(),
});

/** A package's `exports`, each subpath mapped to the file it points at. */
export type PackageExports = Record<string, string | null>;

/** The slice of `custom-elements.json` (schema 2.x) Blume reads. */
const customElementsManifestSchema = z.object({
  modules: z
    .array(
      z.object({
        exports: z
          .array(
            z.object({
              declaration: z
                .object({ module: z.string().optional() })
                .optional(),
              kind: z.string().optional(),
              name: z.string().optional(),
            })
          )
          .optional(),
        path: z.string().optional(),
      })
    )
    .optional(),
});

export type CustomElementsManifest = z.infer<
  typeof customElementsManifestSchema
>;

/** A JSON file parsed through `schema`, or null when it's unreadable or doesn't fit. */
const readManifest = <T>(file: string, schema: z.ZodType<T>): T | null => {
  try {
    return schema.parse(JSON.parse(readFileSync(file, "utf-8")));
  } catch {
    return null;
  }
};

/**
 * Whether a resolved file is a project install: under a `node_modules`
 * directory. Bun resolves a bare specifier from its global install cache
 * when the project has no `node_modules` at all, and a package found there
 * isn't one the project installed.
 */
export const isInstalledPath = (file: string): boolean =>
  normalize(file).includes("/node_modules/");

/**
 * The directory of the package `name` as the project at `fromDir` installs
 * it, or null. Every UI SDK package (and React) exports its `package.json`.
 */
export const resolvePackageDir = (
  fromDir: string,
  name: string
): string | null => {
  let file: string;

  try {
    file = createRequire(pathToFileURL(join(fromDir, "_.js")).href).resolve(
      `${name}/package.json`
    );
  } catch {
    return null;
  }

  return isInstalledPath(file) ? dirname(normalize(file)) : null;
};

const readPackage = (root: string, name: string): InstalledPackage | null => {
  const dir = resolvePackageDir(root, name);

  const version = dir
    ? readManifest(join(dir, "package.json"), packageManifestSchema)?.version
    : undefined;

  return dir && version ? { dir, version } : null;
};

/** The UI SDK packages (and React) the project resolves from its own install. */
export const readUiSdkInstall = (root: string): UiSdkInstall => ({
  core: readPackage(root, UI_SDK_CORE),
  react: readPackage(root, "react"),
  uiReact: readPackage(root, UI_SDK_REACT),
  web: readPackage(root, UI_SDK_WEB),
});

/**
 * Every tag the manifest defines → the entry that registers it, named by its
 * export subpath (`tabs` for `@ui-sdk/web/tabs`). A tag several modules
 * define (`ui-calendar-day` in both `calendar` and `date-picker`) maps to
 * the module that declares its class. A module no subpath exports is never
 * an entry, so it can't claim a tag.
 */
export const uiSdkTagEntries = (
  manifest: CustomElementsManifest,
  exportsField: PackageExports
): Map<string, string> => {
  const entryByPath = new Map<string, string>();

  for (const [subpath, target] of Object.entries(exportsField)) {
    if (target && subpath.startsWith("./") && !subpath.includes("*")) {
      entryByPath.set(target.replace(/^\.\//u, ""), subpath.slice(2));
    }
  }

  const entries = new Map<string, string>();
  const declared = new Set<string>();

  for (const module of manifest.modules ?? []) {
    const entry = entryByPath.get(module.path ?? "");

    for (const definition of module.exports ?? []) {
      const tag = definition.name;

      if (
        entry &&
        tag &&
        definition.kind === "custom-element-definition" &&
        !declared.has(tag)
      ) {
        entries.set(tag, entry);

        if (definition.declaration?.module === module.path) {
          declared.add(tag);
        }
      }
    }
  }

  return entries;
};

/** The tag → entry map read from an installed `@ui-sdk/web`. */
export const readUiSdkEntries = (webDir: string): Map<string, string> => {
  const manifest = readManifest(
    join(webDir, "custom-elements.json"),
    customElementsManifestSchema
  );

  const pkg = readManifest(join(webDir, "package.json"), packageManifestSchema);

  return manifest && pkg?.exports
    ? uiSdkTagEntries(manifest, pkg.exports)
    : new Map();
};

/**
 * UI SDK for this project, or null when it's off: `enabled: false`, or
 * `"auto"` (the default) without `@ui-sdk/web` installed. `enabled: true`
 * without the install still resolves, with no entries, so the dependency
 * check can name what's missing.
 */
export const resolveUiSdk = (
  config: UiSdkConfig,
  root: string,
  install: UiSdkInstall = readUiSdkInstall(root)
): ResolvedUiSdk | null =>
  config.enabled === false || (config.enabled === "auto" && !install.web)
    ? null
    : {
        entries: install.web ? readUiSdkEntries(install.web.dir) : new Map(),
        install,
        styles: config.styles,
        theme: config.theme,
      };

/**
 * The UI SDK packages a build needs that the project doesn't resolve:
 * `@ui-sdk/web` when `enabled: true` asks for it, and `@ui-sdk/core`, which
 * `@ui-sdk/web` imports and the per-page stylesheet reads.
 */
export const missingUiSdkPackages = (uiSdk: ResolvedUiSdk | null): string[] =>
  uiSdk
    ? [
        ...(uiSdk.install.web ? [] : [UI_SDK_WEB]),
        ...(uiSdk.install.core ? [] : [UI_SDK_CORE]),
      ]
    : [];

const isSupported = (version: string): boolean =>
  satisfies(version, UI_SDK_RANGE, { includePrerelease: true });

/**
 * What `blume doctor` reports about the UI SDK install: `@ui-sdk/web` and
 * `@ui-sdk/core` on different versions (they must be one release), a version
 * outside the supported range, and `@ui-sdk/react` with React older than 19.
 * A missing package is the dependency check's to report.
 */
export const uiSdkInstallDiagnostics = (
  install: UiSdkInstall
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const { core, react, uiReact, web } = install;

  if (web && core && web.version !== core.version) {
    diagnostics.push({
      code: "BLUME_UI_SDK_VERSION_MISMATCH",
      message: `${UI_SDK_WEB} is ${web.version} but ${UI_SDK_CORE} is ${core.version}; they ship as one release.`,
      severity: "warning",
      suggestion: `Install the same version of both: \`${UI_SDK_WEB}@${web.version} ${UI_SDK_CORE}@${web.version}\`.`,
    });
  }

  for (const [name, pkg] of [
    [UI_SDK_WEB, web],
    [UI_SDK_CORE, core],
    [UI_SDK_REACT, uiReact],
  ] as const) {
    if (pkg && !isSupported(pkg.version)) {
      diagnostics.push({
        code: "BLUME_UI_SDK_UNSUPPORTED_VERSION",
        message: `${name} ${pkg.version} is outside the versions Blume supports (${UI_SDK_RANGE}).`,
        severity: "warning",
        suggestion: `Install a supported version: \`${name}@"${UI_SDK_RANGE}"\`.`,
      });
    }
  }

  if (uiReact && react && !satisfies(react.version, ">=19.0.0-0")) {
    diagnostics.push({
      code: "BLUME_UI_SDK_REACT_VERSION",
      message: `${UI_SDK_REACT} needs React 19, but the project has React ${react.version}.`,
      severity: "error",
      suggestion: "Upgrade `react` and `react-dom` to 19.",
    });
  }

  return diagnostics;
};

// ---------------------------------------------------------------------------
// Tag scan
// ---------------------------------------------------------------------------

/** An opening `ui-*` tag: a custom-element name after `<`. */
const UI_TAG = /<(?<tag>ui-[a-z][\d.a-z-]*)(?=[\s/>])/gu;

/**
 * A fenced code block (``` or ~~~, three or more), through its closing fence:
 * the same character, at least as many, indented up to three spaces however
 * far the opening fence is. A block with no closing fence runs to the end of
 * the file, and has no `close`. A backtick fence's info string has no
 * backtick (CommonMark), so a line-leading ```inline``` span isn't a fence.
 */
const FENCE =
  /^(?<indent> {0,3})(?<fence>(?<char>[`~])\k<char>{2,})(?:[^\n`]|(?!\k<char>)`)*\n[\s\S]*?(?:(?<close>^ {0,3}\k<fence>\k<char>*[^\S\n]*$)|(?![\s\S]))/u;

/**
 * An inline code span of one to three backticks. It stays in its paragraph:
 * it doesn't run past a blank line or into a line that opens a fence.
 */
const INLINE_CODE =
  /(?<ticks>`{1,3})(?!`)(?<code>(?:(?!\n[^\S\n]*\n|\n {0,3}(?:`{3}|~{3}))[\s\S])*?[^`])\k<ticks>(?!`)/u;

const HTML_COMMENT = /<!--[\s\S]*?-->/gu;

const MDX_COMMENT = /\{\/\*[\s\S]*?\*\/\}/u;

/**
 * What an MDX source writes that isn't markup: code blocks, code spans, and
 * comments, read left to right as the MDX parser reads them, so whichever
 * starts first wins. A fence inside a comment is comment, and a comment
 * inside a code block is code.
 */
const NOT_MARKUP = new RegExp(
  [FENCE, INLINE_CODE, HTML_COMMENT, MDX_COMMENT]
    .map((pattern) => `(?:${pattern.source})`)
    .join("|"),
  "gmu"
);

/** A leading YAML front matter block. */
const YAML_FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u;

/** An `.astro` file's leading front matter (its component script). */
const ASTRO_FRONTMATTER = /^\s*---\r?\n[\s\S]*?\r?\n---/u;

const SCRIPT_OR_STYLE = /<(?<name>script|style)\b[\s\S]*?<\/\k<name>\s*>/giu;

/**
 * Every character but a newline as spaces, one per UTF-16 code unit, so
 * offsets and lines stay put: an emoji is two units, so it becomes two spaces.
 */
const blank = (text: string): string =>
  text.replaceAll(/[^\n]/gu, (character) => " ".repeat(character.length));

const blankAll = (text: string, patterns: RegExp[]): string => {
  let out = text;

  for (const pattern of patterns) {
    out = out.replace(pattern, blank);
  }

  return out;
};

/**
 * A code span as text, the way a name reads it: its backticks blanked, and
 * the characters that would open a tag or an expression replaced, so it
 * still shows text but writes no markup. Lengths are unchanged.
 */
const codeSpanText = (ticks: string, code: string): string => {
  const edge = " ".repeat(ticks.length);

  return `${edge}${code.replaceAll(/[<>{}]/gu, "_")}${edge}`;
};

/** {@link mdxMarkup}, keeping each code span's text when `codeText` is set. */
const blankNotMarkup = (source: string, codeText: boolean): string => {
  const text = source.replace(YAML_FRONTMATTER, blank);
  let out = "";
  let at = 0;

  for (const match of text.matchAll(NOT_MARKUP)) {
    const { code, ticks } = match.groups ?? {};

    out += text.slice(at, match.index);
    out +=
      codeText && ticks !== undefined && code !== undefined
        ? codeSpanText(ticks, code)
        : blank(match[0]);
    at = match.index + match[0].length;
  }

  return out + text.slice(at);
};

/**
 * An MDX (or Markdown) source with everything that isn't markup blanked out:
 * front matter, code, and comments. A tag in those is writing about the tag,
 * not using it. Offsets are unchanged, so a match still points at its line.
 */
export const mdxMarkup = (source: string): string =>
  blankNotMarkup(source, false);

/**
 * {@link mdxMarkup} for reading names: a code span renders its text, so a
 * title or label that's only `` `code` `` still names its control, though a
 * tag written in the span is still no tag.
 */
export const mdxNamingMarkup = (source: string): string =>
  blankNotMarkup(source, true);

/** An `.astro` source with only its template left: no script, styles, or comments. */
export const astroMarkup = (source: string): string =>
  blankAll(source, [ASTRO_FRONTMATTER, SCRIPT_OR_STYLE, HTML_COMMENT]);

/** One `ui-*` tag as written: its name and the offset of its `<`. */
export interface UiSdkTagUse {
  index: number;
  tag: string;
}

/** Every `ui-*` opening tag in markup (see {@link mdxMarkup}). */
export const uiSdkTagUses = (markup: string): UiSdkTagUse[] =>
  markup
    .matchAll(UI_TAG)
    .map((match) => ({ index: match.index, tag: match.groups?.tag ?? "" }))
    .toArray();

/** The distinct `ui-*` tags an MDX or Markdown source uses. */
export const scanMdxUiSdkTags = (source: string): Set<string> =>
  new Set(uiSdkTagUses(mdxMarkup(source)).map((use) => use.tag));

/** The distinct `ui-*` tags an `.astro` file's template uses. */
export const scanAstroUiSdkTags = (source: string): Set<string> =>
  new Set(uiSdkTagUses(astroMarkup(source)).map((use) => use.tag));

/** The entries a set of tags needs, sorted; tags no entry defines are skipped. */
export const uiSdkEntriesFor = (
  tags: Iterable<string>,
  entries: Map<string, string>
): string[] =>
  [
    ...new Set(
      [...tags].flatMap((tag) => {
        const entry = entries.get(tag);

        return entry ? [entry] : [];
      })
    ),
  ].toSorted();

/** The 1-based line and column of an offset. */
/** A 1-based position in a source file. */
export interface SourcePosition {
  column: number;
  line: number;
}

export const lineAndColumn = (text: string, index: number): SourcePosition => {
  const before = text.slice(0, index);
  const lineStart = before.lastIndexOf("\n") + 1;

  return {
    column: index - lineStart + 1,
    line: before.split("\n").length,
  };
};

/**
 * A content page as the tag checks read it: its route, file, and source,
 * with the partials it `<include>`s spliced in, as the page renders them.
 */
export interface UiSdkPageSource {
  file: string;
  /** Per line of `source`, the file and line it was written at, when the page includes partials. */
  origins?: LineOrigin[];
  route: string;
  source: string;
}

/** Where a line of a page's source was written: the page's own line, or a partial's. */
export const uiSdkSourceLine = (
  page: UiSdkPageSource,
  line: number
): LineOrigin => page.origins?.[line - 1] ?? { file: page.file, line };

/** The sources' fields that say where a page's includes resolve. */
export type UiSdkIncludeSource = Pick<
  ContentSource,
  "contentRoot" | "name" | "staged"
>;

/**
 * The content root a page's includes resolve under, or undefined when they
 * aren't spliced: a staged or remote source's pages never are (as the
 * render's own read decides, in `core/sources/read.ts`).
 */
const includeRoot = (
  page: PageRecord,
  sources: readonly UiSdkIncludeSource[]
): string | undefined => {
  const source = sources.find(
    (candidate) => candidate.name === page.source.name
  );

  return source && !source.staged ? source.contentRoot : undefined;
};

/** A page's source with its includes spliced in (see {@link UiSdkPageSource}). */
const pageSource = async (
  page: PageRecord,
  sources: readonly UiSdkIncludeSource[]
): Promise<UiSdkPageSource> => {
  const file = page.sourcePath ?? page.id;

  const source =
    page.body?.text ??
    (page.sourcePath ? await readFile(page.sourcePath, "utf-8") : "");

  const contentRoot = includeRoot(page, sources);

  if (!(page.sourcePath && contentRoot && hasIncludeStatements(source))) {
    return { file, route: page.route, source };
  }

  const expansion = await expandIncludes(source, {
    contentRoot,
    sourcePath: page.sourcePath,
  });

  return {
    file,
    origins: expansion.origins,
    route: page.route,
    source: expansion.text,
  };
};

/**
 * The MDX pages the tag checks read, once per source file: a translation
 * that falls back to another locale's file shares that file, so it's read
 * (and reported) once. Markdown pages are left out, since the loaders reach
 * only MDX. `sources` are the project's content sources, which say where a
 * page's includes resolve.
 */
export const readUiSdkPageSources = async (
  pages: readonly PageRecord[],
  sources: readonly UiSdkIncludeSource[] = []
): Promise<UiSdkPageSource[]> => {
  const seen = new Set<string>();

  const mdx = pages.filter((page) => {
    const file = page.sourcePath ?? page.id;

    if (page.format !== "mdx" || seen.has(file)) {
      return false;
    }

    seen.add(file);

    return true;
  });

  return await Promise.all(mdx.map((page) => pageSource(page, sources)));
};

/** The file, line, and column an offset in a page's source was written at. */
const positionOf = (
  page: UiSdkPageSource,
  index: number
): LineOrigin & SourcePosition => {
  const { column, line } = lineAndColumn(page.source, index);

  return { column, ...uiSdkSourceLine(page, line) };
};

/**
 * A `ui-*` tag the installed `@ui-sdk/web` doesn't define, most likely a
 * typo: the browser leaves it an unknown element that never upgrades. One
 * warning per use, so each points at its line.
 */
export const unknownUiSdkTagDiagnostics = (
  pages: readonly UiSdkPageSource[],
  entries: Map<string, string>
): Diagnostic[] =>
  pages.flatMap((page) =>
    uiSdkTagUses(mdxMarkup(page.source))
      .filter((use) => !entries.has(use.tag))
      .map((use) => ({
        code: "BLUME_UI_SDK_UNKNOWN_TAG",
        ...positionOf(page, use.index),
        message: `<${use.tag}> in ${page.route} isn't a tag the installed ${UI_SDK_WEB} defines, so it never upgrades.`,
        severity: "warning" as const,
        suggestion: `Check the spelling against ${UI_SDK_WEB}'s components (its custom-elements.json lists every tag).`,
      }))
  );

// ---------------------------------------------------------------------------
// Generated files
// ---------------------------------------------------------------------------

/** Where the per-entry loader components live, under the runtime's `src/`. */
export const UI_SDK_COMPONENTS_DIR = join("generated", "ui-sdk");

/** The per-page UI SDK stylesheet the loader components share. */
export const UI_SDK_STYLESHEET = "styles.css";

/**
 * The agent bridge's loader, by its name under the components directory. An
 * entry is named for a UI SDK export subpath, which never starts `blume-`.
 */
export const UI_SDK_AGENT_LOADER = "blume-agent";

/**
 * The element the agent loader renders, which tells the bridge the page has
 * UI SDK components. It matches `AGENT_MARKER` in `ui-sdk-agent.ts`.
 */
export const UI_SDK_AGENT_MARKER = "blume-ui-sdk-agent";

/**
 * `web.css` styles a page's bare links, rules, code and keys too, not only
 * UI SDK's parts. Outside the parts (anything not in a `[data-slot]`), those
 * elements keep what Tailwind's preflight and Blume's base give them, which
 * Blume's own components build on. This sits directly in `components`, so
 * it outranks `web.css` (nested there as `components.ui-sdk`), and its
 * selectors weigh nothing, so Blume's classes and the prose typography (in
 * `utilities`) still win.
 */
const WEB_PAGE_ELEMENTS = `/* UI SDK's default look also styles bare links, rules, code and keys. Outside
   UI SDK's parts, they keep Tailwind's reset and Blume's focus ring. */
@layer components {
  :where(a):not(:where([data-slot] *)) {
    color: inherit;
    text-decoration: inherit;
  }
  :where(a, summary):focus-visible:not(:where([data-slot] *)) {
    outline: 2px solid var(--blume-accent);
    outline-offset: 2px;
  }
  :where(hr):not(:where([data-slot] *)) {
    align-self: auto;
    height: 0;
    margin: 0;
    border: 0 solid;
    border-top-width: 1px;
    background: none;
  }
  :where(code, kbd):not(:where([data-slot] *)) {
    padding: 0;
    border: 0 solid;
    border-radius: 0;
    background: none;
    font-family: var(--default-mono-font-family);
    font-size: 1em;
  }
}
`;

/**
 * The per-page UI SDK stylesheet for `styles`, or null for none. The default
 * look goes in Tailwind's `components` layer, as UI SDK's own Tailwind setup
 * puts it: above `base`, so the preflight reset doesn't strip it, and below
 * `utilities`, so a class still wins. `"layer"` brings only the `ui-sdk`
 * layer's rules, which keep closed parts hidden before the elements upgrade.
 */
export const uiSdkStylesheetTemplate = (styles: UiSdkStyles): string | null => {
  if (styles === "web") {
    return `/* Generated by Blume. Do not edit. */
@import "${UI_SDK_CORE}/web.css" layer(components);

${WEB_PAGE_ELEMENTS}`;
  }

  return styles === "layer"
    ? `/* Generated by Blume. Do not edit. */\n@import "${UI_SDK_CORE}/layer.css";\n`
    : null;
};

/**
 * The loader component for one entry: its `<script>` imports the entry, and
 * its front matter imports the per-page UI SDK stylesheet, when `styles`
 * asks for one. Astro bundles the script and the stylesheet once and adds
 * them only to pages that render the component; Vite shares the entries'
 * common chunks.
 */
export const uiSdkEntryComponentTemplate = (
  entry: string,
  styles: UiSdkStyles
): string => {
  const stylesheet = styles ? `import "./${UI_SDK_STYLESHEET}";\n` : "";

  return `---
// Generated by Blume. Do not edit.
${stylesheet}---
<script>
  import "${UI_SDK_WEB}/${entry}";
</script>
`;
};

/**
 * The agent bridge's loader component: it marks the page as one with UI SDK
 * components, and its `<script>` starts the bridge with `@ui-sdk/web/agent`,
 * imported here so it resolves from the project, like the entries, and shares
 * their one copy of UI SDK. The confirm mode and the template's nonce are
 * written in, so the policy comes from the config, never from the page.
 */
export const uiSdkAgentComponentTemplate = (agent: UiSdkAgent): string => `---
// Generated by Blume. Do not edit.
---
<${UI_SDK_AGENT_MARKER} hidden></${UI_SDK_AGENT_MARKER}>
<script>
  import * as agent from "${UI_SDK_WEB}/agent";
  import { startUiSdkAgent } from "blume/components/islands/ui-sdk-agent.ts";

  startUiSdkAgent(agent, { confirm: ${JSON.stringify(agent.confirm)}, nonce: ${JSON.stringify(agent.nonce)} });
</script>
`;

/** Every file the generated runtime holds for UI SDK, by its path under `generated/ui-sdk`. */
export const uiSdkGeneratedFiles = (
  uiSdk: ResolvedUiSdk | null,
  agent: UiSdkAgent | null = null
): Map<string, string> => {
  const files = new Map<string, string>();

  if (!uiSdk?.install.web) {
    return files;
  }

  for (const entry of new Set(uiSdk.entries.values())) {
    files.set(
      `${entry}.astro`,
      uiSdkEntryComponentTemplate(entry, uiSdk.styles)
    );
  }

  const stylesheet = uiSdkStylesheetTemplate(uiSdk.styles);

  if (stylesheet) {
    files.set(UI_SDK_STYLESHEET, stylesheet);
  }

  if (agent) {
    files.set(
      `${UI_SDK_AGENT_LOADER}.astro`,
      uiSdkAgentComponentTemplate(agent)
    );
  }

  return files;
};

/**
 * The UI SDK line in a Tailwind entry. `@layer ui-sdk;` comes before
 * `@import "tailwindcss"`, so the `ui-sdk` layer (UI SDK's behavior CSS,
 * which its elements also add to the page) is below every Tailwind layer
 * and Blume's unlayered styles. A per-page UI SDK stylesheet only adds rules
 * to layers this order already placed.
 */
export const UI_SDK_LAYER_ORDER = `/* UI SDK's layer sits below every Tailwind layer (see astro/ui-sdk.ts). */
@layer ui-sdk;
`;

/**
 * The theme bridge: UI SDK's `--ui-*` tokens read Blume's. It's unlayered, so
 * it wins over UI SDK's layered defaults, and it follows dark mode because
 * Blume flips the `--blume-*` tokens per `data-theme`. It sits before the
 * config tokens and `theme.css`, so a site's own `--ui-*` values win.
 * `--ui-input` draws control borders, which need 3:1 against the page, so it
 * reads the muted foreground rather than `--blume-border`, a hairline tint.
 */
export const UI_SDK_THEME_BRIDGE = `/* UI SDK: map --ui-* onto the active --blume-* tokens. */
:root {
  --ui-background: var(--blume-background);
  --ui-foreground: var(--blume-foreground);
  --ui-muted: var(--blume-muted);
  --ui-muted-foreground: var(--blume-muted-foreground);
  --ui-border: var(--blume-border);
  --ui-input: var(--blume-muted-foreground);
  --ui-ring: var(--blume-accent);
  --ui-primary: var(--blume-accent);
  --ui-primary-foreground: var(--blume-accent-foreground);
  --ui-radius: var(--blume-radius);
  --ui-font-mono: var(--blume-font-mono);
}
`;

/** The UI SDK lines for a Tailwind entry, both empty when UI SDK is off. */
export const uiSdkEntryCss = (
  uiSdk: Pick<ResolvedUiSdk, "theme"> | null
): { bridge: string; prelude: string } =>
  uiSdk
    ? {
        bridge: uiSdk.theme ? UI_SDK_THEME_BRIDGE : "",
        prelude: UI_SDK_LAYER_ORDER,
      }
    : { bridge: "", prelude: "" };

/** What the generated config hands the Vite plugin, and the dev pre-bundle list. */
export interface UiSdkConfigOption {
  /** Whether pages with tags also load the agent bridge (and dev pre-bundles it). */
  agent: boolean;
  /** The loader components' directory. */
  componentsDir: string;
  /** Every entry the installed `@ui-sdk/web` exports, sorted. */
  entries: string[];
  /** Blume's generated files, whose `.astro` files are never the user's. */
  runtimeDir: string;
}

/** Everything one generate (or eject) pass writes and emits for UI SDK. */
export interface UiSdkPlan {
  /**
   * The agent bridge, or null when it's off or nothing loads. The runtime
   * data carries it, so the layout renders the confirm dialog's template.
   */
  agent: UiSdkAgent | null;
  /** The config's plugin and pre-bundle entries; undefined when nothing loads. */
  config: UiSdkConfigOption | undefined;
  /** The Tailwind entries' UI SDK lines; undefined when UI SDK is off. */
  css: { bridge: string; prelude: string } | undefined;
  /** The packages the generated files import by name. */
  dependencies: string[];
  /** The generated files, by their path under the components directory. */
  files: Map<string, string>;
}

/**
 * The UI SDK part of a generate or eject pass: the plugin's options and the
 * entries to pre-bundle (only with `@ui-sdk/web` installed, since nothing
 * loads without it), the Tailwind entries' lines, the packages the files
 * import, and the files themselves. All empty when UI SDK is off.
 */
export const planUiSdk = (
  uiSdk: ResolvedUiSdk | null,
  paths: Pick<UiSdkConfigOption, "componentsDir" | "runtimeDir">,
  agent: UiSdkAgent | null = null
): UiSdkPlan => {
  const loads = Boolean(uiSdk?.install.web);
  const bridge = loads ? agent : null;

  return {
    agent: bridge,
    config:
      uiSdk && loads
        ? {
            ...paths,
            agent: bridge !== null,
            entries: [...new Set(uiSdk.entries.values())].toSorted(),
          }
        : undefined,
    css: uiSdk ? uiSdkEntryCss(uiSdk) : undefined,
    dependencies: loads ? [UI_SDK_WEB, UI_SDK_CORE] : [],
    files: uiSdkGeneratedFiles(uiSdk, bridge),
  };
};

/**
 * The unknown-tag warnings for the project's pages (see
 * {@link unknownUiSdkTagDiagnostics}), or none when `@ui-sdk/web` isn't
 * installed, since there's no manifest to check the tags against.
 */
export const uiSdkTagWarnings = async (
  uiSdk: ResolvedUiSdk | null,
  pages: readonly PageRecord[],
  sources: readonly UiSdkIncludeSource[] = []
): Promise<Diagnostic[]> =>
  uiSdk?.install.web
    ? unknownUiSdkTagDiagnostics(
        await readUiSdkPageSources(pages, sources),
        uiSdk.entries
      )
    : [];

/**
 * The generated config's UI SDK plugin: its name for the `blume/astro`
 * import and its entry in `vite.plugins`, both empty without UI SDK.
 * `path` renders a path the way the config writes every other one.
 */
export const uiSdkPluginConfig = (
  uiSdk: UiSdkConfigOption | undefined,
  root: string,
  path: (value: string) => string,
  contentRoot?: string
): { entry: string; imports: string[] } =>
  uiSdk
    ? {
        entry: `uiSdkVitePlugin({ ${uiSdk.agent ? "agent: true, " : ""}componentsDir: ${path(uiSdk.componentsDir)}, ${contentRoot === undefined ? "" : `contentRoot: ${JSON.stringify(contentRoot)}, `}root: ${path(root)}, runtimeDir: ${path(uiSdk.runtimeDir)} }), `,
        imports: ["uiSdkVitePlugin"],
      }
    : { entry: "", imports: [] };

// ---------------------------------------------------------------------------
// Vite plugin
// ---------------------------------------------------------------------------

/** What the generated config hands {@link uiSdkVitePlugin}. */
export interface UiSdkVitePluginOptions {
  /** Whether a file with tags also gets the agent bridge's loader. */
  agent?: boolean;
  /** The loader components' directory (`.blume/src/generated/ui-sdk`). */
  componentsDir: string;
  /**
   * The docs' content root, which a page's `<include>`s resolve under, as
   * the MDX processor's own option has it. Without one, a page's includes
   * aren't read.
   */
  contentRoot?: string;
  /** The project root: `@ui-sdk/web` resolves from it, and `.astro` files outside it aren't the user's. */
  root: string;
  /** Blume's generated files, whose `.astro` files are never the user's. */
  runtimeDir: string;
}

/** The Vite plugin slice this needs (structurally typed, like Blume's other plugins). */
export interface UiSdkVitePlugin {
  enforce: "pre";
  name: string;
  transform: (
    code: string,
    id: string
  ) => Promise<{ code: string; map: null } | null>;
}

/** The identifier the n-th loader component is imported as. */
const loaderName = (index: number): string => `BlumeUiSdkEntry${index}`;

const importLines = (entries: string[], componentsDir: string): string =>
  entries
    .map(
      (entry, index) =>
        `import ${loaderName(index)} from ${JSON.stringify(join(componentsDir, `${entry}.astro`))};`
    )
    .join("");

const renderLines = (entries: string[]): string =>
  entries.map((_, index) => `<${loaderName(index)} />`).join("");

/**
 * The closing fence for a code block a source leaves open at its end, at the
 * opening fence's indent, or undefined when every block closes. Read as in
 * {@link mdxMarkup}: a fence in front matter, a comment, or a code span is
 * none, so only a block still open at the end gets closed.
 */
const unclosedFence = (source: string): string | undefined => {
  const last =
    source
      .replace(YAML_FRONTMATTER, blank)
      .matchAll(NOT_MARKUP)
      .toArray()
      .at(-1)?.groups ?? {};

  return last.fence !== undefined && last.close === undefined
    ? `${last.indent}${last.fence}`
    : undefined;
};

/**
 * An MDX source with its loaders appended: the imports as one ESM block and
 * the components after it. Appended, so every line a diagnostic points at
 * stays where the author wrote it. A code block left open at the end is
 * closed first, as its end would have closed it, so the loaders aren't code.
 */
export const withMdxLoaders = (
  source: string,
  entries: string[],
  componentsDir: string
): string => {
  const fence = unclosedFence(source);

  const closed =
    fence === undefined
      ? source
      : `${source}${source.endsWith("\n") ? "" : "\n"}${fence}`;

  return `${closed}\n\n${importLines(entries, componentsDir)}\n\n${renderLines(entries)}\n`;
};

const OPENING_FRONTMATTER = /^\s*---\r?\n/u;

const CLOSING_BODY = /<\/body\s*>/iu;

/**
 * An `.astro` source with its loaders added: the imports join the front
 * matter's first line (so no line moves) or open a front matter of their
 * own, and the components render before `</body>` in a page, or after the
 * template in a component. Only the template's `</body>` counts, not one in
 * the front matter, a script, a style, or a comment.
 */
export const withAstroLoaders = (
  source: string,
  entries: string[],
  componentsDir: string
): string => {
  const imports = importLines(entries, componentsDir);
  const opening = OPENING_FRONTMATTER.exec(source)?.[0];

  const withImports = opening
    ? `${opening}${imports}${source.slice(opening.length)}`
    : `---\n${imports}\n---\n${source}`;

  const render = renderLines(entries);
  const body = CLOSING_BODY.exec(astroMarkup(withImports));

  return body
    ? `${withImports.slice(0, body.index)}${render}${withImports.slice(body.index)}`
    : `${withImports}\n${render}\n`;
};

const isUnder = (path: string, dir: string): boolean =>
  path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The file a module id names, without its query, or "" for one of Astro's
 * subrequests for a component's scripts and styles (`?astro&type=script`):
 * those are JavaScript and CSS, not a template, so the plugin leaves them
 * alone, as Astro's plugin does.
 */
const sourceFile = (id: string): string => {
  const [path = "", query] = id.split("?");

  return new URLSearchParams(query).has("astro") ? "" : normalize(path);
};

/**
 * Gives every `.mdx` file and every project `.astro` file that writes a
 * `ui-*` tag the loader components for its entries (see
 * {@link withMdxLoaders} and {@link withAstroLoaders}). It runs before the
 * MDX and Astro compilers, on the source as written (and an MDX page's
 * includes), so in dev a tag added to a page loads its entry on the next
 * update, without a restart. The manifest
 * is read once, when the dev server or the build starts. Astro's own
 * subrequests for a component's scripts and styles are left alone (see
 * {@link sourceFile}).
 */
export const uiSdkVitePlugin = (
  options: UiSdkVitePluginOptions
): UiSdkVitePlugin => {
  const webDir = resolvePackageDir(options.root, UI_SDK_WEB);
  const entries = webDir ? readUiSdkEntries(webDir) : new Map<string, string>();
  const root = normalize(options.root);
  const runtimeDir = normalize(options.runtimeDir);

  const isProjectAstro = (file: string): boolean =>
    file.endsWith(".astro") &&
    isUnder(file, root) &&
    !isUnder(file, runtimeDir) &&
    !file.includes("/node_modules/");

  // An MDX page with its `<include>`s spliced in, as the MDX processor
  // splices them after this runs, so a tag in a partial loads its entry too.
  // Editing the partial reloads the page (`includeHmrPlugin`), which runs this
  // again.
  const withIncludes = async (code: string, file: string): Promise<string> => {
    if (options.contentRoot === undefined || !hasIncludeStatements(code)) {
      return code;
    }

    const expansion = await expandIncludes(code, {
      contentRoot: options.contentRoot,
      sourcePath: file,
    });

    return expansion.text;
  };

  return {
    enforce: "pre",
    name: "blume:ui-sdk",
    async transform(code, id) {
      const file = sourceFile(id);
      const mdx = file.endsWith(".mdx");

      if (!(mdx || isProjectAstro(file))) {
        return null;
      }

      const entriesNeeded = uiSdkEntriesFor(
        mdx
          ? scanMdxUiSdkTags(await withIncludes(code, file))
          : scanAstroUiSdkTags(code),
        entries
      );

      if (entriesNeeded.length === 0) {
        return null;
      }

      // A page with components also gets the agent bridge, when it's on.
      const needed = options.agent
        ? [...entriesNeeded, UI_SDK_AGENT_LOADER]
        : entriesNeeded;

      return {
        code: mdx
          ? withMdxLoaders(code, needed, options.componentsDir)
          : withAstroLoaders(code, needed, options.componentsDir),
        map: null,
      };
    },
  };
};
