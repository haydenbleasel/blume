import {
  SAMPLE_LANGUAGE_IDS,
  unknownSampleLanguages,
} from "../components/openapi/snippets.ts";
import { withBasePath } from "../core/base-path.ts";
import matter from "../core/frontmatter.ts";
import { EN_UI } from "../core/i18n-ui.ts";
import type { UIStrings } from "../core/i18n-ui.ts";
import { stripOrderingPrefix } from "../core/ordering-prefix.ts";
import type { FolderMeta } from "../core/schema.ts";
import { hashText } from "../core/sources/cache.ts";
import type {
  ContentSource,
  SourceContext,
  SourceEntry,
  SourceLoadResult,
  SourceRedirect,
} from "../core/sources/types.ts";
import type { Diagnostic } from "../core/types.ts";
import { extractAsyncApiOperations } from "./asyncapi.ts";
import type { AsyncApiDocument } from "./asyncapi.ts";
import { specIssues } from "./checks.ts";
import type { SpecIssue } from "./checks.ts";
import { extractGraphqlOperations } from "./graphql.ts";
import type { GraphqlDocument } from "./graphql.ts";
import { extractOperations } from "./model.ts";
import type {
  ApiDocument,
  ApiOperationRef,
  ApiSpecData,
  ApiTagRef,
  MovedRoute,
  OpenApiData,
} from "./model.ts";
import {
  InvalidSpecError,
  parseAsyncApiSpec,
  parseGraphqlSpec,
  parseSpec,
} from "./parse.ts";
import type { BlumeReferenceSource } from "./references.ts";
import { operationMdx, overviewMdx } from "./render-mdx.ts";
import type { RenderedPage } from "./render-mdx.ts";
import { SpecDependencyError } from "./spec-dependency-error.ts";

/**
 * The staged content source behind Blume's own API reference renderer (OpenAPI
 * and AsyncAPI alike). Each configured spec is parsed once here, then lowered
 * into one MDX page per operation plus an overview page — so operations become
 * first-class Blume pages (real routes, sidebar, search, i18n, OG) and the
 * parsed documents are handed to the generated `blume:openapi` module for the
 * UI components to render. The source keeps its historical `openapi` name for
 * both kinds — downstream consumers (`agents.llmsTxt.openapi`, the llms noindex
 * exemption) key on it as "the generated API reference source".
 */

/** A content source that also exposes the specs it parsed during `load()`. */
export interface OpenApiContentSource extends ContentSource {
  readonly kind: "openapi-source";
  /** Parsed spec data, populated by `load()`; `{}` before the first load. */
  openApiData: () => OpenApiData;
}

/** Narrow a content source to the OpenAPI source (to read its parsed specs). */
export const isOpenApiSource = (
  source: ContentSource
): source is OpenApiContentSource =>
  "kind" in source && source.kind === "openapi-source";

/** Route (`/reference/pet/add-pet`) to a staged content ref, without extension. */
const routeToRef = (route: string): string => route.replace(/^\/+/u, "");

/** Human label per spec kind, so one kind's failure never reads as another's. */
const KIND_LABELS = {
  asyncapi: "AsyncAPI",
  graphql: "GraphQL",
  openapi: "OpenAPI",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/** Diagnostic-code prefix per spec kind. */
const CODE_PREFIXES = {
  asyncapi: "BLUME_ASYNCAPI",
  graphql: "BLUME_GRAPHQL",
  openapi: "BLUME_OPENAPI",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/**
 * Parse-level warning code per kind: an offline cache fallback for any kind,
 * plus lossy 2.x→3.0 conversion notes for AsyncAPI — hence the broader codes
 * there and for GraphQL (OpenAPI keeps its historical one).
 */
const SPEC_WARNING_CODES = {
  asyncapi: "BLUME_ASYNCAPI_SPEC_WARNING",
  graphql: "BLUME_GRAPHQL_SPEC_WARNING",
  openapi: "BLUME_OPENAPI_STALE",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/**
 * Extract-level skip code per kind. OpenAPI keeps its historical code (the
 * only extract warning it emits is the unresolved $ref path item); the
 * GraphQL extractor currently skips nothing, so its code is reserved.
 */
const SKIPPED_CODES = {
  asyncapi: "BLUME_ASYNCAPI_SKIPPED_OPERATION",
  graphql: "BLUME_GRAPHQL_SKIPPED",
  openapi: "BLUME_OPENAPI_REF_PATH_ITEM",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/** `_EMPTY` diagnostic suggestion per kind. */
const EMPTY_SUGGESTIONS = {
  asyncapi:
    "Check the spec points at an AsyncAPI document with `channels` and `operations`.",
  graphql:
    "Check the spec points at a GraphQL schema (SDL or introspection JSON) whose root types declare fields.",
  openapi:
    "Check the spec points at an OpenAPI document with operations under `paths`.",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/** `_UNAVAILABLE` suggestion for a readable-but-invalid spec, per kind. */
const INVALID_SUGGESTIONS = {
  asyncapi:
    "Point the spec at an AsyncAPI document (a YAML or JSON file with an object at the top level).",
  graphql:
    "Point the spec at a GraphQL schema — SDL text or an introspection JSON result.",
  openapi:
    "Point the spec at an OpenAPI document (a YAML or JSON file with an object at the top level).",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/**
 * What to suggest for a spec that failed to load: the install command when
 * reading it needs a package the project lacks, a fix to the file when it
 * isn't a spec of its kind, and reachability for everything else (a fetch or
 * read failure).
 */
const failureSuggestion = (
  error: Error,
  kind: BlumeReferenceSource["kind"]
): string => {
  if (error instanceof SpecDependencyError) {
    return error.suggestion;
  }

  if (error instanceof InvalidSpecError) {
    return INVALID_SUGGESTIONS[kind];
  }

  return "Check the spec URL/path is reachable from the build environment; behind a proxy, set HTTP(S)_PROXY.";
};

/** The adapter that configures each kind, as a warning names it. */
const ADAPTER_NAMES = {
  asyncapi: "asyncapi()",
  graphql: "graphql()",
  openapi: "openapi()",
} satisfies Record<BlumeReferenceSource["kind"], string>;

/**
 * A warning for the `codeSamples` ids Blume generates no sample for, which
 * the operation pages would otherwise leave out without a sign. AsyncAPI's
 * ids name tools, matched against each operation's protocol binding, so only
 * the HTTP kinds are checked here.
 */
const unknownLanguageDiagnostics = (
  reference: BlumeReferenceSource
): Diagnostic[] => {
  if (reference.kind === "asyncapi") {
    return [];
  }

  const unknown = unknownSampleLanguages(reference.display.codeSamples);

  if (unknown.length === 0) {
    return [];
  }

  const names = unknown.map((id) => `"${id}"`).join(", ");
  const one = unknown.length === 1;

  return [
    {
      code: `${CODE_PREFIXES[reference.kind]}_UNKNOWN_CODE_SAMPLE`,
      message: `\`codeSamples\` in ${ADAPTER_NAMES[reference.kind]} lists ${names}, which ${one ? "isn't a language" : "aren't languages"} Blume generates samples in, so ${one ? "it's" : "they're"} left out of every operation page.`,
      severity: "warning",
      suggestion: `Use the ids Blume generates (${SAMPLE_LANGUAGE_IDS.join(", ")}) or an alias the reference docs list, or show your own samples with \`x-codeSamples\` in the spec.`,
    },
  ];
};

const toEntry = (rendered: RenderedPage, ref: string): SourceEntry => {
  const raw = matter.stringify(`${rendered.body}\n`, rendered.data);

  return {
    body: { format: "mdx", text: rendered.body },
    // Spread so the named frontmatter shape satisfies the open metadata
    // dictionary every source entry carries.
    data: { ...rendered.data },
    hash: hashText(raw),
    raw,
    ref,
  };
};

/** All staged entries for one spec: operations first, overview last. */
const specEntries = (
  spec: ApiSpecData,
  operations: ApiOperationRef[],
  reference: BlumeReferenceSource,
  strings: UIStrings["reference"]
): SourceEntry[] => {
  const entries = operations.map((operation) =>
    toEntry(
      operationMdx(spec, operation, reference),
      `${routeToRef(operation.route)}.mdx`
    )
  );

  // Overview last so an operation sets the section's routePath before the index
  // page is inserted (the group's routePath is derived from its first child).
  // A root-mounted reference refs `index.mdx`, not `/index.mdx`.
  const base = routeToRef(spec.route);
  entries.push(
    toEntry(
      overviewMdx(spec, reference, strings),
      base ? `${base}/index.mdx` : "index.mdx"
    )
  );

  return entries;
};

/**
 * Label each tag's sidebar group with the spec's own tag name, and order the
 * groups as the overview does: the spec's declared tag order, then first use
 * (see `operationCollector`), not alphabetically. The group label is
 * otherwise re-humanized from the tag's route slug (split on hyphens,
 * title-cased), which mangles authored casing and symbols — `OAuth2` →
 * "Oauth2", `Größe` → "Größe" only by luck of the slug. A source that names
 * its own `label` gets it on its route's group the same way (`GitHub (v2)`,
 * not "Github V2"). Keys are the directories under the reference route, the
 * same group paths `meta.ts` files use, so user-authored meta still
 * overrides these.
 *
 * Each group lists its operation pages in `operations` order, the spec's own
 * (see `extractOperations`), as the overview does, rather than letting the
 * sidebar sort them by label. A page's nav key is its file name without an
 * ordering prefix, as `meta.ts` `pages` entries are.
 */
const tagFolderMeta = (
  spec: ApiSpecData,
  tags: { slug: string; name: string }[],
  operations: ApiOperationRef[],
  groupLabel: string | undefined
): Record<string, FolderMeta> => {
  const base = routeToRef(spec.route);

  const meta: Record<string, FolderMeta> = Object.fromEntries(
    tags.map((tag, order) => [
      base ? `${base}/${tag.slug}` : tag.slug,
      {
        order,
        pages: operations
          .values()
          .filter((operation) => operation.tagSlug === tag.slug)
          .map((operation) =>
            stripOrderingPrefix(operation.route.split("/").at(-1) ?? "")
          )
          .toArray(),
        title: tag.name,
      },
    ])
  );

  // A root-mounted reference has no group of its own to name.
  if (groupLabel !== undefined && base) {
    meta[base] = { title: groupLabel };
  }

  return meta;
};

interface LoadedSpec {
  slug: string;
  spec: ApiSpecData;
  entries: SourceEntry[];
  /** Sidebar-group labels for the spec's tag directories. */
  folderMeta: Record<string, FolderMeta>;
  /** Redirects from the routes earlier releases gave its operations. */
  redirects: SourceRedirect[];
  /** Non-fatal notes from the load (e.g. an offline cache fallback). */
  diagnostics: Diagnostic[];
}

/** One parsed spec, whichever front-end read it — the kind dispatch seam. */
interface ParsedReference {
  document: ApiDocument | AsyncApiDocument | GraphqlDocument;
  warnings: string[];
  operations: ApiOperationRef[];
  tags: ApiTagRef[];
  /** Operation routes earlier releases gave elsewhere (see `operationCollector`). */
  moved: MovedRoute[];
  extractWarnings: string[];
  /** Spec mistakes that would render silently wrong (OpenAPI only). */
  issues?: SpecIssue[];
}

const parseReference = async (
  reference: BlumeReferenceSource,
  ctx: SourceContext,
  strings: UIStrings["reference"]
): Promise<ParsedReference> => {
  const options = { cacheDir: ctx.cacheDir, refresh: ctx.refresh };

  if (reference.kind === "asyncapi") {
    const { document, warnings } = await parseAsyncApiSpec(
      reference.spec,
      ctx.projectRoot,
      options
    );

    const extracted = extractAsyncApiOperations(document, reference.route);

    return {
      document,
      extractWarnings: extracted.warnings,
      moved: extracted.moved,
      operations: extracted.operations,
      tags: extracted.tags,
      warnings,
    };
  }

  if (reference.kind === "graphql") {
    const { document, warnings } = await parseGraphqlSpec(
      reference.spec,
      ctx.projectRoot,
      options
    );

    const extracted = extractGraphqlOperations(
      document,
      reference.route,
      strings
    );

    return {
      document,
      extractWarnings: extracted.warnings,
      moved: extracted.moved,
      operations: extracted.operations,
      tags: extracted.tags,
      warnings,
    };
  }

  const { document, issues, warnings } = await parseSpec(
    reference.spec,
    ctx.projectRoot,
    { ...options, overlays: reference.overlays }
  );

  const extracted = extractOperations(document, reference.route, strings);

  return {
    document,
    extractWarnings: extracted.warnings,
    issues: [...issues, ...specIssues(document), ...extracted.issues],
    moved: extracted.moved,
    operations: extracted.operations,
    tags: extracted.tags,
    warnings,
  };
};

/**
 * `strings` names what Blume adds to the sidebar — the overview page and the
 * groups it names itself — in the default locale's words, since the reference
 * is published in that locale.
 */
export const openApiSource = (
  references: BlumeReferenceSource[],
  ctx: SourceContext,
  strings: UIStrings["reference"] = EN_UI.reference
): OpenApiContentSource => {
  let parsed: OpenApiData = {};

  const loadReference = async (
    reference: BlumeReferenceSource
  ): Promise<LoadedSpec | Diagnostic> => {
    // Human label and diagnostic-code prefix for the spec's kind, so an
    // AsyncAPI failure never reads as an OpenAPI one.
    const kindLabel = KIND_LABELS[reference.kind];
    const codePrefix = CODE_PREFIXES[reference.kind];

    try {
      const {
        document,
        warnings,
        operations,
        tags,
        moved,
        extractWarnings,
        issues,
      } = await parseReference(reference, ctx, strings);

      const info = document.info ?? { title: reference.label, version: "" };
      // The playground proxy resolves here, not client-side: `true` selects
      // the built-in `/_api-proxy` route (mounted under the site `basePath`,
      // like every served URL this module emits), a non-empty string is an
      // external proxy used verbatim, and anything else (`false`, `""`)
      // means the Send button fetches the API directly.
      const { proxy: configuredProxy } = reference.display.playground;
      let proxy: string | false = false;

      if (configuredProxy === true) {
        proxy = withBasePath(reference.basePath, "/_api-proxy");
      } else if (configuredProxy !== false && configuredProxy !== "") {
        proxy = configuredProxy;
      }

      const spec: ApiSpecData = {
        codeSamples: reference.display.codeSamples,
        description: info.description ?? "",
        document,
        expandSchemas: reference.display.expandSchemas,
        kind: reference.kind,
        label: reference.label,
        // Operation pages flow through the content pipeline, which mounts them
        // under the site-wide `basePath` (staged entry refs below stay
        // base-less); serialize the served route so components link to the
        // pages' real URLs.
        operations: Object.fromEntries(
          operations.map((operation) => [
            operation.key,
            {
              ...operation,
              route: withBasePath(reference.basePath, operation.route),
            },
          ])
        ),
        playground: { enabled: reference.display.playground.enabled, proxy },
        route: reference.route,
        slug: reference.slug,
        tags,
        title: info.title ?? reference.label,
        version: info.version ?? "",
      };

      // Only GraphQL references carry a live endpoint and its auth (a schema
      // names no server); assigned separately so the keys stay absent
      // otherwise.
      if (reference.endpoint !== undefined) {
        spec.endpoint = reference.endpoint;
      }

      if (reference.auth !== undefined) {
        spec.auth = reference.auth;
      }

      return {
        diagnostics: [
          ...warnings.map((message) => ({
            code: SPEC_WARNING_CODES[reference.kind],
            message,
            severity: "warning" as const,
          })),
          ...extractWarnings.map((message) => ({
            code: SKIPPED_CODES[reference.kind],
            message: `In ${kindLabel} spec "${reference.spec}": ${message}`,
            severity: "warning" as const,
          })),
          ...(issues ?? []).map((issue) => ({
            code: issue.code,
            message: `In ${kindLabel} spec "${reference.spec}": ${issue.message}`,
            severity: "warning" as const,
            suggestion: issue.suggestion,
          })),
          // A document with no operations (say, a config file that happens to
          // parse as YAML) would otherwise build a nav tab onto an empty
          // reference with no hint why.
          ...(operations.length === 0
            ? [
                {
                  code: `${codePrefix}_EMPTY`,
                  message: `${kindLabel} spec "${reference.spec}" for ${reference.route} declares no operations; its API reference is empty.`,
                  severity: "warning" as const,
                  suggestion: EMPTY_SUGGESTIONS[reference.kind],
                },
              ]
            : []),
        ],
        entries: specEntries(spec, operations, reference, strings),
        folderMeta: tagFolderMeta(spec, tags, operations, reference.groupLabel),
        redirects: moved,
        slug: reference.slug,
        spec,
      };
    } catch (error) {
      // SAFETY: spec loading fails with Error instances (fetch, read, parse,
      // and missing-package errors alike).
      const failure = error as Error;

      return {
        code: `${codePrefix}_UNAVAILABLE`,
        message: `Could not load ${kindLabel} spec "${reference.spec}" for ${reference.route} (${failure.message}); its reference pages were skipped.`,
        // A configured-but-unloadable spec ships a dead nav tab (a 404 route),
        // so fail loudly in build (blocks under --strict) while staying a warning
        // in dev so offline work still runs.
        severity: ctx.mode === "build" ? "error" : "warning",
        suggestion: failureSuggestion(failure, reference.kind),
      };
    }
  };

  const load = async (): Promise<SourceLoadResult> => {
    const results = await Promise.all(references.map(loadReference));
    const entries: SourceEntry[] = [];

    // Route collisions recorded while deduping (see `blumeReferences`): a
    // dropped source loses a whole spec's pages, so warn even when the kept
    // spec loads cleanly.
    const diagnostics: Diagnostic[] = references.flatMap((reference) =>
      (reference.collisions ?? []).map((message) => ({
        code: "BLUME_OPENAPI_ROUTE_COLLISION",
        message,
        severity: "warning" as const,
      }))
    );

    // Display options belong to the adapter, which every one of its sources
    // repeats: one warning per distinct message.
    const languageWarnings = new Map(
      references
        .flatMap(unknownLanguageDiagnostics)
        .map((diagnostic) => [diagnostic.message, diagnostic])
    );

    diagnostics.push(...languageWarnings.values());
    const data: OpenApiData = {};
    const folderMeta: Record<string, FolderMeta> = {};
    const redirects: SourceRedirect[] = [];

    for (const result of results) {
      if ("severity" in result) {
        diagnostics.push(result);
        continue;
      }

      data[result.slug] = result.spec;
      entries.push(...result.entries);
      Object.assign(folderMeta, result.folderMeta);
      redirects.push(...result.redirects);
      diagnostics.push(...result.diagnostics);
    }

    parsed = data;

    return { diagnostics, entries, folderMeta, redirects };
  };

  return {
    kind: "openapi-source",
    load,
    name: "openapi",
    openApiData: () => parsed,
    staged: true,
  };
};
