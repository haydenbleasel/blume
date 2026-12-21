import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

import { basename, dirname, isAbsolute, join, normalize } from "pathe";
import ts from "typescript";

/**
 * Which pages render a `@ui-sdk/react` component, so UI SDK's stylesheet goes
 * on those pages only. A React island can't import the stylesheet itself:
 * every docs page imports the `islands/` components and the examples (through
 * the MDX components and `<Component>`), and Astro adds the CSS of every
 * module a page imports, rendered or not. So the page that renders the island
 * gets the stylesheet instead, found from its source as written:
 *
 * - an MDX page or project `.astro` file that imports `@ui-sdk/react`, or a
 *   local module that does (followed through relative imports);
 * - an MDX page that renders an `islands/` or `components.ts` component
 *   that does.
 *
 * A module reached through a path alias or another package isn't followed.
 */

/** The package UI SDK's React components ship in. */
const UI_SDK_REACT = "@ui-sdk/react";

/** An `.astro` file's leading front matter, its component script. */
const ASTRO_FRONTMATTER = /^\s*---\r?\n(?<body>[\s\S]*?)\r?\n---/u;

/** An `.astro` file's `<script>` bodies, which hold client modules. */
const ASTRO_SCRIPT = /<script\b[^>]*>(?<body>[\s\S]*?)<\/script\s*>/giu;

const HTML_COMMENT = /<!--[\s\S]*?-->/gu;

/** An MDX JSX element whose name is a component (PascalCase). */
const COMPONENT_TAG = /<(?<name>[A-Z][\w]*)(?=[\s/>])/gu;

/** The files a relative import can name, tried in order after the path itself. */
const SCRIPT_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs"];

/** Files the scan reads: scripts and `.astro` components. */
const SCANNED_FILE = /\.(?:astro|[cm]?[jt]sx?)$/u;

/** A TypeScript file, parsed without JSX. */
const TYPESCRIPT_FILE = /\.[cm]?ts$/u;

/** An `islands/` component React renders, as island discovery reads it. */
const REACT_ISLAND = /\.[jt]sx$/u;

/**
 * The code an `.astro` file runs: its front matter and `<script>` bodies, with
 * HTML comments blanked. Its template is markup, not an import site.
 */
const astroCode = (source: string): string => {
  const markup = source.replaceAll(HTML_COMMENT, "");

  return [
    ASTRO_FRONTMATTER.exec(markup)?.groups?.body ?? "",
    ...[...markup.matchAll(ASTRO_SCRIPT)].map(
      (match) => match.groups?.body ?? ""
    ),
  ].join("\n");
};

/**
 * Every module specifier a source imports, re-exports, or loads dynamically.
 * The source is parsed, so a comment or a string's text that looks like an
 * import isn't one. `file` picks the parse: an `.astro` file reads only its
 * front matter and scripts, and a `.ts` file parses without JSX.
 */
export const importSpecifiers = (
  source: string,
  file = "module.tsx"
): string[] => {
  const code = basename(file).endsWith(".astro") ? astroCode(source) : source;

  const scriptKind = TYPESCRIPT_FILE.test(file)
    ? ts.ScriptKind.TS
    : ts.ScriptKind.TSX;

  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }

    ts.forEachChild(node, visit);
  };

  visit(
    ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind)
  );

  return specifiers;
};

/** Whether a specifier names `@ui-sdk/react` or one of its entries. */
export const isUiSdkReactSpecifier = (specifier: string): boolean =>
  specifier === UI_SDK_REACT || specifier.startsWith(`${UI_SDK_REACT}/`);

/** The PascalCase component names an MDX page's markup renders. */
export const componentTags = (markup: string): Set<string> =>
  new Set(
    markup
      .matchAll(COMPONENT_TAG)
      .map((match) => match.groups?.name ?? "")
      .toArray()
  );

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The file a path names, or null: the path as written when it has a scanned
 * extension, a TypeScript file written with its `.js` name, the path plus a
 * script extension, then the directory's `index`.
 */
const resolveFile = (path: string): string | null => {
  const base = normalize(path);
  const stem = base.replace(/\.[cm]?jsx?$/u, "");

  const candidates = [
    ...(SCANNED_FILE.test(base) ? [base] : []),
    ...(stem === base ? [] : [`${stem}.ts`, `${stem}.tsx`]),
    ...SCRIPT_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SCRIPT_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];

  return candidates.find((candidate) => isFile(candidate)) ?? null;
};

/**
 * The file a relative import names (see {@link resolveFile}), or null. A bare
 * specifier (a package or an alias) is never a local file.
 */
export const resolveLocalImport = (
  fromFile: string,
  specifier: string
): string | null =>
  specifier.startsWith(".")
    ? resolveFile(join(dirname(fromFile), specifier))
    : null;

/** What one scan reads from disk: a file's source, or null when it can't. */
export type ReadSource = (file: string) => string | null;

export const readSource: ReadSource = (file) => {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};

/** One module as the scan read it: whether it imports `@ui-sdk/react`, and its local imports. */
export interface ScannedModule {
  direct: boolean;
  imports: string[];
}

/**
 * The scan's state, kept by the Vite plugin for one dev session or build:
 * each module it has read, so a module many pages reach is read once.
 */
export interface UiSdkReactScan {
  modules: Map<string, ScannedModule>;
  read: ReadSource;
}

export const createUiSdkReactScan = (
  read: ReadSource = readSource
): UiSdkReactScan => ({ modules: new Map(), read });

const scanModule = (scan: UiSdkReactScan, file: string): ScannedModule => {
  const cached = scan.modules.get(file);

  if (cached) {
    return cached;
  }

  const specifiers = importSpecifiers(scan.read(file) ?? "", file);

  const scanned = {
    direct: specifiers.some((specifier) => isUiSdkReactSpecifier(specifier)),
    imports: specifiers.flatMap((specifier) => {
      const local = resolveLocalImport(file, specifier);

      return local ? [local] : [];
    }),
  };

  scan.modules.set(file, scanned);

  return scanned;
};

/**
 * Whether the module `file` imports `@ui-sdk/react`, itself or through the
 * local modules it imports. It walks the import graph breadth first, so an
 * import cycle ends where it closes. `seen` collects every local file read on
 * the way: the page's dependencies, for dev to watch.
 */
export const moduleUsesUiSdkReact = (
  scan: UiSdkReactScan,
  file: string,
  seen = new Set<string>()
): boolean => {
  const queue = [file];

  seen.add(file);

  for (const next of queue) {
    const scanned = scanModule(scan, next);

    if (scanned.direct) {
      return true;
    }

    for (const local of scanned.imports) {
      if (!seen.has(local)) {
        seen.add(local);
        queue.push(local);
      }
    }
  }

  return false;
};

/**
 * The React components under `<root>/islands`, by the name MDX renders them
 * as (the file's basename). The first file for a name wins, as in island
 * discovery, which also warns about the duplicate.
 */
export const reactIslandFiles = (root: string): Map<string, string> => {
  const dir = join(root, "islands");
  const islands = new Map<string, string>();

  if (!existsSync(dir)) {
    return islands;
  }

  const files = readdirSync(dir, { recursive: true })
    .map((entry) => normalize(join(dir, String(entry))))
    .filter((file) => REACT_ISLAND.test(file) && isFile(file))
    .toSorted();

  for (const file of files) {
    const name = basename(file).replace(REACT_ISLAND, "");

    if (!islands.has(name)) {
      islands.set(name, file);
    }
  }

  return islands;
};

/** What a page needs from the scan: its file, markup, and the MDX components. */
export interface UiSdkReactPage {
  /**
   * The components an MDX page renders without importing them, by tag: the
   * `islands/` files and the `components.ts` entries. Each is a file, or a
   * package specifier. Empty for an `.astro` file, which imports its own.
   */
  components: Map<string, string>;
  file: string;
  /** The source with code and comments blanked (see `mdxMarkup`). */
  markup: string;
}

/** A page's answer, with the local files it read. */
export interface UiSdkReactAnswer {
  files: Set<string>;
  uses: boolean;
}

/**
 * Whether a page renders a `@ui-sdk/react` component: it imports the package
 * or a local module that does, or it renders an MDX component that is one or
 * imports one. Returns the local files the answer read too, for dev to watch.
 */
export const pageUsesUiSdkReact = (
  scan: UiSdkReactScan,
  page: UiSdkReactPage
): UiSdkReactAnswer => {
  const files = new Set<string>();

  const sources = [
    ...importSpecifiers(page.markup, page.file).map((specifier) => ({
      local: resolveLocalImport(page.file, specifier),
      specifier,
    })),
    ...[...componentTags(page.markup)].flatMap((name) => {
      const source = page.components.get(name);

      return source
        ? [
            {
              local: isAbsolute(source) ? resolveFile(source) : null,
              specifier: source,
            },
          ]
        : [];
    }),
  ];

  const uses =
    sources.some(({ specifier }) => isUiSdkReactSpecifier(specifier)) ||
    sources.some(
      ({ local }) => local !== null && moduleUsesUiSdkReact(scan, local, files)
    );

  return { files, uses };
};
