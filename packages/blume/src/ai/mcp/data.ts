import { normalizeBasePath } from "../../core/base-path.ts";
import type { BlumeProject } from "../../core/project-graph.ts";
import type { Navigation } from "../../core/types.ts";
import { buildSearchDocuments } from "../../search/documents.ts";
import { pageFacets } from "../../search/facets.ts";
import type { OramaDoc } from "../../search/orama-index.ts";
import { agentMarkdown, buildRawMarkdown } from "../markdown.ts";

/** A page entry surfaced by the `list_pages` MCP tool. */
export interface McpRoute {
  contentType: string;
  description?: string;
  /** Declared facet values (`content.types.<type>.facets`), key → value. */
  facets?: Record<string, string>;
  indexable: boolean;
  lastModified: string | null;
  /** Resolved locale code (the default locale when not under i18n). */
  locale: string;
  route: string;
  title: string;
  /** Docs version (`""` for the current docs). */
  version: string;
}

/**
 * The self-contained snapshot the generated MCP endpoint serves. Bundles the
 * search documents, raw page Markdown, route list, and navigation so the server
 * works regardless of the configured search provider and needs no filesystem
 * access at request time. Serialized to `generated/mcp-data.json`.
 */
export interface McpData {
  /**
   * Normalized `deployment.base` (`""` or `/seg`), layered onto routes when
   * emitting URLs — the site is base-less and routes are base-less manifest
   * paths, matching the sitemap/llms.txt convention.
   */
  base: string;
  /**
   * The site's `i18n.defaultLocale`, when i18n is configured. Selects a
   * word-segmenting Orama tokenizer for every non-Latin script, so
   * `search_docs` can match CJK, Cyrillic, Greek, Hebrew, or Devanagari
   * content.
   */
  defaultLocale?: string;
  /**
   * Archived docs version ids, in configured order. Present only on a
   * versioned site; its presence is what makes `search_docs`/`list_pages`
   * default to the current docs.
   */
  archivedVersions?: string[];
  documents: OramaDoc[];
  instructions?: string;
  name: string;
  navigation: Navigation;
  /** Per-locale trees for a locale-aware `get_navigation` (i18n sites only). */
  navigationByLocale?: Record<string, Navigation>;
  /** Per-archived-version trees, keyed by version id then locale code. */
  navigationByVersion?: Record<string, Record<string, Navigation>>;
  pages: Record<string, string>;
  routes: McpRoute[];
  site: string | null;
  version: string;
}

/** Build the MCP data snapshot from a resolved project. */
export const buildMcpData = async (project: BlumeProject): Promise<McpData> => {
  const { config, graph, manifest } = project;

  const [documents, rawMarkdown] = await Promise.all([
    // The MCP server is independent of on-page search, so index docs even when
    // the search provider is `none`. Documents are agent-facing, so
    // `<Visibility>` resolves like `get_page`/llms-full.txt (web-only content
    // removed, agents-only kept).
    buildSearchDocuments(project, {
      audience: "agents",
      includeWhenDisabled: true,
    }),
    buildRawMarkdown(project),
  ]);

  // `get_page` serves the agent variant: components downleveled to Markdown.
  const pages = Object.fromEntries(
    Object.entries(rawMarkdown).map(([route, entry]) => [
      route,
      agentMarkdown(entry),
    ])
  );

  const pageById = new Map(graph.pages.map((page) => [page.id, page]));

  const routes: McpRoute[] = [];

  // Fallback routes render the fallback locale's page at another locale's
  // URL: listing them would pass that page off as a translation, once per
  // locale. `get_page` still resolves them through `pages`, as llms.txt and
  // search leave them out.
  for (const route of manifest.routes) {
    if (route.hidden || route.fallback) {
      continue;
    }

    const page = pageById.get(route.id);
    const facets = page ? pageFacets(page, config) : undefined;

    const entry: McpRoute = {
      contentType: route.contentType,
      description: page?.description,
      indexable: route.indexable,
      lastModified: route.lastModified ?? null,
      locale: route.locale,
      route: route.path,
      title: route.title,
      version: route.version,
    };

    if (facets) {
      entry.facets = facets;
    }

    routes.push(entry);
  }

  const data: McpData = {
    base: normalizeBasePath(config.deployment.options.base),
    defaultLocale: config.i18n?.defaultLocale,
    documents: documents.map((doc) => {
      const document: OramaDoc = {
        content: doc.content,
        contentType: doc.contentType,
        description: doc.description,
        locale: doc.locale,
        route: doc.route,
        title: doc.title,
        version: doc.version,
      };

      if (doc.facets) {
        document.facets = doc.facets;
      }

      if (doc.boost !== undefined) {
        document.boost = doc.boost;
      }

      if (doc.keywords) {
        document.keywords = doc.keywords;
      }

      return document;
    }),
    instructions: config.agents.mcp.instructions,
    name: config.agents.mcp.name ?? config.title,
    navigation: graph.navigation,
    pages,
    routes,
    site: config.deployment.options.site ?? null,
    version: manifest.blumeVersion,
  };

  if (config.versions) {
    data.archivedVersions = config.versions.archived.map(
      (version) => version.id
    );
    data.navigationByVersion = graph.navigationByVersion;
  }

  if (config.i18n) {
    data.navigationByLocale = graph.navigationByLocale;
  }

  return data;
};
