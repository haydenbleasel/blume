import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import {
  createAskContext,
  excerptHeading,
  parsePage,
  relevantExcerpt,
  sectionExcerpt,
} from "../src/ai/ask-context.ts";
import type { AskData } from "../src/ai/ask-context.ts";
import { buildAskData } from "../src/ai/ask-data.ts";
import { resolveAskBackend } from "../src/ai/ask.ts";
// The factories through the `blume/ai` entry a config imports them from.
import {
  anthropic,
  gateway,
  gemini,
  grok,
  inkeep,
  llmgateway,
  openai,
  openaiCompatible,
  openrouter,
} from "../src/ai/index.ts";
import { buildLlmsFiles } from "../src/ai/llms.ts";
import {
  buildRawMarkdown,
  markdownRoutePaths,
  markdownTokenCount,
} from "../src/ai/markdown.ts";
import {
  applyAgentVisibility,
  applyAudienceVisibility,
} from "../src/ai/visibility.ts";
import {
  askEndpointTemplate,
  runtimeDependencies,
} from "../src/astro/templates.ts";
import { buildContentGraph } from "../src/core/graph.ts";
import type { BlumeProject } from "../src/core/project-graph.ts";
import {
  assistantReasoningLevels,
  blumeConfigSchema,
  pageMetaSchema,
} from "../src/core/schema.ts";
import type {
  AssistantConfig,
  BlumeConfigInput,
  OpenInChatProvider,
} from "../src/core/schema.ts";
import type {
  BlumeManifest,
  ContentGraph,
  PageRecord,
  ProjectContext,
  RouteManifestEntry,
} from "../src/core/types.ts";
import { node } from "../src/deploy/adapters/index.ts";

/** The `ai.assistant` block as the config schema accepts it, pre-parse. */
type AskConfigInput = NonNullable<
  NonNullable<BlumeConfigInput["ai"]>["assistant"]
>;

/** Parse an `ai.assistant` block through the full schema so defaults are applied. */
const askConfig = (ask: AskConfigInput): AssistantConfig =>
  // SAFETY: an explicit `ask` block was just passed in, so the parsed config
  // always carries `ai.assistant`.
  blumeConfigSchema.parse({ ai: { assistant: ask } }).ai
    .assistant as AssistantConfig;

/** The runtime deps declared for a given `ai.assistant` block (or default config). */
const runtimeDeps = (ask?: AskConfigInput): string[] =>
  runtimeDependencies({
    config: blumeConfigSchema.parse(ask ? { ai: { assistant: ask } } : {}),
    needsReact: false,
  });

let root: string;
const sources = new Map<string, string>();

const makePage = (
  id: string,
  route: string,
  title: string,
  over: Partial<PageRecord> = {}
): PageRecord => ({
  anchors: [],
  contentType: "doc",
  format: "md",
  groups: [],
  headings: [],
  id,
  links: [],
  locale: "",
  meta: pageMetaSchema.parse({}),
  navPath: id,
  route,
  segments: [],
  source: { name: "filesystem", ref: id },
  sourcePath: join(root, id),
  title,
  translationKey: route,
  version: "",
  versionKey: route,
  ...over,
});

const makeProject = (
  pages: PageRecord[],
  config: BlumeConfigInput = {}
): BlumeProject => {
  const parsed = blumeConfigSchema.parse({
    deployment: { site: "https://example.com/" },
    description: "Desc",
    title: "Docs",
    ...config,
  });

  const routes: Partial<RouteManifestEntry>[] = pages.map((page) => ({
    path: page.route,
    sourcePath: page.sourcePath,
  }));

  const project: Partial<BlumeProject> = {
    config: parsed,
    // SAFETY: the ai builders under test read only `root` from the context.
    context: { root } as ProjectContext,
    graph: buildContentGraph(pages, {
      folderMeta: new Map(),
      i18n: parsed.i18n,
      navigation: parsed.navigation,
    }),
    // SAFETY: the ai builders read only each route's path and sourcePath.
    manifest: { routes } as BlumeManifest,
    // No API reference: the downlevel pass finds no OpenAPI source and the
    // reference serializers decline.
    sources: [],
  };

  // SAFETY: the ai builders touch only config, context, graph, manifest, and
  // sources.
  return project as BlumeProject;
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "blume-ai-"));

  const files = {
    "a.md": "---\ntitle: Alpha\n---\n# Alpha\n\nBody A.\n",
    "b.md": "---\ntitle: Beta\n---\n# Beta\n\nBody B.\n",
    "c.md": "---\ntitle: Gamma\n---\n# Gamma\n\nDraft body.\n",
    "comp.md":
      '---\ntitle: Comp\n---\n# Comp\n\n<Component path="forms/login" />\n',
    "f.md":
      '---\ntitle: Lifecycle\nstatus: retracted\n---\n# F\n\n<Callout type="warning" title={frontmatter.status}>Withdrawn.</Callout>\n',
    "t.md":
      '---\ntitle: Table\n---\n# Table\n\n<Callout type="warning">Mind the gap.</Callout>\n',
    "u.md": "# Install `blume`\n\nBody U.\n",
    "v.md": [
      "---",
      "title: Vis",
      "---",
      "# Vis",
      "",
      '<Visibility for="web">',
      "Web-only body.",
      "</Visibility>",
      "",
      '<Visibility for="agents">',
      "Agent-only body.",
      "</Visibility>",
      "",
      "```astro",
      '<Visibility for="web">Sample markup.</Visibility>',
      "```",
      "",
    ].join("\n"),
    "w.md": "Wiki page\n=========\n\nBody W.\n\n# Wiki page\n",
    "x.md": "# Overview\n\nBody X.\n",
  };

  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      sources.set(rel, content);
      await writeFile(join(root, rel), content);
    })
  );
});

afterAll(async () => {
  await rm(root, { force: true, recursive: true });
});

const project = (): BlumeProject =>
  makeProject([
    makePage("b.md", "/b", "Beta"),
    makePage("a.md", "/a", "Alpha", { description: "First" }),
    makePage("c.md", "/c", "Gamma", {
      meta: pageMetaSchema.parse({ draft: true }),
    }),
  ]);

describe("buildLlmsFiles — index", () => {
  it("lists non-draft pages under a Docs section with absolute links", async () => {
    const { index } = await buildLlmsFiles(project());
    expect(index).toContain("# Docs");
    expect(index).toContain("> Desc");
    expect(index).toContain("## Docs");
    // Page links only — the trailing "Agent resources" section has its own.
    const pages = index.split("## Agent resources")[0] ?? "";
    const links = pages.split("\n").filter((line) => line.startsWith("- ["));
    expect(links).toStrictEqual([
      "- [Alpha](https://example.com/a): First",
      "- [Beta](https://example.com/b)",
    ]);
    expect(index).not.toContain("Gamma");
  });

  it("places agents.llmsTxt.details between the summary and the sections", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/a", "Alpha")], {
        agents: {
          llmsTxt: {
            details: "## When to use Docs\n\nReach for Docs when you ship.",
          },
        },
      })
    );

    expect(
      index.startsWith(
        "# Docs\n\n> Desc\n\n## When to use Docs\n\nReach for Docs when you ship.\n\n## Docs\n"
      )
    ).toBe(true);
  });

  it("omits the details block when none is configured", async () => {
    const { index } = await buildLlmsFiles(project());
    expect(index.startsWith("# Docs\n\n> Desc\n\n## Docs\n")).toBe(true);
  });

  it("summarizes each page with its meta description", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([
        // A generated reference page often sets only `seo.description`.
        makePage("a.md", "/ref", "Ref", {
          meta: pageMetaSchema.parse({ seo: { description: "From seo" } }),
        }),
        // `seo.description` wins, as in the page's <meta name="description">.
        makePage("b.md", "/both", "Both", {
          description: "Subtitle",
          meta: pageMetaSchema.parse({ seo: { description: "Meta" } }),
        }),
      ])
    );

    expect(index).toContain("- [Ref](https://example.com/ref): From seo");
    expect(index).toContain("- [Both](https://example.com/both): Meta");
  });
});

/** The lines of an llms.txt index's trailing "Agent resources" section. */
const agentResources = (index: string): string[] =>
  (index.split("## Agent resources\n\n")[1] ?? "").trimEnd().split("\n");

describe("buildLlmsFiles — agent resources", () => {
  it("always lists llms-full.txt and the per-page Markdown mirror, plus the sitemap when a site is set", async () => {
    const { index } = await buildLlmsFiles(project());
    expect(agentResources(index)).toStrictEqual([
      "- [llms-full.txt](https://example.com/llms-full.txt): The full Markdown of every page in one file.",
      "- [Page Markdown](https://example.com/index.md): Append `.md` to any page URL to fetch that page as raw Markdown.",
      "- [JSON API](https://example.com/api/docs/pages.json): Page index of the JSON docs API; each entry links the page's JSON and Markdown forms. Described by the OpenAPI document at https://example.com/openapi.json.",
      // The generated site skill (`agents.skillMd`).
      "- [Agent skills](https://example.com/.well-known/agent-skills/index.json): Agent Skills discovery index of the skills this site publishes.",
      "- [API catalog](https://example.com/.well-known/api-catalog): RFC 9727 linkset of the APIs documented here.",
      "- [AI catalog](https://example.com/.well-known/ai-catalog.json): ARD manifest of the agent-facing resources on this site (MCP server, skills, APIs).",
      "- [agent-readability.json](https://example.com/agent-readability.json): Manifest of every agent-facing artifact on this site.",
      "- [Sitemap](https://example.com/sitemap.xml): Every indexable page URL with its last-modified date.",
    ]);
  });

  it("adds the MCP server, skills index, and API catalog when configured, and drops disabled artifacts", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/a", "Alpha")], {
        agents: {
          agentReadability: false,
          api: false,
          mcp: { enabled: true, route: "/docs-mcp" },
          skills: "./skills",
        },
        deployment: node({ site: "https://example.com/" }),
        seo: { sitemap: false },
      })
    );

    expect(agentResources(index)).toStrictEqual([
      "- [llms-full.txt](https://example.com/llms-full.txt): The full Markdown of every page in one file.",
      "- [Page Markdown](https://example.com/index.md): Append `.md` to any page URL to fetch that page as raw Markdown.",
      "- [MCP server](https://example.com/docs-mcp): Streamable HTTP Model Context Protocol server with search_docs, get_page, list_pages, and get_navigation tools, plus every page as a resource. Discovery document: https://example.com/.well-known/mcp.json",
      "- [Agent skills](https://example.com/.well-known/agent-skills/index.json): Agent Skills discovery index of the skills this site publishes.",
      "- [API catalog](https://example.com/.well-known/api-catalog): RFC 9727 linkset of the APIs documented here.",
      "- [AI catalog](https://example.com/.well-known/ai-catalog.json): ARD manifest of the agent-facing resources on this site (MCP server, skills, APIs).",
    ]);
  });

  it("keeps links root-relative under deployment.base without a site, and skips the sitemap", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/a", "Alpha")], {
        deployment: { base: "/docs" },
      })
    );

    const lines = agentResources(index);
    expect(lines[0]).toBe(
      "- [llms-full.txt](/docs/llms-full.txt): The full Markdown of every page in one file."
    );
    expect(lines.some((line) => line.includes("sitemap.xml"))).toBe(false);
  });

  it("lists the published skills with their (one-line) descriptions", async () => {
    const { index } = await buildLlmsFiles(project(), {
      skills: [
        {
          content: new Uint8Array(),
          description:
            "Build docs with Docs.\n  Use when a project depends on `docs`.",
          digest: "sha256:0",
          name: "docs",
          path: "docs/SKILL.md",
          type: "skill-md",
        },
        {
          content: new Uint8Array(),
          description: "Migrate a site.",
          digest: "sha256:1",
          name: "docs-migrate",
          path: "docs-migrate.tar.gz",
          type: "archive",
        },
      ],
    });

    expect(index).toContain(
      "## Agent skills\n\n- [docs](https://example.com/.well-known/agent-skills/docs/SKILL.md): Build docs with Docs. Use when a project depends on `docs`.\n- [docs-migrate](https://example.com/.well-known/agent-skills/docs-migrate.tar.gz): Migrate a site.\n\n## Agent resources"
    );
  });

  it("has no skills section when none are passed", async () => {
    const { index } = await buildLlmsFiles(project(), { skills: [] });
    expect(index).not.toContain("## Agent skills");
  });
});

describe("buildLlmsFiles — RSS feeds", () => {
  it("links the RSS feed for each content type that has pages", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([
        makePage("a.md", "/blog/post", "Post", { contentType: "blog" }),
        makePage("b.md", "/b", "Beta"),
      ])
    );

    expect(index).toContain("## RSS Feeds");
    expect(index).toContain(
      "- [Docs — Blog](https://example.com/blog/rss.xml)"
    );
    // Changelog is a default RSS type but has no pages here, so no feed.
    expect(index).not.toContain("/changelog/rss.xml");
  });

  it("layers deployment.base onto the feed link", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [makePage("a.md", "/blog/post", "Post", { contentType: "blog" })],
        { deployment: { base: "/docs", site: "https://example.com/" } }
      )
    );

    expect(index).toContain(
      "- [Docs — Blog](https://example.com/docs/blog/rss.xml)"
    );
  });

  it("omits the feeds section when RSS is disabled", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [makePage("a.md", "/blog/post", "Post", { contentType: "blog" })],
        { seo: { rss: { enabled: false } } }
      )
    );

    expect(index).not.toContain("## RSS Feeds");
  });

  it("omits the feeds section without a deployment site", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [makePage("a.md", "/blog/post", "Post", { contentType: "blog" })],
        { deployment: {} }
      )
    );

    expect(index).not.toContain("## RSS Feeds");
  });
});

describe("buildLlmsFiles — navigation structure", () => {
  it("mirrors the sidebar tree: folders become nested headings", async () => {
    const { index } = await buildLlmsFiles(
      makeProject([
        makePage("index.md", "/", "Home", {
          body: { format: "md", text: "Home body." },
        }),
        makePage("guides/install.md", "/guides/install", "Install", {
          body: { format: "md", text: "Install body." },
          navPath: "guides/install.md",
        }),
        makePage(
          "guides/advanced/tuning.md",
          "/guides/advanced/tuning",
          "Tuning",
          {
            body: { format: "md", text: "Tuning body." },
            navPath: "guides/advanced/tuning.md",
          }
        ),
      ])
    );

    // Root loose pages get a Docs section; each folder is a heading whose
    // depth follows its nesting.
    expect(index).toContain("## Docs\n\n- [Home](https://example.com/)");
    expect(index).toContain(
      "## Guides\n\n- [Install](https://example.com/guides/install)"
    );
    expect(index).toContain(
      "### Advanced\n\n- [Tuning](https://example.com/guides/advanced/tuning)"
    );
  });

  it("keeps a group's own index page at the top of its section", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [
          makePage("guides/index.md", "/guides", "Guides Overview", {
            body: { format: "md", text: "Overview body." },
            navPath: "guides/index.md",
          }),
          makePage("guides/install.md", "/guides/install", "Install", {
            body: { format: "md", text: "Install body." },
            navPath: "guides/install.md",
          }),
        ],
        {
          navigation: {
            sidebar: [
              { items: ["guides/install"], label: "Guides", root: "guides" },
            ],
          },
        }
      )
    );

    // The explicit-config group links its index page on the group itself
    // (`root`), not as a child; it still leads the section's link list.
    expect(index).toContain(
      "## Guides\n\n- [Guides Overview](https://example.com/guides)"
    );
    expect(index).toContain("- [Install](https://example.com/guides/install)");
  });

  it("appends pages an explicit sidebar omits under Other, route-sorted", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [
          makePage("a.md", "/a", "Alpha", { description: "First" }),
          makePage("c.md", "/c", "Gamma"),
          makePage("b.md", "/b", "Beta"),
        ],
        { navigation: { sidebar: ["a"] } }
      )
    );

    expect(index).toContain("## Docs\n\n- [Alpha](https://example.com/a)");
    expect(index).toContain(
      "## Other\n\n- [Beta](https://example.com/b)\n- [Gamma](https://example.com/c)"
    );
  });

  it("labels non-default locale trees with the locale under i18n", async () => {
    const { index } = await buildLlmsFiles(
      makeProject(
        [
          makePage("a.md", "/a", "Alpha", { locale: "en" }),
          // The helper defaults versionKey/translationKey to the route; both
          // are locale-agnostic by contract, so override them here.
          makePage("a.md", "/fr/a", "Alpha FR", {
            locale: "fr",
            navPath: "a.md",
            translationKey: "/a",
            versionKey: "/a",
          }),
        ],
        {
          i18n: {
            defaultLocale: "en",
            locales: [
              { code: "en", label: "English" },
              { code: "fr", label: "Français" },
            ],
          },
        }
      )
    );

    // The default locale renders unlabeled; other locales get a section whose
    // own groups start one level deeper.
    expect(index).toContain("## Docs\n\n- [Alpha](https://example.com/a)");
    expect(index).toContain(
      "## Français\n\n### Docs\n\n- [Alpha FR](https://example.com/fr/a)"
    );
  });

  it("falls back to a flat Docs list when locale trees are missing", async () => {
    const proj = makeProject(
      [makePage("a.md", "/a", "Alpha", { locale: "en" })],
      {
        i18n: {
          defaultLocale: "en",
          locales: [
            { code: "en", label: "English" },
            { code: "fr", label: "Français" },
          ],
        },
      }
    );

    proj.graph.navigationByLocale = {};
    const { index } = await buildLlmsFiles(proj);
    // Every page lands in the leftover pass, which titles itself "Docs" when
    // nothing else was emitted.
    expect(index).toContain("## Docs\n\n- [Alpha](https://example.com/a)");
    expect(index).not.toContain("## Other");
  });
});

const apiPage = (): PageRecord =>
  makePage("openapi:reference/get-pet.mdx", "/reference/get-pet", "Get Pet", {
    body: { format: "mdx", text: "API operation body." },
    navPath: "reference/get-pet.mdx",
    source: { name: "openapi", ref: "reference/get-pet.mdx" },
  });

describe("buildLlmsFiles — agents.llmsTxt.openapi", () => {
  it("includes generated API reference pages by default", async () => {
    const { full, index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/a", "Alpha"), apiPage()])
    );

    expect(index).toContain("## Reference");
    expect(index).toContain(
      "- [Get Pet](https://example.com/reference/get-pet)"
    );
    expect(full).toContain("API operation body.");
  });

  it("drops them from both files when openapi is false", async () => {
    const { full, index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/a", "Alpha"), apiPage()], {
        agents: { llmsTxt: { openapi: false } },
      })
    );

    expect(index).toContain("- [Alpha]");
    expect(index).not.toContain("Get Pet");
    // The section left empty by the exclusion emits no heading at all.
    expect(index).not.toContain("## Reference");
    expect(full).toContain("Body A.");
    expect(full).not.toContain("API operation body.");
  });

  it("keeps noindex API references in LLM files unless explicitly excluded", async () => {
    const included = apiPage();
    included.meta.seo.noindex = true;
    const { full, index } = await buildLlmsFiles(makeProject([included]));
    expect(index).toContain("Get Pet");
    expect(full).toContain("API operation body.");

    included.meta.ai.exclude = true;
    const excluded = await buildLlmsFiles(makeProject([included]));
    expect(excluded.index).not.toContain("Get Pet");
    expect(excluded.full).not.toContain("API operation body.");
  });
});

describe("agents.llmsTxt schema", () => {
  it("resolves the boolean shorthand and the object form", () => {
    expect(blumeConfigSchema.parse({}).agents.llmsTxt).toStrictEqual({
      enabled: true,
      openapi: true,
    });
    expect(
      blumeConfigSchema.parse({ agents: { llmsTxt: false } }).agents.llmsTxt
    ).toStrictEqual({ enabled: false, openapi: true });
    expect(
      blumeConfigSchema.parse({ agents: { llmsTxt: { openapi: false } } })
        .agents.llmsTxt
    ).toStrictEqual({ enabled: true, openapi: false });
  });

  it("keeps a trimmed details block and rejects a blank one", () => {
    expect(
      blumeConfigSchema.parse({
        agents: { llmsTxt: { details: "  ## When to use\n\nNow.  " } },
      }).agents.llmsTxt
    ).toStrictEqual({
      details: "## When to use\n\nNow.",
      enabled: true,
      openapi: true,
    });
    expect(() =>
      blumeConfigSchema.parse({ agents: { llmsTxt: { details: "   " } } })
    ).toThrow();
  });
});

describe("ai.openInChat schema", () => {
  it("defaults to every provider, in display order", () => {
    const expected: OpenInChatProvider[] = [
      "v0",
      "chatgpt",
      "claude",
      "t3",
      "scira",
      "cursor",
    ];

    expect(blumeConfigSchema.parse({}).ai.openInChat).toStrictEqual(expected);
    expect(
      blumeConfigSchema.parse({ ai: { openInChat: true } }).ai.openInChat
    ).toStrictEqual(expected);
  });

  it("normalizes false to an empty list", () => {
    expect(
      blumeConfigSchema.parse({ ai: { openInChat: false } }).ai.openInChat
    ).toStrictEqual([]);
  });

  it("keeps a provider subset in the configured order", () => {
    expect(
      blumeConfigSchema.parse({ ai: { openInChat: ["claude", "v0"] } }).ai
        .openInChat
    ).toStrictEqual(["claude", "v0"]);
  });

  it("rejects unknown providers", () => {
    expect(() =>
      blumeConfigSchema.parse({ ai: { openInChat: ["copilot"] } })
    ).toThrow();
  });

  it("rejects a repeated provider", () => {
    expect(() =>
      blumeConfigSchema.parse({ ai: { openInChat: ["claude", "claude"] } })
    ).toThrow("ai.openInChat must not repeat a provider.");
  });
});

describe("buildLlmsFiles — full", () => {
  it("emits each page body with its source URL, excluding drafts", async () => {
    const { full } = await buildLlmsFiles(project());
    expect(full).toContain("Source: https://example.com/a");
    expect(full).toContain("Body A.");
    expect(full).toContain("Body B.");
    // The section separator joins page bodies.
    expect(full).toContain("\n---\n");
    expect(full).not.toContain("Draft body.");
  });

  it("drops the opening heading a page's title came from, which the section already opens with", async () => {
    const { full } = await buildLlmsFiles(
      makeProject([
        makePage("u.md", "/u", "Install blume"),
        makePage("w.md", "/w", "Wiki page"),
        makePage("x.md", "/x", "Getting started"),
      ])
    );

    expect(full).toContain(
      "# Install blume\nSource: https://example.com/u\n\nBody U."
    );
    expect(full).not.toContain("# Install `blume`");
    // A setext heading goes the same way; a later one with the same text stays.
    expect(full).toContain(
      "# Wiki page\nSource: https://example.com/w\n\nBody W.\n\n# Wiki page"
    );
    // A heading that isn't the title stays.
    expect(full).toContain(
      "# Getting started\nSource: https://example.com/x\n\n# Overview\n\nBody X."
    );
  });
});

describe("buildLlmsFiles — visibility and encoding", () => {
  it("excludes hidden and noindex pages, matching the sitemap", async () => {
    const { full, index } = await buildLlmsFiles(
      makeProject([
        makePage("a.md", "/a", "Alpha"),
        makePage("b.md", "/b", "Beta", {
          meta: pageMetaSchema.parse({ sidebar: { hidden: true } }),
        }),
        makePage("c.md", "/c", "Gamma", {
          meta: pageMetaSchema.parse({ seo: { noindex: true } }),
        }),
      ])
    );

    expect(index).toContain("- [Alpha]");
    expect(index).not.toContain("Beta");
    expect(index).not.toContain("Gamma");
    expect(full).toContain("Body A.");
    expect(full).not.toContain("Body B.");
    expect(full).not.toContain("Draft body.");
  });

  it("percent-encodes page URLs, matching the sitemap", async () => {
    const { full, index } = await buildLlmsFiles(
      makeProject([makePage("a.md", "/tips & tricks", "Tips")])
    );

    expect(index).toContain("(https://example.com/tips%20&%20tricks)");
    expect(full).toContain("Source: https://example.com/tips%20&%20tricks");
  });
});

const sitelessProject = (config: BlumeConfigInput = {}): BlumeProject =>
  makeProject([makePage("a.md", "/a", "Alpha", { description: "First" })], {
    deployment: {},
    description: undefined,
    title: "Docs",
    ...config,
  });

describe("buildLlmsFiles — without a deployment site", () => {
  it("emits root-relative links when no site is configured", async () => {
    const { full, index } = await buildLlmsFiles(sitelessProject());
    expect(index).toContain("- [Alpha](/a): First");
    expect(full).toContain("Source: /a");
    expect(index).not.toContain("https://");
  });

  it("layers deployment.base onto root-relative links", async () => {
    // Pages are still served under the base subpath without a site, so a bare
    // `/a` link would 404 (the sitemap/mcp.json convention).
    const { full, index } = await buildLlmsFiles(
      sitelessProject({ deployment: { base: "/docs" } })
    );

    expect(index).toContain("- [Alpha](/docs/a): First");
    expect(full).toContain("Source: /docs/a");
  });
});

describe("buildRawMarkdown", () => {
  it("maps every route to its raw (frontmatter-included) source", async () => {
    const raw = await buildRawMarkdown(project());
    expect(raw["/a"]?.mdx).toBe(sources.get("a.md") ?? "");
    expect(raw["/b"]?.mdx).toBe(sources.get("b.md") ?? "");
    expect(raw["/a"]?.mdx).toContain("title: Alpha");
    // Component-free pages don't store a second (identical) md variant.
    expect(raw["/a"]?.md).toBeUndefined();
  });

  it("synthesizes an llms.txt homepage mirror when / is not a content route", async () => {
    const raw = await buildRawMarkdown(project());
    const home = raw["/"];
    expect(home?.mdx).toContain("# Docs");
    expect(home?.mdx).toContain("> Desc");
    expect(home?.mdx).toContain("- [Alpha](https://example.com/a): First");
  });

  it("keeps the real source when / is a content route", async () => {
    const raw = await buildRawMarkdown(
      makeProject([makePage("a.md", "/", "Alpha")])
    );

    expect(raw["/"]?.mdx).toBe(sources.get("a.md") ?? "");
  });
});

describe("markdownTokenCount", () => {
  it("estimates ~4 characters per token, rounding up", () => {
    expect(markdownTokenCount("")).toBe(0);
    expect(markdownTokenCount("abcd")).toBe(1);
    expect(markdownTokenCount("abcde")).toBe(2);
    expect(markdownTokenCount("a".repeat(400))).toBe(100);
  });
});

describe("markdownRoutePaths", () => {
  it("appends / for the synthesized homepage mirror", () => {
    expect(markdownRoutePaths(project())).toStrictEqual([
      "/b",
      "/a",
      "/c",
      "/",
    ]);
  });

  it("does not duplicate / when the home route is real content", () => {
    const proj = makeProject([makePage("a.md", "/", "Alpha")]);
    expect(markdownRoutePaths(proj)).toStrictEqual(["/"]);
  });
});

const tableProject = (): BlumeProject =>
  makeProject([makePage("t.md", "/t", "Table")]);

describe("component downleveling in agent surfaces", () => {
  it("stores a downleveled md variant beside the verbatim source", async () => {
    const raw = await buildRawMarkdown(tableProject());
    expect(raw["/t"]?.mdx).toContain('<Callout type="warning">');
    expect(raw["/t"]?.md).toContain("> **Warning**\n>\n> Mind the gap.");
    expect(raw["/t"]?.md).not.toContain("<Callout");
  });

  it("downlevels components in llms-full.txt", async () => {
    const { full } = await buildLlmsFiles(tableProject());
    expect(full).toContain("> **Warning**\n>\n> Mind the gap.");
    expect(full).not.toContain("<Callout");
  });

  it("downlevels <Component> to its example source when examples are attached", async () => {
    const withExample = makeProject([makePage("comp.md", "/comp", "Comp")]);
    withExample.examples = {
      "forms/login": {
        lang: "tsx",
        source: "export const Login = () => null;\n",
      },
    };
    const raw = await buildRawMarkdown(withExample);
    expect(raw["/comp"]?.mdx).toContain('<Component path="forms/login" />');
    expect(raw["/comp"]?.md).toContain(
      "```tsx\nexport const Login = () => null;\n```"
    );
    expect(raw["/comp"]?.md).not.toContain("<Component");
    const { full } = await buildLlmsFiles(withExample);
    expect(full).toContain("```tsx\nexport const Login = () => null;\n```");
  });

  it("leaves <Component> verbatim when no example matches", async () => {
    const raw = await buildRawMarkdown(
      makeProject([makePage("comp.md", "/comp", "Comp")])
    );

    // No examples attached (project.examples is undefined) → JSX untouched.
    expect(raw["/comp"]?.md).toBeUndefined();
    expect(raw["/comp"]?.mdx).toContain('<Component path="forms/login" />');
  });

  it("honors agents.markdownComponents serializers from the config", async () => {
    const customized = tableProject();
    customized.config = blumeConfigSchema.parse({
      agents: {
        markdownComponents: {
          Callout: ({ children }: { children: string }) => `NOTE: ${children}`,
        },
      },
    });
    const raw = await buildRawMarkdown(customized);
    expect(raw["/t"]?.md).toContain("NOTE: Mind the gap.");
    const { full } = await buildLlmsFiles(customized);
    expect(full).toContain("NOTE: Mind the gap.");
  });

  it("evaluates {frontmatter.*} props against the page front-matter", async () => {
    // The single-source-of-truth pattern from #93: a prop bound to a
    // front-matter key must survive downleveling on both agent surfaces.
    const fmProject = makeProject([makePage("f.md", "/f", "Lifecycle")]);
    const raw = await buildRawMarkdown(fmProject);
    expect(raw["/f"]?.md).toContain("> **retracted**\n>\n> Withdrawn.");
    expect(raw["/f"]?.md).not.toContain("<Callout");
    const { full } = await buildLlmsFiles(fmProject);
    expect(full).toContain("> **retracted**\n>\n> Withdrawn.");
  });

  it("validates markdownComponents entries are functions", () => {
    expect(
      blumeConfigSchema.safeParse({
        agents: { markdownComponents: { Chart: "not a function" } },
      }).success
    ).toBe(false);
    const parsed = blumeConfigSchema.parse({});
    expect(parsed.agents.markdownComponents).toStrictEqual({});
  });
});

const visProject = (): BlumeProject =>
  makeProject([makePage("v.md", "/v", "Vis")]);

describe("agent-facing markdown honors <Visibility>", () => {
  it("filters llms-full.txt: web removed, agents unwrapped, fences kept", async () => {
    const { full } = await buildLlmsFiles(visProject());
    expect(full).not.toContain("Web-only body.");
    expect(full).toContain("Agent-only body.");
    expect(full).not.toContain('<Visibility for="agents">');
    // The fenced code sample documenting the tag survives verbatim.
    expect(full).toContain('<Visibility for="web">Sample markup.</Visibility>');
  });

  it("filters the raw .md mirrors while keeping frontmatter", async () => {
    const raw = await buildRawMarkdown(visProject());
    const source = raw["/v"]?.mdx ?? "";
    expect(source).toContain("title: Vis");
    expect(source).not.toContain("Web-only body.");
    expect(source).toContain("Agent-only body.");
    expect(source).not.toContain('<Visibility for="agents">');
    expect(source).toContain(
      '<Visibility for="web">Sample markup.</Visibility>'
    );
  });
});

describe("applyAgentVisibility", () => {
  it("removes web blocks, unwraps agents blocks, and collapses the gaps", () => {
    const input = [
      "Intro.",
      "",
      '<Visibility for="web">',
      "Web-only note.",
      "</Visibility>",
      "",
      '<Visibility for="agents">',
      "Agent-only note.",
      "</Visibility>",
      "",
      "Outro.",
    ].join("\n");

    expect(applyAgentVisibility(input)).toBe(
      "Intro.\n\nAgent-only note.\n\nOutro."
    );
  });

  it("accepts single quotes and whitespace around the attribute", () => {
    const input =
      "A <Visibility  for = 'web' >gone</Visibility > B " +
      "<Visibility for='agents'>kept</Visibility> C";

    const out = applyAgentVisibility(input);
    expect(out).not.toContain("gone");
    expect(out).toContain("kept");
    expect(out).not.toContain("<Visibility");
  });

  it("returns markdown without Visibility blocks byte-identical", () => {
    // Includes a run of blank lines: the tidy pass must not fire when nothing
    // matched, so raw sources stay raw.
    const input = "# Title\n\n\n\nBody with `<code>`.\n";
    expect(applyAgentVisibility(input)).toBe(input);
  });

  it("leaves other audiences (the component default) untouched", () => {
    const input = '<Visibility for="humans">On the web.</Visibility>\n';
    expect(applyAgentVisibility(input)).toBe(input);
  });

  it("leaves fenced samples untouched, including tilde fences", () => {
    const input = [
      "~~~astro",
      '<Visibility for="web">shown in the sample</Visibility>',
      "~~~",
      "",
      '<Visibility for="web">really gone</Visibility>',
      "",
    ].join("\n");

    const out = applyAgentVisibility(input);
    expect(out).toContain("shown in the sample");
    expect(out).not.toContain("really gone");
  });

  it("degrades safely on nested blocks (unsupported)", () => {
    // Non-greedy matching closes the outer block at the FIRST end tag, so a
    // nested block truncates the removal early and the remainder passes
    // through verbatim. Nesting is not supported — this only pins down that
    // the degradation is inert rather than destructive.
    const input =
      '<Visibility for="web">A ' +
      '<Visibility for="agents">B</Visibility> C</Visibility>';

    expect(applyAgentVisibility(input)).toBe(" C</Visibility>");
  });

  it("resolves the web audience symmetrically: agents dropped, web unwrapped", () => {
    const input = [
      "Intro.",
      "",
      '<Visibility for="web">',
      "Web-only note.",
      "</Visibility>",
      "",
      "<Visibility for='agents'>",
      "Agent-only note.",
      "</Visibility>",
      "",
      "Outro.",
    ].join("\n");

    expect(applyAudienceVisibility(input, "web")).toBe(
      "Intro.\n\nWeb-only note.\n\nOutro."
    );
  });

  it("web audience also round-trips untouched markdown byte-identical", () => {
    const input = "# Title\n\n\n\nBody.\n";
    expect(applyAudienceVisibility(input, "web")).toBe(input);
  });

  it("restores an unrecognized fence token verbatim", () => {
    // A NUL-delimited token cannot appear in authored markdown; if one does,
    // it must round-trip untouched rather than crash the unmask pass.
    const weird = "before \u0000blume-fence-9\u0000 after";
    expect(applyAgentVisibility(weird)).toBe(weird);
  });
});

/** A route manifest entry backed by one of the temp fixture files. */
const askRoute = (over: Partial<RouteManifestEntry>): RouteManifestEntry =>
  // SAFETY: buildAskData reads only the fields set here; the omitted manifest
  // entry fields (alternates, collection, …) are never touched.
  ({
    contentType: "doc",
    draft: false,
    hidden: false,
    id: "a.md",
    indexable: true,
    locale: "",
    path: "/a",
    sourcePath: join(root, "a.md"),
    title: "Alpha",
    ...over,
  }) as RouteManifestEntry;

const askDataProject = (): BlumeProject => {
  const fixture: Partial<BlumeProject> = {
    config: blumeConfigSchema.parse({
      deployment: { site: "https://example.com/" },
      title: "Docs",
    }),
    // SAFETY: buildAskData reads only `root` from the context.
    context: { root } as ProjectContext,
    // SAFETY: buildAskData reads only `graph.pages`.
    graph: {
      pages: [
        makePage("a.md", "/a", "Alpha", { description: "First" }),
        makePage("b.md", "/b", "Beta"),
      ],
    } as ContentGraph,
    // SAFETY: buildAskData reads only the manifest routes.
    manifest: {
      routes: [
        askRoute({ id: "a.md", path: "/a", title: "Alpha" }),
        askRoute({ id: "b.md", path: "/b", title: "Beta" }),
      ],
    } as BlumeManifest,
    // No API reference: the reference serializers decline.
    sources: [],
  };

  // SAFETY: buildAskData touches only config, context, graph, manifest, and
  // sources.
  return fixture as BlumeProject;
};

describe("buildAskData", () => {
  it("indexes page bodies with locale and the deployment site", async () => {
    const data = await buildAskData(askDataProject());
    expect(data.site).toBe("https://example.com/");
    const alpha = data.documents.find((doc) => doc.route === "/a");
    expect(alpha?.title).toBe("Alpha");
    expect(alpha?.content).toContain("Body A.");
    expect(alpha).toHaveProperty("locale", "");
    // Without i18n there is no default locale to derive a tokenizer from.
    expect(data.defaultLocale).toBeUndefined();
  });

  it("carries i18n.defaultLocale so retrieval can pick a tokenizer", async () => {
    const proj = askDataProject();
    proj.config = blumeConfigSchema.parse({
      i18n: {
        defaultLocale: "ja",
        locales: [{ code: "ja", label: "日本語" }],
      },
      title: "Docs",
    });
    const data = await buildAskData(proj);
    expect(data.defaultLocale).toBe("ja");
  });

  it("resolves <Visibility> for the agents audience", async () => {
    const proj: Partial<BlumeProject> = {
      config: blumeConfigSchema.parse({ title: "Docs" }),
      // SAFETY: buildAskData reads only `root` from the context.
      context: { root } as ProjectContext,
      // SAFETY: buildAskData reads only `graph.pages`.
      graph: { pages: [makePage("v.md", "/v", "Vis")] } as ContentGraph,
      // SAFETY: buildAskData reads only the manifest routes.
      manifest: {
        routes: [
          askRoute({
            id: "v.md",
            path: "/v",
            sourcePath: join(root, "v.md"),
            title: "Vis",
          }),
        ],
      } as BlumeManifest,
      // No API reference: the reference serializers decline.
      sources: [],
    };

    // SAFETY: buildAskData touches only config, context, graph, manifest, and
    // sources.
    const data = await buildAskData(proj as BlumeProject);
    const doc = data.documents.find((entry) => entry.route === "/v");
    expect(doc?.content).toContain("Agent-only body.");
    expect(doc?.content).not.toContain("Web-only body.");
    // Grounding keeps Markdown, so the fenced sample survives verbatim.
    expect(doc?.content).toContain(
      '<Visibility for="web">Sample markup.</Visibility>'
    );
  });

  it("downlevels components, like every other agent-facing surface", async () => {
    const proj: Partial<BlumeProject> = {
      config: blumeConfigSchema.parse({ title: "Docs" }),
      // SAFETY: buildAskData reads only `root` from the context.
      context: { root } as ProjectContext,
      // SAFETY: buildAskData reads only `graph.pages`.
      graph: { pages: [makePage("t.md", "/t", "Table")] } as ContentGraph,
      // SAFETY: buildAskData reads only the manifest routes.
      manifest: {
        routes: [
          askRoute({
            id: "t.md",
            path: "/t",
            sourcePath: join(root, "t.md"),
            title: "Table",
          }),
        ],
      } as BlumeManifest,
      // No API reference: the reference serializers decline.
      sources: [],
    };

    // SAFETY: buildAskData touches only config, context, graph, manifest, and
    // sources.
    const data = await buildAskData(proj as BlumeProject);
    const doc = data.documents.find((entry) => entry.route === "/t");
    expect(doc?.content).toContain("> **Warning**");
    expect(doc?.content).toContain("Mind the gap.");
    expect(doc?.content).not.toContain("<Callout");
  });

  it("puts the page's front matter in scope for prop expressions", async () => {
    const proj: Partial<BlumeProject> = {
      config: blumeConfigSchema.parse({ title: "Docs" }),
      // SAFETY: buildAskData reads only `root` from the context.
      context: { root } as ProjectContext,
      // SAFETY: buildAskData reads only `graph.pages`.
      graph: { pages: [makePage("f.md", "/f", "Lifecycle")] } as ContentGraph,
      // SAFETY: buildAskData reads only the manifest routes.
      manifest: {
        routes: [
          askRoute({
            id: "f.md",
            path: "/f",
            sourcePath: join(root, "f.md"),
            title: "Lifecycle",
          }),
        ],
      } as BlumeManifest,
      // No API reference: the reference serializers decline.
      sources: [],
    };

    // SAFETY: buildAskData touches only config, context, graph, manifest, and
    // sources.
    const data = await buildAskData(proj as BlumeProject);
    const doc = data.documents.find((entry) => entry.route === "/f");
    // `title={frontmatter.status}` resolves because the body is downleveled
    // where the front matter it was stripped from is still in scope.
    expect(doc?.content).toContain("> **retracted**");
  });
});

const askData: AskData = {
  documents: [
    {
      content:
        "Install Blume with your package manager, then run the dev server to preview the docs.",
      description: "How to install Blume",
      locale: "",
      route: "/guides/install",
      title: "Installation",
    },
    {
      content:
        "Configure themes, navigation, and search in blume.config.ts to customize the site.",
      description: "Configuration reference",
      locale: "",
      route: "/guides/config",
      title: "Configuration",
    },
  ],
  site: "https://example.com",
};

/** Four long, equally-matching pages, for the retrieval-size assertions. */
const longAskData: AskData = {
  documents: Array.from({ length: 4 }, (_, index) => ({
    content: `Install guide ${index}. ${"Install the dev server and preview the docs. ".repeat(150)}`,
    description: "How to install Blume",
    locale: "",
    route: `/guides/install-${index}`,
    title: `Installation ${index}`,
  })),
  site: null,
};

/**
 * More matching pages than the default `maxResults` admits, each short enough
 * that the context budget can never be what cuts the list.
 */
const manyAskData: AskData = {
  documents: Array.from({ length: 7 }, (_, index) => ({
    content: `Install guide ${index}. Install the dev server and preview the docs.`,
    description: "How to install Blume",
    locale: "",
    route: `/guides/install-${index}`,
    title: `Installation ${index}`,
  })),
  site: null,
};

/** The text between the `<docs>` markers — what the question actually carries. */
const docsBlock = (system: string | undefined): string => {
  const start = system?.indexOf("<docs>") ?? -1;
  const end = system?.indexOf("</docs>") ?? -1;

  return start === -1 || end === -1 ? "" : (system ?? "").slice(start + 6, end);
};

const doc = (route: string, title: string, content: string) => ({
  content,
  description: title,
  locale: "",
  route,
  title,
});

const conversationCorpus = [
  doc(
    "/deploy/vercel",
    "Deploy to Vercel",
    "Deploy your docs to Vercel: install the Vercel adapter, run the build, push to Vercel."
  ),
  doc(
    "/deploy/cloudflare",
    "Deploy to Cloudflare",
    "Deploy your docs to Cloudflare Pages. Cloudflare Workers support is built in."
  ),
  doc(
    "/i18n",
    "Internationalization",
    "Blume supports i18n with locales and translations."
  ),
  doc(
    "/matters/close",
    "Close a matter",
    "Close and archive a matter from its settings page."
  ),
  doc(
    "/changelog/1.0.3",
    "1.0.3",
    "Changed in 1.0.3: the sidebar keeps its scroll position."
  ),
];

const cited = (system: string | undefined): string[] =>
  [...(system ?? "").matchAll(/^## \[.*\]\((?<route>\/[^)]*)\)/gmu)].map(
    (match) => match.groups?.route ?? ""
  );

describe("createAskContext", () => {
  it("retrieves on the question verbatim so version numbers survive", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 1 } }
    );

    const system = await ground([
      { content: "What changed in 1.0.3?", role: "user" },
    ]);

    expect(cited(system)).toStrictEqual(["/changelog/1.0.3"]);
  });

  it("lets a short question that names its subject stand on its own", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 1 } }
    );

    // "it" is the product here, not the previous answer: the reader's own
    // subject must lead even though the question reads like a follow-up.
    const switched = await ground([
      { content: "How do I deploy to Vercel?", role: "user" },
      { content: "Install the Vercel adapter.", role: "assistant" },
      { content: "Does it support i18n?", role: "user" },
    ]);

    expect(cited(switched)).toStrictEqual(["/i18n"]);

    const standalone = await ground([
      { content: "How do I close a matter?", role: "user" },
      { content: "See the matter guide.", role: "assistant" },
      { content: "Cloudflare?", role: "user" },
    ]);

    expect(cited(standalone)).toStrictEqual(["/deploy/cloudflare"]);
  });

  it("retrieves a bare follow-up from the earlier user turn", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 1 } }
    );

    const systems = await Promise.all(
      ["Why?", "And then?", "What about that?"].map((followUp) =>
        ground([
          { content: "How do I close a matter?", role: "user" },
          { content: "From its settings page.", role: "assistant" },
          { content: followUp, role: "user" },
        ])
      )
    );

    for (const system of systems) {
      expect(cited(system)).toStrictEqual(["/matters/close"]);
    }
  });

  it("keeps the earlier subject in view behind a short follow-up's own hits", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 2 } }
    );

    const system = await ground([
      { content: "How do I close a matter?", role: "user" },
      { content: "From its settings page.", role: "assistant" },
      { content: "And does that work on Cloudflare?", role: "user" },
    ]);

    // The follow-up's own match leads; the earlier turn's best hit follows.
    expect(cited(system)).toStrictEqual([
      "/deploy/cloudflare",
      "/matters/close",
    ]);
  });

  it("never seeds retrieval from assistant turns", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 1 } }
    );

    const system = await ground([
      { content: "Tell me about i18n.", role: "user" },
      { content: "Deploy to Vercel first.", role: "assistant" },
      { content: "Why?", role: "user" },
    ]);

    expect(cited(system)).toStrictEqual(["/i18n"]);
  });

  it("skips earlier turns that carry no content terms", async () => {
    const ground = createAskContext(
      { documents: conversationCorpus, site: null },
      { retrieval: { maxResults: 1 } }
    );

    const system = await ground([
      { content: "How do I close a matter?", role: "user" },
      { content: "Why?", role: "user" },
      { content: "And then?", role: "user" },
    ]);

    expect(cited(system)).toStrictEqual(["/matters/close"]);

    // With no earlier turn the bare question retrieves on itself, and no page
    // here mentions "why", so there is nothing to ground on.
    expect(await ground([{ content: "Why?", role: "user" }])).toBeUndefined();
  });

  it("grounds the prompt in the retrieved page and asks the model to cite", async () => {
    const ground = createAskContext(askData);

    const system = await ground([
      { content: "how do I install the dev server", role: "user" },
    ]);

    expect(system).toContain("<docs>");
    expect(system).toContain("## [Installation](/guides/install)");
    expect(system).toContain("run the dev server");
    expect(system).toContain("opens with a heading that links to its page");
    expect(system).toContain("[Page Title](/route)");
    expect(system).toContain(
      "with the link in the heading that opens their excerpt"
    );
  });

  it("appends custom instructions after the base grounding contract", async () => {
    const ground = createAskContext(askData, {
      instructions: "Always answer in French, as Blume's mascot Bloomy.",
    });

    const system = await ground([
      { content: "how do I install the dev server", role: "user" },
    ]);

    expect(system).toContain("Always answer in French, as Blume's mascot");
    // The custom text sits between the base instruction and the excerpts, so
    // the citation contract survives.
    expect(system).toContain("[Page Title](/route)");
    const base = (system ?? "").indexOf("[Page Title](/route)");
    const custom = (system ?? "").indexOf("Always answer in French");
    const docs = (system ?? "").indexOf("<docs>");
    expect(base).toBeGreaterThanOrEqual(0);
    expect(custom).toBeGreaterThan(base);
    expect(docs).toBeGreaterThan(custom);
  });

  it("keeps every retrieval size at its default when none are configured", async () => {
    const ground = createAskContext(longAskData);

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    // Four matching pages, each cut to the 2000-character excerpt default and
    // all of them inside the 10,000-character budget.
    expect(injected.split("## ").length - 1).toBe(4);
    expect(injected.length).toBeGreaterThan(7000);
  });

  it("admits six pages by default", async () => {
    // Seven short matching pages: exactly the default `maxResults` are
    // injected, and the budget (far from exhausted) can't be what cut it.
    const ground = createAskContext(manyAskData);

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    expect(injected.split("## ").length - 1).toBe(6);
  });

  it("caps the retrieved documents at `maxResults`", async () => {
    const ground = createAskContext(longAskData, {
      retrieval: { maxResults: 1 },
    });

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    expect(injected.split("## ").length - 1).toBe(1);
  });

  it("caps each excerpt at `excerptChars`", async () => {
    const ground = createAskContext(longAskData, {
      retrieval: { excerptChars: 300, maxResults: 1 },
    });

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    // 300 characters of body, plus the `## [Title](/route)` heading and the
    // ellipses marking the trimmed edges.
    expect(injected.length).toBeLessThan(400);
    expect(injected).toContain("install");
  });

  it("injects the page the reader is viewing on top of the `maxResults` hits", async () => {
    const ground = createAskContext(
      {
        documents: [
          ...longAskData.documents,
          {
            content: "Deploying to production.",
            description: "How to deploy",
            locale: "",
            route: "/guides/deploy",
            title: "Deploy",
          },
        ],
        site: null,
      },
      { retrieval: { maxResults: 1 } }
    );

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }], {
        path: "/guides/deploy",
      })
    );

    // The current page grounds first and doesn't count against `maxResults`,
    // so up to `maxResults + 1` pages are injected (and citable).
    expect(injected).toContain("the page the user is currently viewing");
    expect(injected.split("## ").length - 1).toBe(2);
  });

  it("skips a page a small remaining budget would cut to a junk fragment", async () => {
    const ground = createAskContext(longAskData, {
      retrieval: { contextBudget: 2100 },
    });

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    // The first excerpt leaves ~100 characters of budget — below the minimum
    // useful excerpt, so no further long page gets a heading over a fragment.
    expect(injected.split("## ").length - 1).toBe(1);
  });

  it("still injects a short page whole under a small remaining budget", async () => {
    const ground = createAskContext(
      {
        documents: [
          ...longAskData.documents,
          {
            content: "Install quickly with one command.",
            description: "Quick install",
            locale: "",
            route: "/guides/quick",
            title: "Quick install",
          },
        ],
        site: null,
      },
      { retrieval: { contextBudget: 2100, maxResults: 5 } }
    );

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }], {
        path: "/guides/install-0",
      })
    );

    // The current long page spends the budget down to ~100 characters: the
    // other long pages are skipped, but the page that fits whole still lands.
    expect(injected).toContain("Install quickly with one command.");
    expect(injected.split("## ").length - 1).toBe(2);
  });

  it("caps the total injected text at `contextBudget`", async () => {
    const ground = createAskContext(longAskData, {
      retrieval: { contextBudget: 1000 },
    });

    const injected = docsBlock(
      await ground([{ content: "install guide", role: "user" }])
    );

    // The first excerpt spends the whole budget, so no further page fits.
    expect(injected.split("## ").length - 1).toBe(1);
    expect(injected.length).toBeLessThan(1100);
  });

  it("returns undefined when there is no user message to ground on", async () => {
    const ground = createAskContext(askData);
    expect(await ground([])).toBeUndefined();
    expect(
      await ground([{ content: "hello", role: "assistant" }])
    ).toBeUndefined();
  });

  it("injects the current page as priority context", async () => {
    const ground = createAskContext(askData);

    const system = await ground([{ content: "themes", role: "user" }], {
      path: "/guides/install/",
    });

    expect(system).toContain("the page the user is currently viewing");
    expect(system).toContain("## [Installation](/guides/install)");
  });

  it("filters retrieval to the current page's locale", async () => {
    const ground = createAskContext({
      documents: [
        {
          content: "installation guide in english",
          description: "",
          locale: "en",
          route: "/en/install",
          title: "Install EN",
        },
        {
          content: "installation guide in french",
          description: "",
          locale: "fr",
          route: "/fr/install",
          title: "Install FR",
        },
      ],
      site: null,
    });

    const system = await ground([{ content: "installation", role: "user" }], {
      path: "/fr/install",
    });

    expect(system).toContain("Install FR");
    expect(system).not.toContain("Install EN");
  });

  it("keeps a question from outside the docs to one locale", async () => {
    const documents = ["en", "fr", "de"].map((locale) => ({
      content: `single sign-on setup (${locale})`,
      description: "",
      locale,
      route: `/${locale}/sso`,
      title: `SSO ${locale.toUpperCase()}`,
    }));

    const ground = createAskContext({
      defaultLocale: "en",
      documents,
      site: null,
    });

    // The homepage isn't a docs page: every translation used to compete.
    const home = await ground([{ content: "single sign-on", role: "user" }], {
      path: "/",
    });

    expect(home).toContain("SSO EN");
    expect(home).not.toContain("SSO FR");
    expect(home).not.toContain("SSO DE");

    // A localized landing page keeps to its own locale.
    const french = await ground([{ content: "single sign-on", role: "user" }], {
      path: "/fr",
    });

    expect(french).toContain("SSO FR");
    expect(french).not.toContain("SSO EN");
  });

  it("grounds a CJK question when the snapshot carries a default locale", async () => {
    const documents = [
      {
        content: "退会するとポイントは失効します。",
        description: "",
        locale: "ja",
        route: "/ja/points",
        title: "ポイントの扱い",
      },
    ];

    // Without a locale, the default tokenizer finds nothing to ground on: a
    // site that never declared its language tags every page `en`.
    const unsegmented = createAskContext({
      documents: documents.map((page) => ({ ...page, locale: "en" })),
      site: null,
    });

    expect(
      await unsegmented([{ content: "ポイント", role: "user" }])
    ).toBeUndefined();

    const ground = createAskContext({
      defaultLocale: "ja",
      documents,
      site: null,
    });

    const system = await ground([{ content: "ポイント", role: "user" }]);
    expect(system).toContain("## [ポイントの扱い](/ja/points)");

    // A Japanese translation of an English-default site grounds it too,
    // asked from a Japanese page (a question from nowhere keeps to English).
    const translated = createAskContext({
      defaultLocale: "en",
      documents,
      site: null,
    });

    const answer = await translated([{ content: "ポイント", role: "user" }], {
      path: "/ja",
    });

    expect(answer).toContain("## [ポイントの扱い](/ja/points)");
  });

  it("truncates long excerpts and returns undefined for an empty corpus", async () => {
    const long = "word ".repeat(1000);

    const grounded = createAskContext({
      documents: [
        {
          content: long,
          description: "",
          locale: "",
          route: "/big",
          title: "Big",
        },
      ],
      site: null,
    });

    const system = await grounded([{ content: "word", role: "user" }]);
    expect(system).toContain("…");
    expect((system ?? "").length).toBeLessThan(long.length);

    const empty = createAskContext({ documents: [], site: null });
    expect(
      await empty([{ content: "anything", role: "user" }])
    ).toBeUndefined();
  });

  it("centers the excerpt on the query-relevant section of a long page", async () => {
    // A long page whose answer sits well past the excerpt cap: the head is
    // ~3.6k chars, so a naive head slice would never reach `targetword`.
    const head = `STARTMARKER ${"alpha ".repeat(600)}`;
    const deep = "The targetword feature is documented far below the fold. ";

    const grounded = createAskContext({
      documents: [
        {
          content: `${head}${deep}${"tail ".repeat(200)}`,
          description: "",
          locale: "",
          route: "/long",
          title: "Long",
        },
      ],
      site: null,
    });

    const system = await grounded([
      { content: "how does targetword work", role: "user" },
    ]);

    // The relevant section is injected even though it's below the fold…
    expect(system).toContain("targetword feature");
    // …and the skipped head (its opening marker) never reaches the prompt.
    expect(system).not.toContain("STARTMARKER");
    expect(system).toContain("…");
  });

  it("falls back to the page head when the query misses a long page", async () => {
    const head = `HEADMARKER ${"alpha ".repeat(600)}`;

    const grounded = createAskContext({
      documents: [
        { content: head, description: "", locale: "", route: "/p", title: "P" },
      ],
      site: null,
    });

    // The query terms don't appear in the body, but the current page is always
    // injected — with no match to center on, it excerpts from the head.
    const system = await grounded(
      [{ content: "unrelated xyz", role: "user" }],
      {
        path: "/p",
      }
    );

    expect(system).toContain("HEADMARKER");
  });
});

describe("relevantExcerpt", () => {
  it("returns short content unchanged", () => {
    expect(relevantExcerpt("Short page", "page", 100)).toBe("Short page");
  });

  it("keeps the window on the match when case mapping changes lengths", () => {
    // Turkish İ lowercases to two characters ("i" + U+0307). Index math on a
    // lowercased copy of the content would drift past the real position and
    // slice a window that misses the matched region entirely.
    const content = `${"İ".repeat(300)} The Config option lives here. ${"padding ".repeat(100)}`;
    const excerpt = relevantExcerpt(content, "config", 200);
    // Also exercises case-insensitive matching: the term is lowercase, the
    // content capitalized.
    expect(excerpt).toContain("Config option lives here");
  });

  it("keeps the match in view when the window is narrower than the lead-in", () => {
    // A remaining context budget under EXCERPT_LEAD (160) shrinks the window
    // below the lead-in; the uncapped `best - 160` start used to end the slice
    // before the match, injecting an irrelevant lead-in snippet.
    const content = `${"alpha ".repeat(120)}targetword closes the section. ${"tail ".repeat(60)}`;
    const excerpt = relevantExcerpt(content, "targetword", 100);
    expect(excerpt).toContain("targetword");
    // At most the window plus the two ellipsis characters.
    expect(excerpt.length).toBeLessThanOrEqual(102);
  });

  it("keeps the full lead-in when the window affords it", () => {
    const content = `${"alpha ".repeat(120)}targetword closes the section. ${"tail ".repeat(60)}`;
    const excerpt = relevantExcerpt(content, "targetword", 600);
    // The 160-char lead-in of heading/sentence context survives intact.
    expect(excerpt).toContain(`${"alpha ".repeat(26)}targetword`);
  });

  it("centers the window for a query in a script without word spaces", () => {
    // The old [a-z0-9]+ term extraction produced zero terms for any CJK query,
    // so retrieval found the right page but always injected its head — the
    // exact failure this function exists to fix. Katakana runs bounded by
    // spaces segment by rule, not by dictionary, so this is stable across the
    // ICU builds different platforms ship (macOS vs Linux CI).
    const content = `${"導入 ".repeat(200)}ファイルの設定はここです。 ${"補足 ".repeat(100)}`;
    const excerpt = relevantExcerpt(content, "ファイル の 設定", 120);
    expect(excerpt).toContain("ファイル");
    expect(excerpt.startsWith("…")).toBe(true);
  });

  it("normalizes decomposed content so composed query terms still match", () => {
    // NFD content (macOS filenames, some CMS pipelines) must match an NFC
    // query; both sides are normalized before positions are computed.
    const decomposed = `${"x ".repeat(300)}café latte guide ${"y ".repeat(200)}`;
    const excerpt = relevantExcerpt(decomposed, "café", 80);
    expect(excerpt).toContain("café latte");
  });

  it("centers on a match the index found by folding accents", () => {
    const content = `${"x ".repeat(300)}Die Straße ist lang ${"y ".repeat(200)}`;
    expect(relevantExcerpt(content, "strasse", 60)).toContain("Die Straße");
  });

  it("falls back to regex term extraction without Intl.Segmenter", () => {
    const original = Intl.Segmenter;
    // SAFETY: deliberately unsetting the readonly global to exercise the
    // regex fallback; it is restored in the finally block below.
    (Intl as { Segmenter: typeof Intl.Segmenter | undefined }).Segmenter =
      undefined;

    try {
      const content = `${"alpha ".repeat(120)}targetword closes the section. ${"tail ".repeat(60)}`;
      const excerpt = relevantExcerpt(content, "targetword", 100);
      expect(excerpt).toContain("targetword");
    } finally {
      // SAFETY: restoring the readonly global unset above.
      (Intl as { Segmenter: typeof Intl.Segmenter | undefined }).Segmenter =
        original;
    }
  });
});

describe("parsePage", () => {
  it("tokenizes each section once and treats the lead-in as a section", () => {
    const page = parsePage("Intro text.\n## One\nAlpha beta.\n## Two\nGamma.");
    expect(page.sections.map((section) => section.words)).toStrictEqual([
      ["intro", "text"],
      ["one", "alpha", "beta"],
      ["two", "gamma"],
    ]);
    expect(page.sections.map((section) => section.headingWords)).toStrictEqual([
      [],
      ["one"],
      ["two"],
    ]);
    expect(
      parsePage("# Title\nLead.\n## Two").sections[0]?.headingWords
    ).toStrictEqual(["title"]);
    expect(parsePage("Plain page with no headings.").sections).toStrictEqual(
      []
    );
  });
});

describe("excerptHeading", () => {
  it("is the link to cite the page with", () => {
    expect(
      excerptHeading({ route: "/guides/install", title: "Installation" })
    ).toBe("## [Installation](/guides/install)");
    expect(excerptHeading({ route: "/ja/ポイント", title: "ポイント" })).toBe(
      "## [ポイント](/ja/ポイント)"
    );
  });

  it("escapes what would break the link", () => {
    expect(
      excerptHeading({ route: "/api", title: String.raw`API [beta] \ v2` })
    ).toBe(String.raw`## [API \[beta\] \\ v2](/api)`);
    expect(
      excerptHeading({ route: "/guides/setup (beta) now", title: "Setup" })
    ).toBe("## [Setup](/guides/setup%20%28beta%29%20now)");
    expect(excerptHeading({ route: "/pricing/100%", title: "Pricing" })).toBe(
      "## [Pricing](/pricing/100%25)"
    );
    // A folded YAML title (`title: >`) ends with a line break.
    expect(
      excerptHeading({ route: "/guides", title: "A long\n  guide title\n" })
    ).toBe("## [A long guide title](/guides)");
  });
});

describe("sectionExcerpt", () => {
  it("returns short content unchanged", () => {
    expect(sectionExcerpt("Short page", "page", 100)).toBe("Short page");
  });

  it("keeps complete relevant sections in document order", () => {
    const content = [
      "A long introduction. ".repeat(30),
      "## Opening",
      "Open a project. ".repeat(20),
      "## Closing",
      "Close and archive the matter safely.",
      "## Cleanup",
      "Remove temporary files. ".repeat(20),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "close matter", 180);
    expect(excerpt).toContain("## Closing");
    expect(excerpt).toContain("Close and archive the matter safely.");
    expect(excerpt).not.toContain("## Opening");
    expect(excerpt).not.toContain("## Cleanup");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("picks the section a folded query names", () => {
    // `prufung` retrieves the page through the index's accent folding, so the
    // excerpt must find Prüfung too rather than fall back to the intro.
    const content = [
      "## Einleitung",
      "Lorem ipsum dolor sit amet. ".repeat(20),
      "## Prüfung",
      "Die Prüfung findet jährlich statt.",
    ].join("\n");

    expect(sectionExcerpt(content, "prufung", 120)).toBe(
      "…\n\n## Prüfung\nDie Prüfung findet jährlich statt."
    );
  });

  it("orders multiple selected sections by their source position", () => {
    const content = [
      "## First",
      "Beta details.",
      "## Omitted",
      "Unrelated padding. ".repeat(30),
      "## Last",
      "Alpha alpha details.",
    ].join("\n");

    const excerpt = sectionExcerpt(content, "alpha beta", 100);
    expect(excerpt.indexOf("## First")).toBeLessThan(
      excerpt.indexOf("## Last")
    );
    expect(excerpt).toContain("\n\n…\n\n");
  });

  it("keeps the matching section when only its omission marker exceeds the budget", () => {
    const best = `## Match\ntargetword${"x".repeat(61)}`;
    const content = `${best}\n## Other\n${"padding ".repeat(40)}`;
    expect(sectionExcerpt(content, "targetword", 80)).toBe(best);
  });

  it("accounts for every omission marker in the excerpt budget", () => {
    const content = Array.from({ length: 40 }, (_, index) =>
      index % 2 === 0
        ? `## Relevant ${index}\nterm`
        : `## Omitted ${index}\n${"padding ".repeat(20)}`
    ).join("\n");

    expect(sectionExcerpt(content, "term", 200).length).toBeLessThanOrEqual(
      200
    );
  });

  for (const fence of ["```", "~~~~"]) {
    it(`does not treat headings inside ${fence} code fences as sections`, () => {
      const content = [
        "## Real section",
        "Some setup.",
        `${fence}bash`,
        "## fake command comment",
        "targetword is below the comment",
        fence,
        "## Next",
        "unrelated ".repeat(50),
      ].join("\n");

      const excerpt = sectionExcerpt(content, "targetword", 120);
      expect(excerpt).toContain("## Real section");
      expect(excerpt).toContain(`${fence}bash\n## fake command comment`);
      expect(excerpt).toContain(`targetword is below the comment\n${fence}`);
    });
  }

  it("does not open a fence for an inline backtick span", () => {
    const content = [
      "```inline```",
      "## Target",
      "targetword details.",
      "## Appendix",
      "padding ".repeat(40),
    ].join("\n");

    expect(sectionExcerpt(content, "targetword", 80)).toContain("## Target");
  });

  it("requires a matching bare delimiter to close a fence", () => {
    const content = [
      "## Real section",
      "````bash",
      "~~~",
      "```",
      "````still code",
      "## fake command comment",
      "targetword",
      "````",
      "## Next",
      "unrelated ".repeat(50),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "targetword", 140);
    expect(excerpt).toContain("## Real section");
    expect(excerpt).toContain("````still code\n## fake command comment");
    expect(excerpt).toContain("targetword\n````");
  });

  it("honors a fence indented inside a list item", () => {
    const content = [
      "## Steps",
      "1. Run the command:",
      "",
      "    ```bash",
      "    ## targetword is a shell comment, not a heading",
      "    ```",
      "",
      "## Appendix",
      "padding ".repeat(40),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "targetword", 160);
    expect(excerpt).toStartWith("## Steps\n");
    expect(excerpt).toContain("shell comment");
  });

  it("splits and keeps headings the same way under CRLF line endings", () => {
    const body = `${"padding ".repeat(60)}close the matter here`;

    const crlf = sectionExcerpt(
      `## Closing\r\n${body}\r\n## Other\r\nNothing.`,
      "close matter",
      300
    );

    const lf = sectionExcerpt(
      `## Closing\n${body}\n## Other\nNothing.`,
      "close matter",
      300
    );

    expect(crlf).toBe(lf);
    expect(crlf).toStartWith("## Closing\n");
  });

  it("prefers the section that covers the query over the longest one", () => {
    const rows = Array.from(
      { length: 12 },
      (_, index) => `Option ${index} controls how the matter is scheduled.`
    ).join("\n");

    const content = [
      "Intro.",
      "## Closing a matter",
      "Close the matter from its settings page; closing archives the matter.",
      "## Reference",
      `${rows}\n${"padding ".repeat(200)}`,
      "## Appendix",
      "padding ".repeat(40),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "close matter", 600);
    expect(excerpt).toContain("## Closing a matter");
    expect(excerpt).not.toContain("## Reference");
  });

  it("prefers the section whose heading names the term when coverage ties", () => {
    const content = [
      // Denser in the terms than the section below, but not titled with them.
      "## Grounding",
      `Retrieval needs no configuration. ${"Filler text. ".repeat(20)}`,
      "## Retrieval size",
      `The retrieval config sizes the context. ${"More detail. ".repeat(40)}`,
      "## Appendix",
      "padding ".repeat(40),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "retrieval config", 700);
    expect(excerpt).toContain("## Retrieval size");
    expect(excerpt).not.toContain("## Grounding");
  });

  it("keeps a long heading while it leaves half the budget for the body", () => {
    const heading = "## Choosing where the generated site is hosted";
    const content = `${heading}\n${"padding ".repeat(60)}targetword`;
    expect(sectionExcerpt(content, "targetword", 240)).toStartWith(
      `${heading}\n`
    );
  });

  it("scores word segments inside unspaced scripts", () => {
    const content = [
      "## Terminology",
      "ファイル is mentioned but this does not explain configuration.",
      "## Configuration",
      "設定ファイルで認証情報を指定します。設定ファイルを保存します。",
      "## Appendix",
      "padding ".repeat(40),
    ].join("\n");

    const excerpt = sectionExcerpt(content, "ファイル", 100);
    expect(excerpt).toContain("## Configuration");
    expect(excerpt).toContain("設定ファイルで認証情報を指定します。");
  });

  it("falls back to a window without useful terms or matching sections", () => {
    const content = `Introduction ${"padding ".repeat(40)}\n## Details\nMore padding.`;
    expect(sectionExcerpt(content, "how is it", 80)).toStartWith(
      "Introduction"
    );
    expect(sectionExcerpt(content, "missing", 80)).toStartWith("Introduction");
  });

  it("keeps a heading when a matching section exceeds the budget", () => {
    const content = `## Closing\n${"padding ".repeat(40)}close the matter here`;
    const excerpt = sectionExcerpt(content, "close matter", 240);
    expect(excerpt).toStartWith("## Closing\n");
    expect(excerpt).toContain("close the matter");
  });

  it("uses a plain window when an oversized match has no usable heading", () => {
    const preamble = `${"padding ".repeat(40)}targetword`;
    expect(
      sectionExcerpt(
        `${preamble}\n## Other\nNothing relevant.`,
        "targetword",
        80
      )
    ).not.toContain("## Other");

    const heading = `## ${"long ".repeat(30)}targetword`;
    expect(
      sectionExcerpt(`${heading}\n## Other\nNothing.`, "targetword", 80)
    ).toContain("targetword");

    const crowded = `## ${"context ".repeat(12)}\n${"padding ".repeat(30)}targetword`;
    expect(sectionExcerpt(crowded, "targetword", 120)).toContain("targetword");
  });
});

/** The backend a schema-parsed `ai.assistant` block resolves to. */
const backendFor = (ask?: AskConfigInput) =>
  resolveAskBackend(askConfig(ask ?? { enabled: true }).provider);

const COMPATIBLE = {
  apiKeyEnv: "GW_KEY",
  baseUrl: "https://gw.example/v1",
  model: "m",
};

/** The descriptor fields a hand-written literal has to carry. */
const BARE = { requiredSecrets: [], runtimeDeps: [] };

describe("ask adapter factories", () => {
  it("return serializable descriptors the schema accepts", () => {
    // The shared descriptor contract (`core/adapter.ts`): kind, options,
    // the env vars the route reads, and the SDK the project must install.
    expect(gateway()).toStrictEqual({
      kind: "gateway",
      options: {},
      requiredSecrets: ["AI_GATEWAY_API_KEY"],
      runtimeDeps: [],
    });
    expect(openrouter({ model: "x/y", reasoning: "low" })).toStrictEqual({
      kind: "openrouter",
      options: { model: "x/y", reasoning: "low" },
      requiredSecrets: ["OPENROUTER_API_KEY"],
      runtimeDeps: ["@openrouter/ai-sdk-provider"],
    });
    expect(llmgateway({ model: "m" })).toStrictEqual({
      kind: "llmgateway",
      options: { model: "m" },
      requiredSecrets: ["LLMGATEWAY_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    expect(inkeep({ model: "inkeep-qa-expert" })).toStrictEqual({
      kind: "inkeep",
      options: { model: "inkeep-qa-expert" },
      requiredSecrets: ["INKEEP_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    // OpenAI itself through its own SDK; a custom endpoint through the
    // OpenAI-compatible one.
    expect(openai({ model: "gpt-5.5" })).toStrictEqual({
      kind: "openai",
      options: { model: "gpt-5.5" },
      requiredSecrets: ["OPENAI_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai"],
    });
    expect(openai(COMPATIBLE)).toStrictEqual({
      kind: "openai",
      options: COMPATIBLE,
      requiredSecrets: ["GW_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    // The deprecated name is the same adapter.
    expect(openaiCompatible(COMPATIBLE)).toStrictEqual(openai(COMPATIBLE));
    expect(anthropic({ model: "claude-sonnet-5" })).toStrictEqual({
      kind: "anthropic",
      options: { model: "claude-sonnet-5" },
      requiredSecrets: ["ANTHROPIC_API_KEY"],
      runtimeDeps: ["@ai-sdk/anthropic"],
    });
    expect(gemini({ model: "gemini-3.5-flash" })).toStrictEqual({
      kind: "gemini",
      options: { model: "gemini-3.5-flash" },
      requiredSecrets: ["GEMINI_API_KEY"],
      runtimeDeps: ["@ai-sdk/google"],
    });
    expect(grok({ model: "grok-4.7" })).toStrictEqual({
      kind: "grok",
      options: { model: "grok-4.7" },
      requiredSecrets: ["XAI_API_KEY"],
      runtimeDeps: ["@ai-sdk/xai"],
    });
    // A renamed key env var is what the descriptor declares.
    expect(
      openrouter({ apiKeyEnv: "OR_KEY", model: "x/y" }).requiredSecrets
    ).toStrictEqual(["OR_KEY"]);
    expect(gateway({ apiKeyEnv: "GW" }).requiredSecrets).toStrictEqual(["GW"]);

    for (const provider of [
      openai({ apiKeyEnv: "K", model: "m" }),
      anthropic({ apiKeyEnv: "K", model: "m" }),
      gemini({ apiKeyEnv: "K", model: "m" }),
      grok({ apiKeyEnv: "K", model: "m" }),
    ]) {
      expect(provider.requiredSecrets).toStrictEqual(["K"]);
    }

    // Plain data: the generated and ejected routes inline the descriptor, so
    // it must survive a JSON round trip, and the schema must take it as-is.
    for (const provider of [
      gateway(),
      openai({ model: "m" }),
      openai(COMPATIBLE),
      anthropic({ model: "m" }),
      gemini({ model: "m" }),
      grok({ model: "m" }),
      openrouter({ model: "x/y" }),
      llmgateway({ model: "m" }),
      inkeep({ model: "m" }),
    ]) {
      // A JSON round trip on purpose (not structuredClone): the route is
      // written with JSON.stringify, which would drop anything non-JSON.
      // oxlint-disable-next-line unicorn/prefer-structured-clone
      expect(JSON.parse(JSON.stringify(provider))).toStrictEqual(provider);
      expect(() => askConfig({ enabled: true, provider })).not.toThrow();
    }
  });
});

describe("resolveAskBackend", () => {
  it("defaults to the gateway and its model when ask is unset", () => {
    const backend = resolveAskBackend();
    expect(backend).toMatchObject({
      grounded: true,
      kind: "gateway",
      label: "AI Gateway",
      secretNote: expect.stringContaining("OIDC"),
    });
    expect(backend.template.model).toBe('gateway("openai/gpt-5.5")');
    expect(backend.template.fields).toStrictEqual([]);
    // Nothing written, an empty `gateway()`, and the resolver's own default
    // all land on the same backend.
    expect(backendFor()).toStrictEqual(backend);
    expect(backendFor({ enabled: true, provider: gateway() })).toStrictEqual(
      backend
    );
  });

  it("reads each adapter's defaults: key env var, base URL, provider name", () => {
    const router = backendFor({
      enabled: true,
      provider: openrouter({ model: "anthropic/x" }),
    });

    expect(router).toMatchObject({
      grounded: true,
      kind: "openrouter",
      label: "OpenRouter",
    });
    expect(router.template.model).toBe('openrouter("anthropic/x")');

    const llm = backendFor({
      enabled: true,
      provider: llmgateway({ model: "m" }),
    });

    expect(llm).toMatchObject({
      grounded: true,
      kind: "llmgateway",
      label: "LLMGateway",
    });
    expect(llm.template.setup).toContain(
      'baseURL: "https://api.llmgateway.io/v1"'
    );
    expect(llm.template.setup).toContain('name: "llmgateway"');

    const ink = backendFor({ enabled: true, provider: inkeep({ model: "m" }) });
    expect(ink).toMatchObject({
      grounded: false,
      kind: "inkeep",
      label: "Inkeep",
    });
    expect(ink.template.setup).toContain(
      'baseURL: "https://api.inkeep.com/v1"'
    );
    expect(ink.template.setup).toContain('name: "inkeep"');

    const compatible = backendFor({
      enabled: true,
      provider: openai(COMPATIBLE),
    });

    expect(compatible).toMatchObject({
      grounded: true,
      kind: "openai",
      label: "OpenAI-compatible",
      // A self-hosted model may not call tools.
      toolsByDefault: false,
    });
    expect(compatible.template.setup).toContain(
      'baseURL: "https://gw.example/v1"'
    );
    expect(compatible.template.setup).toContain('name: "openai-compatible"');
  });

  it("calls OpenAI, Anthropic, Gemini, and Grok directly through their own SDKs", () => {
    for (const [provider, label, factory, env] of [
      [openai({ model: "m" }), "OpenAI", "createOpenAI", "OPENAI_API_KEY"],
      [
        anthropic({ model: "m" }),
        "Anthropic",
        "createAnthropic",
        "ANTHROPIC_API_KEY",
      ],
      [gemini({ model: "m" }), "Gemini", "createGoogle", "GEMINI_API_KEY"],
      [grok({ model: "m" }), "Grok", "createXai", "XAI_API_KEY"],
    ] as const) {
      const backend = backendFor({ enabled: true, provider });
      expect(backend).toMatchObject({
        grounded: true,
        kind: provider.kind,
        label,
        toolsByDefault: true,
      });
      expect(backend.template.imports[1]).toBe(
        `import { ${factory} } from "${provider.runtimeDeps[0]}";`
      );
      // No base URL or provider name: the SDK's own endpoint and name.
      expect(backend.template.setup).toBe(
        `\nconst provider = ${factory}({\n  apiKey: getSecret("${env}"),\n});\n`
      );
      expect(backend.template.model).toBe('provider("m")');
      expect(backend.template.keyCheck).toContain(
        `The assistant is not configured: set ${env}.`
      );
      expect(backend.template.fields).toStrictEqual([]);
    }
  });

  it("honors apiKeyEnv, baseUrl, and name overrides", () => {
    const llm = backendFor({
      enabled: true,
      provider: llmgateway({
        apiKeyEnv: "MY_KEY",
        baseUrl: "https://proxy.example/v1",
        model: "m",
      }),
    });

    expect(llm.template.setup).toContain('apiKey: getSecret("MY_KEY")');
    expect(llm.template.setup).toContain('baseURL: "https://proxy.example/v1"');
    expect(llm.template.keyCheck).toContain('if (!getSecret("MY_KEY"))');
    expect(llm.template.keyCheck).toContain(
      "The assistant is not configured: set MY_KEY."
    );
    expect(llm.template.keyCheck).toContain("{ status: 503 }");

    const named = backendFor({
      enabled: true,
      provider: openai({ ...COMPATIBLE, name: "acme" }),
    });

    expect(named.template.setup).toContain('name: "acme"');
    // OpenAI's own SDK takes the name too.
    expect(
      backendFor({
        enabled: true,
        provider: openai({ model: "m", name: "acme" }),
      }).template.setup
    ).toBe(
      '\nconst provider = createOpenAI({\n  apiKey: getSecret("OPENAI_API_KEY"),\n  name: "acme",\n});\n'
    );

    const claude = backendFor({
      enabled: true,
      provider: anthropic({ apiKeyEnv: "CLAUDE_KEY", model: "m" }),
    });

    expect(claude.template.setup).toContain('apiKey: getSecret("CLAUDE_KEY")');
    expect(claude.template.keyCheck).toContain('if (!getSecret("CLAUDE_KEY"))');

    // The gateway keeps its OIDC alternative around a renamed key.
    const gw = backendFor({
      enabled: true,
      provider: gateway({ apiKeyEnv: "GATEWAY_KEY" }),
    });

    expect(gw.template.setup).toContain('apiKey: getSecret("GATEWAY_KEY")');
    expect(gw.template.keyCheck).toContain('getSecret("GATEWAY_KEY") ||');
    expect(gw.template.keyCheck).toContain('getSecret("VERCEL_OIDC_TOKEN")');
    expect(gw.template.keyCheck).toContain(
      "set GATEWAY_KEY (or deploy on Vercel with OIDC)"
    );
  });

  it("inlines headers into every provider factory and drops an empty map", () => {
    const headers = { "X-Caller-Id": "docs" };
    const expected = `  headers: ${JSON.stringify(headers)},`;
    expect(
      backendFor({ enabled: true, provider: gateway({ headers }) }).template
        .setup
    ).toContain(expected);
    expect(
      backendFor({
        enabled: true,
        provider: openrouter({ headers, model: "x/y" }),
      }).template.setup
    ).toContain(expected);
    expect(
      backendFor({ enabled: true, provider: inkeep({ headers, model: "m" }) })
        .template.setup
    ).toContain(expected);
    expect(
      backendFor({ enabled: true, provider: grok({ headers, model: "m" }) })
        .template.setup
    ).toBe(
      `\nconst provider = createXai({\n  apiKey: getSecret("XAI_API_KEY"),\n${expected}\n});\n`
    );

    for (const provider of [
      gateway({ headers: {} }),
      openrouter({ headers: {}, model: "x/y" }),
      inkeep({ headers: {}, model: "m" }),
      anthropic({ headers: {}, model: "m" }),
    ]) {
      expect(
        backendFor({ enabled: true, provider }).template.setup
      ).not.toContain("headers:");
    }
  });

  it("maps reasoning per adapter", () => {
    // The gateway and the OpenAI-compatible adapters: the AI SDK's top-level
    // call option (the gateway maps it to the model's control, the
    // OpenAI-compatible provider sends it as `reasoning_effort`).
    expect(
      backendFor({ enabled: true, provider: gateway({ reasoning: "none" }) })
        .template
    ).toMatchObject({
      fields: ['reasoning: "none"'],
      model: 'gateway("openai/gpt-5.5")',
    });
    expect(
      backendFor({
        enabled: true,
        provider: llmgateway({ model: "m", reasoning: "high" }),
      }).template.fields
    ).toStrictEqual(['reasoning: "high"']);
    expect(
      backendFor({
        enabled: true,
        provider: openai({ ...COMPATIBLE, reasoning: "low" }),
      }).template.fields
    ).toStrictEqual(['reasoning: "low"']);

    // The direct providers: the same call option, which each provider's SDK
    // maps to the model's own control (OpenAI's `reasoning_effort`,
    // Anthropic's thinking, Gemini's thinking level, xAI's effort).
    for (const provider of [
      openai({ model: "m", reasoning: "minimal" }),
      anthropic({ model: "m", reasoning: "minimal" }),
      gemini({ model: "m", reasoning: "minimal" }),
      grok({ model: "m", reasoning: "minimal" }),
    ]) {
      expect(
        backendFor({ enabled: true, provider }).template.fields
      ).toStrictEqual(['reasoning: "minimal"']);
    }

    // OpenRouter: on the model as `reasoning.effort`, because its provider
    // ignores the call option — and nowhere else.
    expect(
      backendFor({
        enabled: true,
        provider: openrouter({ model: "x/y", reasoning: "none" }),
      }).template
    ).toMatchObject({
      fields: [],
      model: 'openrouter("x/y", { reasoning: { effort: "none" } })',
    });
    // Unset keeps the provider default: no field anywhere.
    expect(
      backendFor({ enabled: true, provider: openrouter({ model: "x/y" }) })
        .template
    ).toMatchObject({ fields: [], model: 'openrouter("x/y")' });
  });

  it("forwards providerOptions verbatim after the adapter's own fields", () => {
    const providerOptions = {
      openai: {
        tags: ["docs", 1, null, { nested: true }],
        textVerbosity: "low",
      },
    };

    const serialized = `providerOptions: ${JSON.stringify(providerOptions)}`;
    expect(
      backendFor({
        enabled: true,
        provider: gateway({ providerOptions, reasoning: "none" }),
      }).template.fields
    ).toStrictEqual(['reasoning: "none"', serialized]);
    expect(
      backendFor({
        enabled: true,
        provider: inkeep({ model: "m", providerOptions }),
      }).template.fields
    ).toStrictEqual([serialized]);
  });
});

describe("ai.assistant schema", () => {
  it("defaults provider to the gateway with its model", () => {
    expect(askConfig({ enabled: true }).provider).toStrictEqual({
      kind: "gateway",
      options: { apiKeyEnv: "AI_GATEWAY_API_KEY", model: "openai/gpt-5.5" },
      requiredSecrets: ["AI_GATEWAY_API_KEY"],
      runtimeDeps: [],
    });
    expect(blumeConfigSchema.parse({}).ai.assistant).toBeUndefined();
  });

  it("applies each adapter's defaults and keeps what was set", () => {
    expect(
      askConfig({ enabled: true, provider: openrouter({ model: "x/y" }) })
        .provider
    ).toStrictEqual({
      kind: "openrouter",
      options: { apiKeyEnv: "OPENROUTER_API_KEY", model: "x/y" },
      requiredSecrets: ["OPENROUTER_API_KEY"],
      runtimeDeps: ["@openrouter/ai-sdk-provider"],
    });
    expect(
      askConfig({ enabled: true, provider: llmgateway({ model: "m" }) })
        .provider
    ).toStrictEqual({
      kind: "llmgateway",
      options: {
        apiKeyEnv: "LLMGATEWAY_API_KEY",
        baseUrl: "https://api.llmgateway.io/v1",
        model: "m",
      },
      requiredSecrets: ["LLMGATEWAY_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    expect(
      askConfig({ enabled: true, provider: inkeep({ model: "m" }) }).provider
    ).toStrictEqual({
      kind: "inkeep",
      options: {
        apiKeyEnv: "INKEEP_API_KEY",
        baseUrl: "https://api.inkeep.com/v1",
        model: "m",
      },
      requiredSecrets: ["INKEEP_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    expect(
      askConfig({ enabled: true, provider: openai(COMPATIBLE) }).provider
    ).toStrictEqual({
      kind: "openai",
      options: COMPATIBLE,
      requiredSecrets: ["GW_KEY"],
      runtimeDeps: ["@ai-sdk/openai-compatible"],
    });
    expect(
      askConfig({ enabled: true, provider: openai({ model: "m" }) }).provider
    ).toStrictEqual({
      kind: "openai",
      options: { apiKeyEnv: "OPENAI_API_KEY", model: "m" },
      requiredSecrets: ["OPENAI_API_KEY"],
      runtimeDeps: ["@ai-sdk/openai"],
    });

    for (const [provider, apiKeyEnv] of [
      [anthropic({ model: "m" }), "ANTHROPIC_API_KEY"],
      [gemini({ model: "m" }), "GEMINI_API_KEY"],
      [grok({ model: "m" }), "XAI_API_KEY"],
    ] as const) {
      expect(askConfig({ enabled: true, provider }).provider).toStrictEqual({
        ...provider,
        options: { apiKeyEnv, model: "m" },
      });
    }
  });

  it("requires what an adapter has no default for", () => {
    for (const provider of [
      { ...BARE, kind: "openrouter", options: {} },
      { ...BARE, kind: "llmgateway", options: {} },
      { ...BARE, kind: "inkeep", options: {} },
      { ...BARE, kind: "openai", options: {} },
      { ...BARE, kind: "anthropic", options: {} },
      { ...BARE, kind: "gemini", options: {} },
      { ...BARE, kind: "grok", options: {} },
      {
        ...BARE,
        kind: "openai",
        options: { apiKeyEnv: "K", baseUrl: "not a url", model: "m" },
      },
      { ...BARE, kind: "openai", options: { ...COMPATIBLE, model: "" } },
      { ...BARE, kind: "openai", options: { model: "m", name: "" } },
      // The descriptor contract itself: a bare `{ kind, options }` is not one.
      { kind: "gateway", options: {} },
    ]) {
      expect(() =>
        blumeConfigSchema.parse({
          ai: { assistant: { enabled: true, provider } },
        })
      ).toThrow();
    }
  });

  it("rejects unknown adapters, the old flat props, and reasoning on Inkeep", () => {
    // The provider is a descriptor now, not a name.
    expect(() =>
      blumeConfigSchema.parse({
        ai: { assistant: { enabled: true, provider: "openrouter" } },
      })
    ).toThrow();
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            enabled: true,
            provider: { ...BARE, kind: "ollama", options: {} },
          },
        },
      })
    ).toThrow(/Invalid discriminator value/u);

    // Each 1.x flat prop names the adapter option it moved into.
    for (const flat of [
      { model: "x" },
      { apiKeyEnv: "K" },
      { baseUrl: "https://x.y/v1" },
      { headers: {} },
      { reasoning: "none" },
    ]) {
      expect(() =>
        blumeConfigSchema.parse({
          ai: { assistant: { enabled: true, ...flat } },
        })
      ).toThrow(/moved into the provider adapter/u);
    }

    // Inkeep runs its own QA pipeline with no reasoning control, so its
    // adapter has no such option to accept.
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            enabled: true,
            provider: {
              ...BARE,
              kind: "inkeep",
              options: { model: "m", reasoning: "none" },
            },
          },
        },
      })
    ).toThrow(/Unrecognized key: \\"reasoning\\"/u);
  });

  it("accepts every reasoning level where an adapter maps it and rejects anything else", () => {
    for (const reasoning of assistantReasoningLevels) {
      expect(
        askConfig({ enabled: true, provider: gateway({ reasoning }) }).provider
          .options
      ).toMatchObject({ reasoning });
      expect(
        askConfig({
          enabled: true,
          provider: openrouter({ model: "x/y", reasoning }),
        }).provider.options
      ).toMatchObject({ reasoning });
    }

    expect(askConfig({ enabled: true }).provider.options).not.toHaveProperty(
      "reasoning"
    );

    for (const reasoning of ["provider-default", "max", 2]) {
      expect(() =>
        blumeConfigSchema.parse({
          ai: {
            assistant: {
              enabled: true,
              provider: { ...BARE, kind: "gateway", options: { reasoning } },
            },
          },
        })
      ).toThrow();
    }
  });

  it("accepts string headers and JSON providerOptions, rejecting other values", () => {
    expect(
      askConfig({
        enabled: true,
        provider: gateway({ headers: { "X-Caller-Id": "docs" } }),
      }).provider.options.headers
    ).toStrictEqual({ "X-Caller-Id": "docs" });
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            enabled: true,
            provider: {
              ...BARE,
              kind: "gateway",
              options: { headers: { "X-Retries": 3 } },
            },
          },
        },
      })
    ).toThrow();
    // `providerOptions` is inlined into the route with JSON.stringify, so a
    // function (silently dropped) or a non-object provider entry is refused.
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            enabled: true,
            provider: {
              ...BARE,
              kind: "gateway",
              options: { providerOptions: { openai: { fn: () => 1 } } },
            },
          },
        },
      })
    ).toThrow();
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            enabled: true,
            provider: {
              ...BARE,
              kind: "gateway",
              options: { providerOptions: { openai: "low" } },
            },
          },
        },
      })
    ).toThrow();
  });

  it("reduces cors entries to origins and rejects non-HTTP(S) values", () => {
    expect(
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            cors: ["https://www.example.com/docs/", "http://localhost:3000"],
            enabled: true,
          },
        },
      }).ai.assistant?.cors
    ).toStrictEqual(["https://www.example.com", "http://localhost:3000"]);
    expect(
      blumeConfigSchema.parse({ ai: { assistant: { enabled: true } } }).ai
        .assistant
    ).not.toHaveProperty("cors");
    // `"*"` admits every origin and rides through untouched.
    expect(
      blumeConfigSchema.parse({
        ai: { assistant: { cors: ["*"], enabled: true } },
      }).ai.assistant?.cors
    ).toStrictEqual(["*"]);

    for (const cors of [
      ["example.com"],
      ["ftp://example.com"],
      "https://x.y",
    ]) {
      expect(() =>
        blumeConfigSchema.parse({ ai: { assistant: { cors, enabled: true } } })
      ).toThrow();
    }
  });

  it("rejects cors alongside an external endpoint", () => {
    // The generated route is what reads `cors`; an `endpoint` replaces it, so
    // the pair would silently do nothing.
    expect(() =>
      blumeConfigSchema.parse({
        ai: {
          assistant: {
            cors: ["https://www.example.com"],
            enabled: true,
            endpoint: "https://api.example.com/ask",
          },
        },
      })
    ).toThrow(/ai\.assistant\.cors only applies to the generated route/u);
  });

  it("accepts an external endpoint beside an adapter it then ignores", () => {
    const config = blumeConfigSchema.parse({
      ai: {
        assistant: {
          enabled: true,
          endpoint: "https://api.example.com/v1/docs/ask",
          provider: openrouter({ model: "x/y" }),
        },
      },
    });

    expect(config.ai.assistant?.endpoint).toBe(
      "https://api.example.com/v1/docs/ask"
    );
  });

  it("validates optional plain-text disclosures and policy links", () => {
    expect(askConfig({}).disclosure).toBeUndefined();
    expect(
      askConfig({ disclosure: { text: "  Sent externally.  " } }).disclosure
        ?.text
    ).toBe("Sent externally.");

    for (const href of ["/privacy", "https://example.org/privacy"]) {
      const disclosure = {
        link: { href, label: "Policy" },
        text: "Read first.",
      };

      expect(askConfig({ disclosure }).disclosure).toEqual(disclosure);
    }

    for (const disclosure of [
      { text: " " },
      { text: "Read first.", link: { label: " ", href: "/privacy" } },
      { text: "Read first.", link: { label: "Policy" } },
      ...[
        "",
        "//example.org",
        "/\\example.org",
        "data:text/html,abc",
        "policy",
      ].map((href) => ({
        link: { href, label: "Policy" },
        text: "Read first.",
      })),
    ]) {
      expect(() =>
        blumeConfigSchema.parse({ ai: { assistant: { disclosure } } })
      ).toThrow();
    }
  });

  it("accepts root-relative endpoints and rejects malformed values", () => {
    const parsed = blumeConfigSchema.parse({
      ai: { assistant: { enabled: true, endpoint: "  /api/docs/ask  " } },
    });

    expect(parsed.ai.assistant?.endpoint).toBe("/api/docs/ask");

    for (const endpoint of [
      " ",
      "api/docs/ask",
      "//example.com/ask",
      "ftp://example.com/ask",
    ]) {
      expect(() =>
        blumeConfigSchema.parse({
          ai: { assistant: { enabled: true, endpoint } },
        })
      ).toThrow(
        "ai.assistant.endpoint must be an HTTP(S) URL or a root-relative path."
      );
    }
  });
});

describe("askEndpointTemplate", () => {
  it("grounds the gateway endpoint and imports the retrieval helper", () => {
    const out = askEndpointTemplate(resolveAskBackend());
    expect(out).toContain(
      'import { createGateway, createTextStreamResponse, streamText, toTextStream } from "ai";'
    );
    expect(out).not.toContain("@openrouter/ai-sdk-provider");
    expect(out).not.toContain("@ai-sdk/openai-compatible");
    expect(out).toContain('model: gateway("openai/gpt-5.5")');
    expect(out).toContain(
      'import { createAskContext } from "blume/ai/ask-context.ts";'
    );
    // The grounding corpus is the in-memory `blume:ask-data` runtime module.
    expect(out).toContain('import askData from "blume:ask-data";');
    expect(out).toContain("const ground = createAskContext(askData);");
    expect(out).toContain("await ground(messages, body.page)");
    // Hardened: reads the body under a size cap before parsing it, then
    // validates it, caps it, and handles stream errors.
    expect(out).toContain(
      'import { readCappedText } from "blume/core/request-body.ts";'
    );
    expect(out).toContain("await readCappedText(request, 65536)");
    expect(out).toContain("status: 413");
    expect(out.indexOf("readCappedText(request")).toBeLessThan(
      out.indexOf("JSON.parse(text)")
    );
    expect(out).toContain("Array.isArray(raw)");
    // Only user/assistant roles pass — a caller can't inject a system prompt
    // and repurpose the endpoint as an open LLM proxy.
    expect(out).toContain('m.role === "user" || m.role === "assistant"');
    expect(out).toContain('typeof m.content === "string"');
    expect(out).toContain("status: 400");
    expect(out).toContain("status: 500");
    // Nothing generated reaches back into the config at request time.
    expect(out).not.toContain("blume.config");
  });

  it("rejects a missing gateway credential up front and logs stream errors", () => {
    const out = askEndpointTemplate(resolveAskBackend());
    // streamText defers provider/auth errors to stream consumption, so the
    // handler's try/catch never sees a missing key: the guard must run before
    // streamText or the client gets a 200 whose stream aborts mid-flight.
    expect(out).toContain(resolveAskBackend().template.keyCheck);
    expect(out).toContain(
      "The assistant is not configured: set AI_GATEWAY_API_KEY"
    );
    // The route exists but can't answer yet: unavailable, not a server fault.
    expect(out).toContain("{ status: 503 }");
    expect(out.indexOf("The assistant is not configured")).toBeLessThan(
      out.indexOf("streamText({")
    );
    // Mid-stream provider errors are only observable via onError.
    expect(out).toContain("onError({ error })");
    expect(out).toContain(
      'console.error("Assistant provider error:", typeof status'
    );
  });

  it("accepts an API key or either form of Vercel's OIDC token for the gateway", () => {
    // Run the generated guard: it returns a 503, or nothing to let the request on.
    // oxlint-disable-next-line no-new-func -- the guard only exists as source.
    const guard = new Function(
      "getSecret",
      "request",
      resolveAskBackend().template.keyCheck
    );

    const run = (
      env: Record<string, string>,
      headers: Record<string, string> = {}
    ): Response | undefined =>
      guard(
        (name: string) => env[name],
        new Request("https://docs.example.com/api/ask", { headers })
      );

    expect(run({})?.status).toBe(503);
    expect(run({ AI_GATEWAY_API_KEY: "key" })).toBeUndefined();
    // `vercel env pull` writes the token to .env.local for local dev.
    expect(run({ VERCEL_OIDC_TOKEN: "token" })).toBeUndefined();
    // A deployed Vercel function only gets it as a request header.
    expect(run({}, { "x-vercel-oidc-token": "token" })).toBeUndefined();
  });

  it("guards the adapter's key env var for the non-gateway adapters", () => {
    const router = askEndpointTemplate(
      backendFor({ enabled: true, provider: openrouter({ model: "x/y" }) })
    );

    expect(router).toContain('if (!getSecret("OPENROUTER_API_KEY"))');
    expect(router).toContain(
      "The assistant is not configured: set OPENROUTER_API_KEY."
    );
    expect(router).not.toContain("AI_GATEWAY_API_KEY");

    // The ungrounded branch builds its streamText call separately; it must
    // carry the same onError logging.
    const ink = askEndpointTemplate(
      backendFor({ enabled: true, provider: inkeep({ model: "m" }) })
    );

    expect(ink).toContain('if (!getSecret("INKEEP_API_KEY"))');
    expect(ink).toContain("onError({ error })");
  });

  it("leaves the Inkeep endpoint ungrounded (it runs its own retrieval)", () => {
    const out = askEndpointTemplate(
      backendFor({ enabled: true, provider: inkeep({ model: "m" }) })
    );

    expect(out).toContain(
      'import { createOpenAICompatible } from "@ai-sdk/openai-compatible";'
    );
    expect(out).not.toContain("createAskContext");
    expect(out).not.toContain("ask-data.json");
    expect(out).toContain("await readCappedText(request, 65536)");
    expect(out).toContain("Answer using the project's documentation.");
  });

  it("wires the OpenRouter provider and its env var", () => {
    const out = askEndpointTemplate(
      backendFor({
        enabled: true,
        provider: openrouter({ model: "anthropic/x" }),
      })
    );

    expect(out).toContain(
      'import { createOpenRouter } from "@openrouter/ai-sdk-provider";'
    );
    expect(out).toContain('getSecret("OPENROUTER_API_KEY")');
    expect(out).toContain('model: openrouter("anthropic/x")');
  });

  it("wires the OpenAI-compatible provider with LLMGateway's preset base URL", () => {
    const out = askEndpointTemplate(
      backendFor({ enabled: true, provider: llmgateway({ model: "m" }) })
    );

    expect(out).toContain(
      'import { createOpenAICompatible } from "@ai-sdk/openai-compatible";'
    );
    expect(out).toContain('baseURL: "https://api.llmgateway.io/v1"');
    expect(out).toContain('getSecret("LLMGATEWAY_API_KEY")');
  });
});

describe("ask adapter runtime dependency", () => {
  it("adds no provider dep for the gateway adapter", () => {
    expect(gateway().runtimeDeps).toStrictEqual([]);
    expect(runtimeDeps({ enabled: true })).not.toContain(
      "@ai-sdk/openai-compatible"
    );
  });

  it("declares the SDK the adapter descriptor names", () => {
    expect(
      runtimeDeps({ enabled: true, provider: openrouter({ model: "x/y" }) })
    ).toContain("@openrouter/ai-sdk-provider");
    expect(
      runtimeDeps({ enabled: true, provider: openai(COMPATIBLE) })
    ).toContain("@ai-sdk/openai-compatible");
    expect(
      runtimeDeps({ enabled: true, provider: openai({ model: "m" }) })
    ).toContain("@ai-sdk/openai");
    expect(
      runtimeDeps({ enabled: true, provider: gemini({ model: "m" }) })
    ).toContain("@ai-sdk/google");
  });

  it("declares nothing when the assistant is disabled or external", () => {
    expect(
      runtimeDeps({ enabled: false, provider: openrouter({ model: "x/y" }) })
    ).not.toContain("@openrouter/ai-sdk-provider");
    expect(
      runtimeDeps({
        enabled: true,
        endpoint: "https://api.example.com/ask",
        provider: openrouter({ model: "x/y" }),
      })
    ).not.toContain("@openrouter/ai-sdk-provider");
  });
});
