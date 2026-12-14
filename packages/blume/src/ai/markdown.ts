import { readFile } from "node:fs/promises";

import { hasGeneratedChangelog } from "../astro/pages.ts";
import { CHANGELOG_INDEX_ROUTE } from "../core/changelog-index.ts";
import { rewriteRelativeAssets } from "../core/content-assets.ts";
import { discoverPages, discoverPagesSync } from "../core/custom-pages.ts";
import matter from "../core/frontmatter.ts";
import type { BlumeProject } from "../core/project-graph.ts";
import { readExpandedEntryText } from "../core/sources/read.ts";
import type { PageRecord, RouteManifestEntry } from "../core/types.ts";
import { advertisedConfig, servesMcp } from "./agent-surface.ts";
import { buildChangelogIndexMarkdown } from "./changelog-markdown.ts";
import { downlevelComponents } from "./component-markdown.ts";
import { buildLlmsIndex } from "./llms.ts";
import { relativeLinkRewriter } from "./relative-links.ts";
import { projectComponentSerializers } from "./serializers.ts";
import { servesSkillsIndex } from "./skills.ts";
import { applyAgentVisibility } from "./visibility.ts";

/** One route's raw-Markdown variants. */
export interface RawMarkdownEntry {
  /**
   * The agent-facing Markdown served at `/<route>.md`: supported components
   * downleveled to plain Markdown (`<TypeTable>` → table, `<Callout>` →
   * blockquote, …). Present only when downleveling changed something, so
   * component-free pages aren't stored twice.
   */
  md?: string;
  /** The original source, served verbatim at `/<route>.mdx`. */
  mdx: string;
}

/** The Markdown an agent should read for a route. */
export const agentMarkdown = (entry: RawMarkdownEntry): string =>
  entry.md ?? entry.mdx;

/**
 * Estimated token count of a Markdown document, for the `x-markdown-tokens`
 * response header (the convention Cloudflare's Markdown for Agents ships; the
 * tokenizer is unspecified there too, so this is the common ~4-characters-
 * per-token estimate). Kept in sync with the inline computation in
 * `rawMarkdownEndpointTemplate`, which can't import build-time code.
 */
export const markdownTokenCount = (text: string): number =>
  Math.ceil(text.length / 4);

/**
 * Map every route to its raw source Markdown. Powers the `<route>.md` and
 * `<route>.mdx` endpoints: `.mdx` serves the original source so tools can see
 * exactly what the author wrote, while `.md` downlevels supported components
 * to plain Markdown for consumers that can't interpret JSX. `<Visibility>`
 * audiences are resolved for agents in both variants: web-only content is
 * removed, agents-only unwrapped. Relative image references are rewritten to
 * their served `/blume-assets/content/…` URLs in both variants too — an agent
 * fetches these endpoints by URL, where a colocated `./diagram.png` resolves
 * to nothing — and relative page links to the routes they mean, as the
 * rendered page's are (see `relative-links.ts`).
 */
export const buildRawMarkdown = async (
  project: BlumeProject
): Promise<Record<string, RawMarkdownEntry>> => {
  const pageById = new Map(project.graph.pages.map((page) => [page.id, page]));

  const components = projectComponentSerializers(project);
  const rewriteLinks = relativeLinkRewriter(project);

  const readRoute = async (
    route: RouteManifestEntry,
    page: PageRecord | undefined
  ): Promise<string> => {
    if (page) {
      return await readExpandedEntryText(project, page);
    }

    return route.sourcePath ? await readFile(route.sourcePath, "utf-8") : "";
  };

  const entries = await Promise.all(
    project.manifest.routes.map(async (route) => {
      const page = pageById.get(route.id);
      let text = await readRoute(route, page);

      if (route.sourcePath) {
        text = rewriteRelativeAssets({
          deployBase: project.config.deployment.options.base,
          format: page?.format ?? null,
          projectRoot: project.context.root,
          source: text,
          sourcePath: route.sourcePath,
        });
      }

      // `./install` means the page's sibling, not whatever the `.md` URL an
      // agent fetched resolves it to, and `/install` gains the base and the
      // page's locale the rendered link has — remote content included.
      text = rewriteLinks(text, {
        entryId: page?.entryId,
        format: page?.format,
        route: route.path,
        sourcePath: route.sourcePath,
      });
      const source = applyAgentVisibility(text);
      // The `.md` variant keeps the front-matter block in the output, but its
      // data must also be in scope for `prop={frontmatter.*}` expressions.
      const md = downlevelComponents(source, components, matter(source).data);

      const entry: RawMarkdownEntry =
        md === source ? { mdx: source } : { md, mdx: source };

      return [route.path, entry] as const;
    })
  );

  const map = Object.fromEntries(entries);

  const userPages = project.context.pagesRoot
    ? await discoverPages(project.context.pagesRoot)
    : [];

  // A landing-page homepage (user `.astro` page, or no home route at all) has
  // no Markdown source, but agents negotiating `Accept: text/markdown` on `/`
  // still expect a Markdown answer. The llms.txt index — the machine-readable
  // representation of the site a landing page fronts — becomes its mirror, so
  // `/index.md` always exists (see `markdownRoutePaths`). Like llms.txt, it
  // leaves out an MCP server a page's route kept from being generated.
  if (!map["/"]) {
    map["/"] = {
      mdx: buildLlmsIndex({
        ...project,
        config: advertisedConfig(project.config, {
          mcp: servesMcp(project, userPages),
          // Skills are collected at the end of the build, after this runs.
          skills: servesSkillsIndex(project.config),
        }),
      }),
    };
  }

  // The generated changelog index has no source either; its release list is
  // its mirror, so `/changelog.md` and `get_page` answer as the page does.
  if (hasGeneratedChangelog(project, userPages)) {
    map[CHANGELOG_INDEX_ROUTE] = { mdx: buildChangelogIndexMarkdown(project) };
  }

  return map;
};

/**
 * Every route path with a raw-Markdown mirror: the manifest routes, plus the
 * homepage when its mirror is the synthesized llms.txt fallback and the
 * generated changelog index (see `buildRawMarkdown`). This is the route list the negotiation surfaces (dev
 * middleware, Vercel routing config) and the homepage `Link` header build
 * from, so `Accept: text/markdown` on `/` resolves even when the homepage is
 * a landing page.
 */
export const markdownRoutePaths = (project: BlumeProject): string[] => {
  const paths = project.manifest.routes.map((route) => route.path);

  if (!paths.includes("/")) {
    paths.push("/");
  }

  const userPages = project.context.pagesRoot
    ? discoverPagesSync(project.context.pagesRoot)
    : [];

  if (hasGeneratedChangelog(project, userPages)) {
    paths.push(CHANGELOG_INDEX_ROUTE);
  }

  return paths;
};
