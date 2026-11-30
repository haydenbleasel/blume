import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { components } from "@orama/orama";
import { dirname, join } from "pathe";

import { buildMcpData } from "../src/ai/mcp/data.ts";
import type { McpData } from "../src/ai/mcp/data.ts";
import {
  buildMcpDiscovery,
  buildMcpServerCard,
} from "../src/ai/mcp/discovery.ts";
import { getNavigation, normalizeRoute } from "../src/ai/mcp/query.ts";
import { createMcpFetchHandler } from "../src/ai/mcp/server.ts";
import { MCP_TOOLS } from "../src/ai/mcp/tools.ts";
import { scanProject } from "../src/core/project-graph.ts";
import type { BlumeProject } from "../src/core/project-graph.ts";
import type { Navigation } from "../src/core/types.ts";
import { buildOramaIndex, queryOramaIndex } from "../src/search/orama-index.ts";
import type { OramaQueryFilters } from "../src/search/orama-index.ts";

const DATA: McpData = {
  base: "",
  documents: [
    {
      content:
        "Install Blume with your package manager, then run the dev server to preview the docs.",
      description: "How to install Blume",
      route: "/guides/install",
      title: "Installation",
    },
    {
      content:
        "Configure themes, navigation, and search in blume.config.ts to customize the site.",
      description: "Configuration reference",
      route: "/guides/config",
      title: "Configuration",
    },
  ],
  name: "Test Docs",
  navigation: {
    featured: [],
    selectors: [],
    sidebar: [
      {
        kind: "page",
        label: "Installation",
        pageId: "guides/install",
        route: "/guides/install",
      },
    ],
    tabs: [{ label: "Guides", path: "/guides/install" }],
  },
  pages: {
    "/guides/config":
      "---\ntitle: Configuration\n---\n# Configuration\n\nConfigure it.",
    "/guides/install":
      "---\ntitle: Installation\n---\n# Installation\n\nInstall it.",
  },
  routes: [
    {
      contentType: "doc",
      description: "How to install Blume",
      indexable: true,
      lastModified: null,
      locale: "en",
      route: "/guides/install",
      title: "Installation",
      version: "",
    },
    {
      contentType: "doc",
      description: "Configuration reference",
      indexable: true,
      lastModified: null,
      locale: "en",
      route: "/guides/config",
      title: "Configuration",
      version: "",
    },
  ],
  site: "https://docs.example.com",
  version: "0.0.0",
};

const handler = createMcpFetchHandler(DATA);

/** Every argument shape the registered tools accept. */
interface ToolArguments {
  contentTypes?: string[];
  filters?: Record<string, boolean | number | string | string[]>;
  limit?: number;
  query?: string;
  route?: string;
}

interface ToolCallParams {
  arguments?: ToolArguments;
  name: string;
}

interface ResourceParams {
  uri: string;
}

type RpcParams = ResourceParams | ToolCallParams;

interface RpcBody {
  error?: { code?: number; message: string };
  result?: {
    content?: { text: string }[];
    contents?: { mimeType?: string; text?: string; uri: string }[];
    isError?: boolean;
    resources?: {
      description?: string;
      mimeType?: string;
      name: string;
      title?: string;
      uri: string;
    }[];
    tools?: { name: string }[];
  };
}

const post = (method: string, params?: RpcParams): Promise<Response> =>
  handler(
    new Request("https://docs.example.com/mcp", {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      method: "POST",
    })
  );

const rpc = async (method: string, params?: RpcParams): Promise<RpcBody> => {
  const response = await post(method, params);
  const body: RpcBody = await response.json();

  return body;
};

const callTool = async (name: string, args?: ToolArguments) => {
  const body = await rpc("tools/call", { arguments: args, name });
  const content = body.result?.content;

  return {
    isError: body.result?.isError === true,
    text: content?.[0]?.text ?? "",
  };
};

describe("createMcpFetchHandler transport", () => {
  it("answers CORS preflight without a body", async () => {
    const response = await handler(
      new Request("https://docs.example.com/mcp", { method: "OPTIONS" })
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rejects GET (no server-initiated streams)", async () => {
    const response = await handler(
      new Request("https://docs.example.com/mcp", { method: "GET" })
    );

    expect(response.status).toBe(405);
  });

  it("lists every registered tool", async () => {
    const body = await rpc("tools/list");
    const tools = body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).toSorted()).toEqual(
      MCP_TOOLS.map((tool) => tool.name).toSorted()
    );
  });
});

describe("MCP tools", () => {
  it("search_docs ranks the relevant page first with an absolute URL", async () => {
    const { text, isError } = await callTool("search_docs", {
      query: "install dev server",
    });

    expect(isError).toBe(false);
    const hits: { url: string }[] = JSON.parse(text);
    expect(hits[0]?.url).toBe("https://docs.example.com/guides/install");
  });

  it("search_docs honors the limit", async () => {
    const { text } = await callTool("search_docs", {
      limit: 1,
      query: "blume",
    });

    const hits: { url: string }[] = JSON.parse(text);
    expect(hits.length).toBe(1);
  });

  it("search_docs includes the base-less route alongside the served URL", async () => {
    const { text } = await callTool("search_docs", {
      query: "install dev server",
    });

    const hits: { route: string; url: string }[] = JSON.parse(text);
    // `route` is what `get_page` takes; `url` is where the page is served.
    expect(hits[0]?.route).toBe("/guides/install");
    expect(hits[0]?.url).toBe("https://docs.example.com/guides/install");
  });

  it("search_docs matches CJK content when the snapshot carries a default locale", async () => {
    const jaHandler = createMcpFetchHandler({
      ...DATA,
      defaultLocale: "ja",
      documents: [
        {
          content: "退会とポイントの扱いについて説明します。",
          description: "個人情報の取り扱い",
          route: "/ja/legal",
          title: "法務に相談するときの準備リスト",
        },
      ],
    });

    const response = await jaHandler(
      new Request("https://docs.example.com/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { query: "ポイント" }, name: "search_docs" },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );

    const body: RpcBody = await response.json();

    const hits: { route: string }[] = JSON.parse(
      body.result?.content?.[0]?.text ?? "[]"
    );

    expect(hits.map((hit) => hit.route)).toEqual(["/ja/legal"]);
  });

  it("get_page accepts a full page URL", async () => {
    const { text, isError } = await callTool("get_page", {
      route: "https://docs.example.com/guides/install",
    });

    expect(isError).toBe(false);
    expect(text).toContain("# Installation");
  });

  it("get_page returns the raw Markdown source", async () => {
    const { text, isError } = await callTool("get_page", {
      route: "/guides/install",
    });

    expect(isError).toBe(false);
    expect(text).toContain("# Installation");
  });

  it("get_page normalizes a .md suffix and trailing slash", async () => {
    const { text } = await callTool("get_page", {
      route: "/guides/install.md/",
    });

    expect(text).toContain("# Installation");
  });

  it("get_page reports an error for an unknown route", async () => {
    const { isError } = await callTool("get_page", { route: "/nope" });
    expect(isError).toBe(true);
  });

  it("list_pages returns every non-hidden route", async () => {
    const { text } = await callTool("list_pages");
    const routes: { route: string }[] = JSON.parse(text);
    expect(routes.map((route) => route.route).toSorted()).toEqual([
      "/guides/config",
      "/guides/install",
    ]);
  });
});

describe("MCP content-type filtering", () => {
  const TYPED: McpData = {
    ...DATA,
    documents: [
      ...DATA.documents.map((doc) => ({ ...doc, contentType: "doc" })),
      {
        content: "RFC: how Blume endpoints declare request schemas.",
        contentType: "rfc",
        description: "RFC for request validation",
        facets: { domain: "architecture", status: "enforced" },
        route: "/rfcs/schemas",
        title: "Request schemas",
      },
    ],
    routes: [
      ...DATA.routes,
      {
        contentType: "rfc",
        description: "RFC for request validation",
        facets: { domain: "architecture", status: "enforced" },
        indexable: true,
        lastModified: null,
        locale: "en",
        route: "/rfcs/schemas",
        title: "Request schemas",
        version: "",
      },
    ],
  };

  const typedHandler = createMcpFetchHandler(TYPED);

  const callTyped = async (name: string, args?: ToolArguments) => {
    const response = await typedHandler(
      new Request("https://docs.example.com/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: args, name },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );

    const body: RpcBody = await response.json();

    return body.result?.content?.[0]?.text ?? "";
  };

  it("search_docs filters hits to the requested content types", async () => {
    const rfcs: { contentType: string; route: string }[] = JSON.parse(
      await callTyped("search_docs", { contentTypes: ["rfc"], query: "blume" })
    );

    expect(rfcs.map((hit) => hit.route)).toEqual(["/rfcs/schemas"]);
    // Hits name their type, so an agent can see what it got back.
    expect(rfcs[0]?.contentType).toBe("rfc");

    const docs: { route: string }[] = JSON.parse(
      await callTyped("search_docs", { contentTypes: ["doc"], query: "blume" })
    );

    expect(docs.map((hit) => hit.route).toSorted()).toEqual([
      "/guides/config",
      "/guides/install",
    ]);
  });

  it("search_docs treats an empty or absent contentTypes as no filter", async () => {
    const unfiltered: { route: string }[] = JSON.parse(
      await callTyped("search_docs", { contentTypes: [], query: "blume" })
    );

    expect(unfiltered.length).toBe(3);
  });

  it("list_pages filters routes by content type", async () => {
    const rfcs: { route: string }[] = JSON.parse(
      await callTyped("list_pages", { contentTypes: ["rfc"] })
    );

    expect(rfcs.map((page) => page.route)).toEqual(["/rfcs/schemas"]);

    const all: { route: string }[] = JSON.parse(
      await callTyped("list_pages", { contentTypes: ["doc", "rfc"] })
    );

    expect(all.length).toBe(3);
  });

  it("search_docs filters hits by declared facet values", async () => {
    const enforced: { facets?: Record<string, string>; route: string }[] =
      JSON.parse(
        await callTyped("search_docs", {
          filters: { status: "enforced" },
          query: "blume",
        })
      );

    expect(enforced.map((hit) => hit.route)).toEqual(["/rfcs/schemas"]);
    // Hits carry their facet values, so an agent sees why a page matched.
    expect(enforced[0]?.facets).toStrictEqual({
      domain: "architecture",
      status: "enforced",
    });

    const none: { route: string }[] = JSON.parse(
      await callTyped("search_docs", {
        filters: { status: "draft" },
        query: "blume",
      })
    );

    expect(none).toEqual([]);
  });

  it("list_pages filters routes by facets, composing with contentTypes", async () => {
    const enforced: { facets?: Record<string, string>; route: string }[] =
      JSON.parse(
        await callTyped("list_pages", {
          contentTypes: ["rfc"],
          filters: { domain: "architecture", status: "enforced" },
        })
      );

    expect(enforced.map((page) => page.route)).toEqual(["/rfcs/schemas"]);
    expect(enforced[0]?.facets).toStrictEqual({
      domain: "architecture",
      status: "enforced",
    });

    // Pages without facet values never match a facet filter...
    const none: { route: string }[] = JSON.parse(
      await callTyped("list_pages", { filters: { status: "draft" } })
    );

    expect(none).toEqual([]);

    // ...and an empty filters object means "no filter".
    const all: { route: string }[] = JSON.parse(
      await callTyped("list_pages", { filters: {} })
    );

    expect(all.length).toBe(3);
  });

  it("matches a number or boolean filter value against its stringified facet", async () => {
    // `priority: 1` and `public: true` facet as "1" and "true", so an agent
    // passing the number or boolean back must still filter, not match every
    // page as if the filter had never been sent.
    const extra = { priority: "1", public: "true" };

    const ranked = createMcpFetchHandler({
      ...TYPED,
      documents: TYPED.documents.map((doc) =>
        doc.facets ? { ...doc, facets: { ...doc.facets, ...extra } } : doc
      ),
      routes: TYPED.routes.map((route) =>
        route.facets
          ? { ...route, facets: { ...route.facets, ...extra } }
          : route
      ),
    });

    const routes = async (name: string, args: ToolArguments) => {
      const response = await ranked(
        new Request("https://docs.example.com/mcp", {
          body: JSON.stringify({
            id: 1,
            jsonrpc: "2.0",
            method: "tools/call",
            params: { arguments: args, name },
          }),
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          method: "POST",
        })
      );

      const body: RpcBody = await response.json();

      const hits: { route: string }[] = JSON.parse(
        body.result?.content?.[0]?.text ?? "[]"
      );

      return hits.map((hit) => hit.route);
    };

    expect(await routes("list_pages", { filters: { priority: 1 } })).toEqual([
      "/rfcs/schemas",
    ]);
    expect(await routes("list_pages", { filters: { public: true } })).toEqual([
      "/rfcs/schemas",
    ]);
    expect(await routes("list_pages", { filters: { priority: 2 } })).toEqual(
      []
    );
    expect(
      await routes("search_docs", { filters: { priority: 1 }, query: "blume" })
    ).toEqual(["/rfcs/schemas"]);
    // A value no facet can hold (a list, an object) is still dropped.
    expect(
      await routes("list_pages", { filters: { status: ["enforced"] } })
    ).toHaveLength(3);
  });

  it("get_navigation returns the navigation tree", async () => {
    const { text } = await callTool("get_navigation");
    const nav: { tabs: { label: string; path: string }[] } = JSON.parse(text);
    expect(nav.tabs.length).toBe(1);
  });

  it("layers deployment.base into tool URLs (routes are base-less)", async () => {
    const based = createMcpFetchHandler({ ...DATA, base: "/sub" });

    const call = async (name: string, args?: ToolArguments) => {
      const response = await based(
        new Request("https://docs.example.com/sub/mcp", {
          body: JSON.stringify({
            id: 1,
            jsonrpc: "2.0",
            method: "tools/call",
            params: { arguments: args, name },
          }),
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          method: "POST",
        })
      );

      const body: RpcBody = await response.json();

      return body.result?.content?.[0]?.text ?? "";
    };

    const pages: { url: string }[] = JSON.parse(await call("list_pages"));
    expect(pages.map((page) => page.url).toSorted()).toEqual([
      "https://docs.example.com/sub/guides/config",
      "https://docs.example.com/sub/guides/install",
    ]);

    const hits: { url: string }[] = JSON.parse(
      await call("search_docs", { query: "install dev server" })
    );

    expect(hits[0]?.url).toBe("https://docs.example.com/sub/guides/install");
  });

  it("get_page strips deployment.base from a full URL or prefixed path", async () => {
    const based = createMcpFetchHandler({ ...DATA, base: "/sub" });

    const call = async (route: string) => {
      const response = await based(
        new Request("https://docs.example.com/sub/mcp", {
          body: JSON.stringify({
            id: 1,
            jsonrpc: "2.0",
            method: "tools/call",
            params: { arguments: { route }, name: "get_page" },
          }),
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          method: "POST",
        })
      );

      const body: RpcBody = await response.json();

      return {
        isError: body.result?.isError === true,
        text: body.result?.content?.[0]?.text ?? "",
      };
    };

    // An agent handing back a `url` from search_docs or llms.txt: the site and
    // base are peeled off down to the base-less `pages` key.
    const fromUrl = await call("https://docs.example.com/sub/guides/install");
    expect(fromUrl.isError).toBe(false);
    expect(fromUrl.text).toContain("# Installation");

    const fromPrefixed = await call("/sub/guides/install");
    expect(fromPrefixed.isError).toBe(false);
    expect(fromPrefixed.text).toContain("# Installation");
  });
});

describe("search_docs fallback excerpts", () => {
  // Pages without a description fall back to a content excerpt; the ellipsis
  // must mark real truncation only.
  const excerptHandler = createMcpFetchHandler({
    ...DATA,
    documents: [
      {
        content: "Shortpage body only.",
        description: "",
        route: "/short",
        title: "Shortpage",
      },
      {
        // 11-char head + 7-char units puts a space at index 199, so the
        // 200-char slice ends in whitespace and must be trimmed.
        content: `Longstart. ${"filler ".repeat(40)}end`,
        description: "",
        route: "/long",
        title: "Longpage",
      },
      {
        content: "",
        description: "",
        route: "/empty",
        title: "Emptypage",
      },
      {
        content: "Descpage body.",
        description: "Described here.",
        route: "/desc",
        title: "Descpage",
      },
    ],
  });

  const firstExcerpt = async (query: string): Promise<string> => {
    const response = await excerptHandler(
      new Request("https://docs.example.com/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { query }, name: "search_docs" },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );

    const body: RpcBody = await response.json();

    const hits: { excerpt: string }[] = JSON.parse(
      body.result?.content?.[0]?.text ?? "[]"
    );

    return hits[0]?.excerpt ?? "missing";
  };

  it("prefers the description when one exists", async () => {
    expect(await firstExcerpt("Descpage")).toBe("Described here.");
  });

  it("returns short content whole, with no fake truncation marker", async () => {
    expect(await firstExcerpt("Shortpage")).toBe("Shortpage body only.");
  });

  it("truncates long content with a trimmed, whitespace-free ellipsis", async () => {
    const excerpt = await firstExcerpt("Longpage");
    // The 200-char cut lands on a space; it must be trimmed before the marker.
    expect(excerpt).toMatch(/\S…$/u);
    expect(excerpt.length).toBeLessThan(201);
    expect(excerpt).toContain("Longstart.");
  });

  it("leaves an empty-content page's excerpt empty, not a bare ellipsis", async () => {
    expect(await firstExcerpt("Emptypage")).toBe("");
  });
});

describe("orama index helpers", () => {
  it("ranks a title match above a body-only match", async () => {
    const db = await buildOramaIndex(DATA.documents);
    const hits = await queryOramaIndex(db, "configuration", 5);
    expect(hits[0]?.route).toBe("/guides/config");
  });

  it("filters results to a locale when one is given", async () => {
    const db = await buildOramaIndex([
      {
        content: "Installation guide",
        description: "",
        locale: "en",
        route: "/install",
        title: "Install",
      },
      {
        content: "Guide d'installation",
        description: "",
        locale: "fr",
        route: "/fr/install",
        title: "Installation",
      },
    ]);

    const fr = await queryOramaIndex(db, "install", 5, { locale: "fr" });
    expect(fr.map((doc) => doc.route)).toEqual(["/fr/install"]);
    // No filter searches every language.
    const all = await queryOramaIndex(db, "install", 5);
    expect(all.length).toBe(2);
  });

  it("filters results to the requested content types", async () => {
    const db = await buildOramaIndex([
      {
        content: "Install Blume with your package manager.",
        contentType: "doc",
        description: "",
        route: "/install",
        title: "Install",
      },
      {
        content: "RFC: how Blume endpoints declare request schemas.",
        contentType: "rfc",
        description: "",
        route: "/rfcs/schemas",
        title: "Request schemas",
      },
      {
        // No contentType (a pre-upgrade index entry): excluded by any filter.
        content: "Blume changelog for the current release.",
        description: "",
        route: "/changelog",
        title: "Changelog",
      },
    ]);

    const rfcs = await queryOramaIndex(db, "blume", 5, {
      contentTypes: ["rfc"],
    });

    expect(rfcs.map((doc) => doc.route)).toEqual(["/rfcs/schemas"]);

    const both = await queryOramaIndex(db, "blume", 5, {
      contentTypes: ["doc", "rfc"],
    });

    expect(both.map((doc) => doc.route).toSorted()).toEqual([
      "/install",
      "/rfcs/schemas",
    ]);
    // An empty list means "no filter", matching the MCP tool contract.
    const all = await queryOramaIndex(db, "blume", 5, { contentTypes: [] });
    expect(all.length).toBe(3);
  });

  it("filters results to documents matching every facet", async () => {
    const db = await buildOramaIndex([
      {
        content: "Blume RFC on request schemas.",
        contentType: "rfc",
        description: "",
        facets: { domain: "architecture", status: "enforced" },
        route: "/rfcs/schemas",
        title: "Request schemas",
      },
      {
        content: "Blume RFC on naming conventions.",
        contentType: "rfc",
        description: "",
        facets: { domain: "architecture", status: "draft" },
        route: "/rfcs/naming",
        title: "Naming",
      },
      {
        // No facets: excluded by any facet filter.
        content: "Blume installation guide.",
        contentType: "doc",
        description: "",
        route: "/install",
        title: "Install",
      },
    ]);

    // Every entry must match (AND semantics across keys).
    const enforced = await queryOramaIndex(db, "blume", 5, {
      facets: { domain: "architecture", status: "enforced" },
    });

    expect(enforced.map((doc) => doc.route)).toEqual(["/rfcs/schemas"]);

    const architecture = await queryOramaIndex(db, "blume", 5, {
      facets: { domain: "architecture" },
    });

    expect(architecture.map((doc) => doc.route).toSorted()).toEqual([
      "/rfcs/naming",
      "/rfcs/schemas",
    ]);

    // Facet filters compose with the content-type filter.
    const composed = await queryOramaIndex(db, "blume", 5, {
      contentTypes: ["rfc"],
      facets: { status: "draft" },
    });

    expect(composed.map((doc) => doc.route)).toEqual(["/rfcs/naming"]);
    // An empty map means "no filter".
    const all = await queryOramaIndex(db, "blume", 5, { facets: {} });
    expect(all.length).toBe(3);
  });

  const JA_DOCS = [
    {
      content: "退会とポイントの扱いについて説明します。GDPRにも触れます。",
      description: "個人情報の取り扱い",
      locale: "ja",
      route: "/ja/legal",
      title: "法務に相談するときの準備リスト",
    },
    {
      content: "Install the CLI and run the dev server.",
      description: "",
      locale: "en",
      route: "/en/start",
      title: "Getting started",
      version: "",
    },
  ];

  it("matches unspaced-script content when the locale selects a segmenting tokenizer", async () => {
    // Without a locale, the default tokenizer collapses Japanese text to zero
    // tokens — the silent all-queries-miss failure this guards.
    // A site that never declared its language tags every page `en`.
    const unsegmented = await buildOramaIndex(
      JA_DOCS.map((doc) => ({ ...doc, locale: "en" }))
    );

    expect(await queryOramaIndex(unsegmented, "ポイント", 5)).toEqual([]);

    const db = await buildOramaIndex(JA_DOCS, "ja");
    const body = await queryOramaIndex(db, "ポイント", 5);
    expect(body.map((doc) => doc.route)).toEqual(["/ja/legal"]);
    const title = await queryOramaIndex(db, "準備", 5);
    expect(title.map((doc) => doc.route)).toEqual(["/ja/legal"]);
    // A region-qualified locale selects the same tokenizer.
    const regional = await buildOramaIndex(JA_DOCS, "ja-JP");
    const regionalHits = await queryOramaIndex(regional, "退会", 5);
    expect(regionalHits.length).toBe(1);
  });

  it("keeps Latin terms matching case-insensitively on a segmented mixed-locale index", async () => {
    const db = await buildOramaIndex(JA_DOCS, "ja");
    // English pages on a ja-default site stay searchable...
    const install = await queryOramaIndex(db, "install", 5);
    expect(install.length).toBe(1);
    // ...and ASCII terms inside Japanese text still fold case.
    const gdpr = await queryOramaIndex(db, "gdpr", 5);
    expect(gdpr.map((doc) => doc.route)).toEqual(["/ja/legal"]);
    // The locale enum filter is unaffected by the custom tokenizer.
    const en = await queryOramaIndex(db, "install", 5, { locale: "en" });
    expect(en.map((doc) => doc.route)).toEqual(["/en/start"]);
  });

  it("segments spaced non-Latin scripts too", async () => {
    // Spacing is not what breaks tokenization — the default tokenizer's
    // Latin-only delimiter class is, so these lose every token exactly as
    // Japanese does.
    const cases = [
      {
        content: "Контракт авторизации агента",
        locale: "ru",
        term: "авторизации",
      },
      {
        content: "Σύμβαση εξουσιοδότησης πράκτορα",
        locale: "el",
        term: "εξουσιοδότησης",
      },
      { content: "חוזה הרשאה לסוכן", locale: "he", term: "הרשאה" },
      { content: "एजेंट प्राधिकरण अनुबंध", locale: "hi", term: "प्राधिकरण" },
    ];

    const found = await Promise.all(
      cases.map(async ({ content, locale, term }) => {
        const doc = {
          content,
          description: "",
          locale,
          route: "/x",
          title: "X",
        };

        const unsegmented = await buildOramaIndex([{ ...doc, locale: "en" }]);
        const segmented = await buildOramaIndex([doc], locale);
        const before = await queryOramaIndex(unsegmented, term, 5);
        const after = await queryOramaIndex(segmented, term, 5);

        return [before.length, after.length];
      })
    );

    expect(found).toEqual([
      [0, 1],
      [0, 1],
      [0, 1],
      [0, 1],
    ]);
  });

  it("tokenizes ASCII and àèéìòóù exactly like Orama's default tokenizer", async () => {
    const text =
      "Don't re-run make_build: see README.md, v1.0.3 & À la café, où è ì ò ó ù! Café.";

    const db = await buildOramaIndex([]);
    expect(db.tokenizer.tokenize(text)).toEqual(
      components.tokenizer.createTokenizer().tokenize(text)
    );
  });

  it("keeps words whole whatever Latin letters they hold", async () => {
    const pages = {
      de: "Die Prüfung der Anlage.",
      // Split into n and r, när prefix-matched these words.
      en: "Release notes for the new runtime.",
      sv: "Hör av dig när du är klar.",
      tr: "İletişim bilgileri.",
    };

    const docs = Object.entries(pages).map(([locale, content]) => ({
      content,
      description: "",
      locale,
      route: `/${locale}`,
      title: "X",
    }));

    // A Japanese translation puts the same pages behind the dispatching
    // tokenizer.
    const japanese = {
      content: "日本語のページです。",
      description: "",
      locale: "ja",
      route: "/ja",
      title: "X",
    };

    const indexes = await Promise.all([
      buildOramaIndex(docs, "en"),
      buildOramaIndex([...docs, japanese], "en"),
    ]);

    expect(
      indexes.map((db) => db.tokenizer.tokenize("Søk Straße Łódź"))
    ).toEqual([
      ["sok", "strasse", "lodz"],
      ["sok", "strasse", "lodz"],
    ]);

    const hits = await Promise.all(
      indexes.flatMap((db) =>
        ["när", "prufung", "iletisim"].map((term) =>
          queryOramaIndex(db, term, 5)
        )
      )
    );

    expect(hits.map((found) => found.map((doc) => doc.route))).toEqual([
      ["/sv"],
      ["/de"],
      ["/tr"],
      ["/sv"],
      ["/de"],
      ["/tr"],
    ]);
  });

  it("folds Latin letters with no accent to strip, and only marks on Latin letters", async () => {
    const db = await buildOramaIndex([]);
    // Dotless ı has no accent to strip, so unfolded, the same Turkish word
    // indexed differently in a heading and in body text.
    expect(db.tokenizer.tokenize("IŞIK ışık đăng Encyclopædia")).toEqual([
      "isik",
      "dang",
      "encyclopaedia",
    ]);
    // A keycap is a mark on a digit, not an accent: it still splits.
    expect(
      db.tokenizer.tokenize("1\uFE0F\u20E3Install 2\uFE0F\u20E3Configure")
    ).toEqual(["1", "install", "2", "configure"]);
  });

  it("folds the Latin half of a term the segmenter keeps whole", async () => {
    // Latin and Devanagari letters are both ALetter to UAX #29, so the
    // segmenter joins them by rule, not dictionary, on every ICU build.
    const db = await buildOramaIndex(
      [
        {
          content: "मिलते हैं caféनमस्ते पर",
          description: "",
          locale: "hi",
          route: "/hi",
          title: "X",
        },
      ],
      "hi"
    );

    const hits = await queryOramaIndex(db, "cafeनमस्ते", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/hi"]);
  });

  it("keeps a word a soft hyphen breaks whole, on either tokenizer", async () => {
    const docs = [
      {
        content: "Die Prüfungs\u00ADordnung gilt.",
        description: "",
        locale: "de",
        route: "/de",
        title: "X",
      },
    ];

    const indexes = await Promise.all([
      buildOramaIndex(docs, "en"),
      buildOramaIndex(docs, "ja"),
    ]);

    const hits = await Promise.all(
      indexes.map((db) => queryOramaIndex(db, "prufungsordnung", 5))
    );

    expect(hits.map((found) => found.map((doc) => doc.route))).toEqual([
      ["/de"],
      ["/de"],
    ]);
  });

  it("folds Latin words the same way on a segmented index", async () => {
    const docs = [
      {
        content: "İletişim İstanbul Łódź",
        description: "",
        locale: "tr",
        route: "/tr",
        title: "X",
      },
      {
        content: "日本語のページです。",
        description: "",
        locale: "ja",
        route: "/ja",
        title: "X",
      },
    ];

    const db = await buildOramaIndex(docs, "ja");

    const hits = await Promise.all(
      ["istanbul", "iletisim", "lodz"].map((term) =>
        queryOramaIndex(db, term, 5)
      )
    );

    expect(hits.map((found) => found.map((doc) => doc.route))).toEqual([
      ["/tr"],
      ["/tr"],
      ["/tr"],
    ]);
  });

  it("keeps the default tokenizer for Latin-script locales, including by script subtag", async () => {
    // The script, not the language, decides: Serbian in Latin script stays on
    // the default tokenizer, and Azerbaijani in Cyrillic is segmented.
    const latin = await buildOramaIndex(
      [
        {
          content: "Ugovor o autorizaciji",
          description: "",
          locale: "sr-Latn",
          route: "/sr",
          title: "X",
        },
      ],
      "sr-Latn"
    );

    expect(latin.tokenizer?.language).toBe("english");
    const latinHits = await queryOramaIndex(latin, "autorizaciji", 5);
    expect(latinHits.length).toBe(1);

    const cyrillic = await buildOramaIndex(
      [
        {
          content: "Мүгавилә сәлаһијјәт",
          description: "",
          locale: "az-Cyrl",
          route: "/az",
          title: "X",
        },
      ],
      "az-Cyrl"
    );

    expect(cyrillic.tokenizer?.language).toBe("az");
    const cyrillicHits = await queryOramaIndex(cyrillic, "сәлаһијјәт", 5);
    expect(cyrillicHits.length).toBe(1);
  });

  it("falls back to the default tokenizer for locales ICU resolves no script for", async () => {
    // A well-formed tag ICU knows nothing about resolves to no script; a
    // malformed tag throws but its primary subtag parses; a tag whose primary
    // subtag is itself unparseable throws twice. None may break search.
    const doc = {
      content: "Authorization contract",
      description: "",
      locale: "en",
      route: "/x",
      title: "X",
    };

    const unknown = await buildOramaIndex([doc], "xx");
    const malformed = await buildOramaIndex([doc], "not a locale");
    const unparseable = await buildOramaIndex([doc], "€");

    const hits = await Promise.all([
      queryOramaIndex(unknown, "authorization", 5),
      queryOramaIndex(malformed, "authorization", 5),
      queryOramaIndex(unparseable, "authorization", 5),
    ]);

    expect(hits.map((found) => found.length)).toEqual([1, 1, 1]);
  });

  it("segments legacy POSIX and extlang locale tags by their language subtag", async () => {
    // `ja_JP.UTF-8`-style tags copied from environment config and extlang
    // forms like `zh-cmn-Hans` throw inside `Intl.Locale`, but the primary
    // language subtag still resolves the script — these sites segmented
    // before the script-based gate and must keep doing so.
    const ja = {
      content: "検索設定を変更します。",
      description: "",
      locale: "ja",
      route: "/ja",
      title: "X",
    };

    const zh = {
      content: "修改搜索设置。",
      description: "",
      locale: "zh",
      route: "/zh",
      title: "X",
    };

    const posix = await buildOramaIndex([ja], "ja_JP.UTF-8");
    expect(posix.tokenizer?.language).toBe("ja");
    const posixHits = await queryOramaIndex(posix, "検索", 5);
    expect(posixHits.length).toBe(1);
    const extlang = await buildOramaIndex([zh], "zh-cmn-Hans");
    expect(extlang.tokenizer?.language).toBe("zh");
    const extlangHits = await queryOramaIndex(extlang, "搜索", 5);
    expect(extlangHits.length).toBe(1);
  });

  it("keeps an explicit script subtag through a POSIX suffix", async () => {
    // `az_Cyrl.UTF-8` used to fall all the way back to `az`, which maximizes
    // to Latin: segmentation stayed off and Cyrillic content produced no
    // tokens. The mirror case, `sr_Latn.UTF-8`, maximized to Cyrillic and
    // segmented Latin text it didn't need to.
    const cyrillic = {
      content: "Ахтарыш көйләмәләрен үзгәртегез.",
      description: "",
      locale: "az",
      route: "/az",
      title: "X",
    };

    const azCyrl = await buildOramaIndex([cyrillic], "az_Cyrl.UTF-8");
    expect(azCyrl.tokenizer?.language).toBe("az");
    const hits = await queryOramaIndex(azCyrl, "көйләмәләрен", 5);
    expect(hits.length).toBe(1);
    // Latin script keeps the default tokenizer.
    const srLatn = await buildOramaIndex([cyrillic], "sr_Latn.UTF-8");
    expect(srLatn.tokenizer?.language).toBe("english");
  });

  it("bigrams Han-script languages beyond ja and zh, like Cantonese", async () => {
    // The writing system, not the language subtag, carries the compound
    // convention: `yue` maximizes to Hant and needs bigrams — and the strict
    // query pass — the same way `zh` does. The fragments page shares the
    // compound's parts but not its bigram windows, so the strict pass keeps
    // it out entirely.
    const fragments = {
      content: "資金 決済 法",
      description: "",
      locale: "yue",
      route: "/fragments",
      title: "X",
    };

    const compound = {
      content: "資金決済法の適用範囲",
      description: "",
      locale: "yue",
      route: "/compound",
      title: "X",
    };

    const db = await buildOramaIndex([fragments, compound], "yue");
    expect(db.tokenizer?.language).toBe("yue");
    const hits = await queryOramaIndex(db, "資金決済法", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/compound"]);
  });

  it("folds Latin diacritics on a segmented index, keeping marks elsewhere", async () => {
    // The default tokenizer folds café → cafe; the segmenting tokenizer
    // must not lose that on the Latin loanwords a non-Latin site mixes in.
    // Marks stay everywhere else — й is not и plus a mark to strip.
    const docs = [
      {
        content: "Встретимся в café",
        description: "",
        locale: "ru",
        route: "/cafe",
        title: "X",
      },
      {
        content: "йогурт на завтрак",
        description: "",
        locale: "ru",
        route: "/yogurt",
        title: "X",
      },
    ];

    const db = await buildOramaIndex(docs, "ru");
    const unaccented = await queryOramaIndex(db, "cafe", 5);
    expect(unaccented.map((doc) => doc.route)).toEqual(["/cafe"]);
    const accented = await queryOramaIndex(db, "café", 5);
    expect(accented.map((doc) => doc.route)).toEqual(["/cafe"]);
    const stripped = await queryOramaIndex(db, "иогурт", 5);
    expect(stripped.length).toBe(0);
    const spelled = await queryOramaIndex(db, "йогурт", 5);
    expect(spelled.map((doc) => doc.route)).toEqual(["/yogurt"]);
  });

  it("segments Chinese, Korean, and Thai content too", async () => {
    const cases = [
      { content: "修改搜索设置。", locale: "zh-Hans", term: "搜索" },
      { content: "검색 설정을 변경합니다.", locale: "ko", term: "설정" },
      { content: "เปลี่ยนการตั้งค่าการค้นหา", locale: "th", term: "ค้นหา" },
    ];

    const hits = await Promise.all(
      cases.map(async ({ content, locale, term }) => {
        const db = await buildOramaIndex(
          [{ content, description: "", locale, route: "/x", title: "X" }],
          locale
        );

        return await queryOramaIndex(db, term, 5);
      })
    );

    expect(hits.map((found) => found.length)).toEqual([1, 1, 1]);
  });

  // An English-default site with Japanese and Hindi translations, whose
  // scripts the default tokenizer reduces to zero tokens.
  const TRANSLATED_DOCS = [
    {
      content: "Install the CLI and run the dev server. GDPR applies.",
      description: "",
      locale: "en",
      route: "/start",
      title: "Getting started",
      version: "",
    },
    {
      content: "退会とポイントの扱いについて説明します。GDPRにも触れます。",
      description: "個人情報の取り扱い",
      locale: "ja",
      route: "/ja/start",
      title: "法務に相談するときの準備リスト",
      version: "",
    },
    {
      content: "退会とポイントの扱いについて説明します。",
      description: "",
      locale: "ja",
      route: "/v1/ja/start",
      title: "X",
      version: "v1",
    },
    {
      content: "एजेंट प्राधिकरण अनुबंध",
      description: "",
      locale: "hi",
      route: "/hi/start",
      title: "X",
      version: "",
    },
  ];

  it("indexes non-Latin translations on a Latin-default site with their own tokenizers", async () => {
    const db = await buildOramaIndex(TRANSLATED_DOCS, "en");
    // The Latin-script pages keep the default tokenizer.
    expect(db.tokenizer?.language).toBe("english");

    const routes = async (term: string, filters?: OramaQueryFilters) => {
      const hits = await queryOramaIndex(db, term, 5, filters);

      return hits.map((doc) => doc.route).toSorted();
    };

    // Scoped to one locale, as the search dialog asks...
    expect(await routes("ポイント", { locale: "ja", version: "" })).toEqual([
      "/ja/start",
    ]);
    expect(await routes("प्राधिकरण", { locale: "hi" })).toEqual(["/hi/start"]);
    expect(await routes("install", { locale: "en" })).toEqual(["/start"]);
    // ...and unscoped, as MCP search_docs and the assistant ask by default,
    // with the other filters still applied.
    expect(await routes("ポイント", { version: "" })).toEqual(["/ja/start"]);
    expect(await routes("ポイント")).toEqual(["/ja/start", "/v1/ja/start"]);
    expect(await routes("प्राधिकरण")).toEqual(["/hi/start"]);
    // A Latin term matches the English page and the translation quoting it.
    expect(await routes("gdpr", { version: "" })).toEqual([
      "/ja/start",
      "/start",
    ]);
  });

  it("keeps the strict bigram pass for a Japanese translation of a Latin-default site", async () => {
    // The fragments page shares the compound's parts but not its bigram
    // windows, so the strict pass keeps it out, scoped or not.
    const docs = [
      {
        content: "Payment services law",
        description: "",
        locale: "en",
        route: "/law",
        title: "X",
      },
      {
        content: "資金 決済 法",
        description: "",
        locale: "ja",
        route: "/ja/fragments",
        title: "X",
      },
      {
        content: "資金決済法の適用範囲",
        description: "",
        locale: "ja",
        route: "/ja/compound",
        title: "X",
      },
    ];

    const db = await buildOramaIndex(docs, "en");
    const scoped = await queryOramaIndex(db, "資金決済法", 5, { locale: "ja" });
    expect(scoped.map((doc) => doc.route)).toEqual(["/ja/compound"]);
    const unscoped = await queryOramaIndex(db, "資金決済法", 5);
    expect(unscoped.map((doc) => doc.route)).toEqual(["/ja/compound"]);
  });

  it("merges an unscoped query's matches across locales by boosted score", async () => {
    // The English page and its current Japanese translation.
    const pair = TRANSLATED_DOCS.slice(0, 2);

    const first = async (boosted: "en" | "ja") => {
      const db = await buildOramaIndex(
        pair.map((doc) =>
          doc.locale === boosted ? { ...doc, boost: 5 } : doc
        ),
        "en"
      );

      const hits = await queryOramaIndex(db, "gdpr", 1);

      return hits.map((doc) => doc.route);
    };

    expect(await first("en")).toEqual(["/start"]);
    expect(await first("ja")).toEqual(["/ja/start"]);
  });

  // A hub page naming every law shallowly, plus the pages each law belongs to.
  // Segmenting alone cuts 資金決済法 into 資金 / 決済 / 法, and the hub carries
  // more of those fragments than any single page — the ranking this guards.
  const COMPOUND_DOCS = [
    {
      content: "資金決済法、景品表示法、下請法などの一覧。出会い系の話題も。",
      description: "扱う法令の一覧",
      locale: "ja",
      route: "/index",
      title: "法令ハブ",
    },
    {
      content: "前払式支払手段は資金決済法の対象です。",
      description: "",
      locale: "ja",
      route: "/money",
      title: "ポイント発行",
    },
    {
      content: "景品の上限は景品表示法で決まります。",
      description: "",
      locale: "ja",
      route: "/prize",
      title: "懸賞キャンペーン",
    },
    {
      content: "出会い系サイト規制法の届出が必要です。",
      description: "",
      locale: "ja",
      route: "/matching",
      title: "マッチングサービス",
    },
  ];

  it("ranks a compound term's own page above one that only shares its parts", async () => {
    const db = await buildOramaIndex(COMPOUND_DOCS, "ja");

    const routes = async (term: string) => {
      const hits = await queryOramaIndex(db, term, 5);

      return hits.map((doc) => doc.route);
    };

    const [money, prize, subcontract] = await Promise.all([
      routes("資金決済法"),
      routes("景品表示法"),
      routes("下請法"),
    ]);

    // The hub mentions the law, but the page about it comes first...
    expect(money[0]).toBe("/money");
    expect(prize[0]).toBe("/prize");
    // ...and a term no page elaborates on stops at the one naming it, instead
    // of reaching every page through a fragment as common as 法.
    expect(subcontract).toEqual(["/index"]);
  });

  it("keeps a term written with okurigana off pages sharing only its tail", async () => {
    const db = await buildOramaIndex(COMPOUND_DOCS, "ja");
    // 出会い系 segments to 出会い / 系; without bigrams 系 alone would pull in
    // any page using it as a suffix.
    const hits = await queryOramaIndex(db, "出会い系サイト規制法", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/matching"]);
  });

  it("pairs ideographs from outside the basic plane without splitting them", async () => {
    // 𠮟 (U+20B9F) is a surrogate pair: cutting windows by code unit would
    // index half of it. It is the 常用漢字表 form of しかる, not a curiosity.
    const db = await buildOramaIndex(
      [
        {
          content: "𠮟責は懲戒処分にあたります。",
          description: "",
          locale: "ja",
          route: "/scold",
          title: "懲戒",
        },
        {
          content: "責任の所在を明確にします。",
          description: "",
          locale: "ja",
          route: "/other",
          title: "責任",
        },
      ],
      "ja"
    );

    const hits = await queryOramaIndex(db, "𠮟責", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/scold"]);
  });

  it("keeps punctuation out of the terms a word-like segment yields", async () => {
    // UAX #29 keeps connector punctuation, mid-number punctuation and format
    // characters inside a word, so these each arrive as one word-like segment.
    // Indexed verbatim they are reachable only by retyping the punctuation.
    const db = await buildOramaIndex(
      [
        {
          content: "スネーク_ケースで書きます。残高1,000万円まで。",
          description: "",
          locale: "ja",
          route: "/naming",
          title: "命名と上限",
        },
        {
          content: "robots.txt も更新します。",
          description: "",
          locale: "ja",
          route: "/crawl",
          title: "クロール設定",
        },
      ],
      "ja"
    );

    const routes = async (term: string) => {
      const hits = await queryOramaIndex(db, term, 5);

      return hits.map((doc) => doc.route);
    };

    const [tail, latin, whole] = await Promise.all([
      // ケース bigrams to ケー / ース, neither of which prefix-matches the
      // segment スネーク_ケース the connector held together.
      routes("ケース"),
      routes("txt"),
      // The joined form still matches, so nothing that worked stops working.
      routes("スネーク_ケース"),
    ]);

    expect(tail).toEqual(["/naming"]);
    expect(latin).toEqual(["/crawl"]);
    expect(whole).toEqual(["/naming"]);
  });

  it("indexes no term for a segment that is only a symbol", async () => {
    // Some symbols are word-like on their own (U+00B8 here), and a whole
    // segment failing the script test used to be added as a term as it stood.
    const db = await buildOramaIndex(
      [
        {
          content: "データ¸サーバの設定。",
          description: "",
          locale: "ja",
          route: "/x",
          title: "設定",
        },
      ],
      "ja"
    );

    expect(await queryOramaIndex(db, "¸", 5)).toEqual([]);
    const kana = await queryOramaIndex(db, "データ", 5);
    expect(kana.length).toBe(1);
  });

  it("ends a bigram run at a format character kept inside a word", async () => {
    // U+200D is a Format character, which UAX #29 attaches to the preceding
    // word, so 資金 arrives as one word-like segment with the joiner still on
    // its tail. The joiner ends the run the way visible punctuation between
    // segments would; bridged, the bigram 金決 would claim the characters
    // were adjacent when the author separated them.
    const db = await buildOramaIndex(
      [
        {
          content: "資金\u200D決済法の話です。",
          description: "",
          locale: "ja",
          route: "/joined",
          title: "資金",
        },
      ],
      "ja"
    );

    expect(await queryOramaIndex(db, "金決", 5)).toEqual([]);
    const front = await queryOramaIndex(db, "資金", 5);
    expect(front.map((doc) => doc.route)).toEqual(["/joined"]);
  });

  it("keeps Thai combining marks inside the terms", async () => {
    // Thai writes vowels and tones as combining marks. Treated as punctuation
    // they leave consonant skeletons, and เสื้อ (shirt) and เสือ (tiger)
    // collapse to the same fragments — the tiger page answers the shirt query.
    const db = await buildOramaIndex(
      [
        {
          content: "เสื้อสีแดงราคาถูก",
          description: "",
          locale: "th",
          route: "/shirt",
          title: "เสื้อ",
        },
        {
          content: "เสือในป่าลึก",
          description: "",
          locale: "th",
          route: "/tiger",
          title: "เสือ",
        },
      ],
      "th"
    );

    const hits = await queryOramaIndex(db, "เสื้อ", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/shirt"]);
  });

  it("indexes decomposed kana with its voicing intact", async () => {
    // NFD text spells パ as ハ plus a combining voicing mark. Dropping the
    // mark indexes the bare kana — conflating パス with ハス — and no bigram
    // spans the mark, so the composed query stops reaching the page.
    const db = await buildOramaIndex(
      [
        {
          content: "パスワードを設定します。".normalize("NFD"),
          description: "",
          locale: "ja",
          route: "/password",
          title: "設定",
        },
        {
          content: "ハスの花が咲きました。",
          description: "",
          locale: "ja",
          route: "/lotus",
          title: "花",
        },
      ],
      "ja"
    );

    const hits = await queryOramaIndex(db, "パスワード", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/password"]);
  });

  it("keeps mid-number punctuation inside one term", async () => {
    // Split on the dots, 1.0.3 becomes the bag {1, 0, 3}, and any page where
    // those digits co-occur satisfies the strict all-tokens pass.
    const db = await buildOramaIndex(
      [
        {
          content: "バージョン1.0.3を公開しました。",
          description: "",
          locale: "ja",
          route: "/release",
          title: "リリースノート",
        },
        {
          content: "第1章、第0節、第3項を参照。",
          description: "",
          locale: "ja",
          route: "/chapters",
          title: "構成",
        },
      ],
      "ja"
    );

    const hits = await queryOramaIndex(db, "1.0.3", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/release"]);
  });

  it("keeps a word-internal apostrophe inside the term", async () => {
    // The default tokenizer holds don't together, so English text on a
    // segmented-locale index should tokenize the same way; split, the stray
    // one-letter t prefix-matches every t-word on the index.
    const db = await buildOramaIndex(
      [
        {
          content: "Don't restart the server.",
          description: "",
          locale: "en",
          route: "/dont",
          title: "Restarting",
        },
        {
          content: "The temperature table of contents.",
          description: "",
          locale: "en",
          route: "/temperature",
          title: "Temperature",
        },
      ],
      "ko"
    );

    const hits = await queryOramaIndex(db, "don't", 5);
    expect(hits.map((doc) => doc.route)).toEqual(["/dont"]);
  });

  it("leaves Han content alone on an index that is not bigrammed", async () => {
    // Korean and Thai indexes keep segmented words throughout, so the query
    // side's loose matching stays consistent with how they were indexed.
    const docs = [
      {
        content: "검색 설정. 資金決済法 관련.",
        description: "",
        locale: "ko",
        route: "/ko",
        title: "설정",
      },
    ];

    const db = await buildOramaIndex(docs, "ko");
    const korean = await queryOramaIndex(db, "설정", 5);
    expect(korean.length).toBe(1);
    // Segmented whole, so a fragment of the compound matches it as before.
    const fragment = await queryOramaIndex(db, "資金", 5);
    expect(fragment.length).toBe(1);
  });

  it("matches a lone character through the bigrams it opens", async () => {
    const db = await buildOramaIndex(COMPOUND_DOCS, "ja");
    // Mid-composition input is one character long, so it is queried as itself
    // and Orama prefix-matches the bigrams it opens — 法の, 法で, 法な here.
    const hits = await queryOramaIndex(db, "法", 5);
    expect(hits.length).toBeGreaterThan(0);

    // A page where the character only closes a run is out of reach: 法 sits in
    // 示法, which the query does not prefix-match. That is the cost of dropping
    // fragment tokens, shared with Lucene's CJK analyzer.
    const runFinal = await buildOramaIndex(
      [
        {
          content: "景品表示法。",
          description: "",
          locale: "ja",
          route: "/closing",
          title: "余白",
        },
      ],
      "ja"
    );

    expect(await queryOramaIndex(runFinal, "法", 5)).toEqual([]);
  });

  it("falls back to any-token matching when no page carries the whole term", async () => {
    const db = await buildOramaIndex(COMPOUND_DOCS, "ja");

    // Nothing states this in full, so the strict pass finds nothing — a
    // sentence-like query still returns its closest pages rather than none.
    const hits = await queryOramaIndex(
      db,
      "資金決済法の前払式支払手段について",
      5
    );

    expect(hits.length).toBeGreaterThan(0);
  });

  it("leaves Latin, Hangul and Thai terms whole", async () => {
    const db = await buildOramaIndex(JA_DOCS, "ja");
    const install = await queryOramaIndex(db, "install", 5);
    expect(install.length).toBe(1);
    // Bigramming Latin would index "se", "er", "rv"… so an interior window of
    // "server" would match. Orama matches tokens by prefix, so the window has
    // to be one no indexed word starts with.
    expect(await queryOramaIndex(db, "rv", 5)).toEqual([]);

    // Hangul and Thai keep their segmented words, so a whole word still hits.
    const spaced = [
      { content: "검색 설정을 변경합니다.", locale: "ko", term: "설정" },
      { content: "เปลี่ยนการตั้งค่าการค้นหา", locale: "th", term: "ค้นหา" },
    ];

    const found = await Promise.all(
      spaced.map(async ({ content, locale, term }) => {
        const other = await buildOramaIndex(
          [{ content, description: "", locale, route: "/x", title: "X" }],
          locale
        );

        return await queryOramaIndex(other, term, 5);
      })
    );

    expect(found.map((hits) => hits.length)).toEqual([1, 1]);
  });

  it("falls back to the default tokenizer when Intl.Segmenter is unavailable", async () => {
    // Simulate a runtime without Intl.Segmenter (e.g. Firefox before 125).
    // SAFETY: widens Segmenter to optional so the test can unset it for the
    // duration of this test; the finally block restores the original value.
    const intl = Intl as { Segmenter?: typeof Intl.Segmenter };
    const original = intl.Segmenter;
    intl.Segmenter = undefined;

    try {
      const db = await buildOramaIndex(JA_DOCS, "ja");
      // Degrades to today's behavior (no CJK matches) instead of throwing.
      expect(await queryOramaIndex(db, "ポイント", 5)).toEqual([]);
      const install = await queryOramaIndex(db, "install", 5);
      expect(install.length).toBe(1);
    } finally {
      intl.Segmenter = original;
    }
  });
});

describe("discovery documents", () => {
  const input = {
    base: "",
    name: "Test Docs",
    route: "/mcp",
    site: "https://docs.example.com",
    version: "0.0.0",
  };

  it("advertises the absolute server URL", () => {
    // SAFETY: buildMcpDiscovery returns Record<string, unknown>, but always
    // builds a document with a one-entry `servers` list of `{ url }` objects.
    const discovery = buildMcpDiscovery(input) as {
      servers: { url: string }[];
    };

    expect(discovery.servers[0]?.url).toBe("https://docs.example.com/mcp");
  });

  it("keeps a subpath site's base path in the server URL", () => {
    // new URL("/mcp", "https://acme.com/docs") drops the base; concatenation
    // must keep it, matching how llms.txt builds page URLs.
    // SAFETY: buildMcpDiscovery returns Record<string, unknown>, but always
    // builds a document with a one-entry `servers` list of `{ url }` objects.
    const discovery = buildMcpDiscovery({
      ...input,
      site: "https://acme.com/docs",
    }) as { servers: { url: string }[] };

    expect(discovery.servers[0]?.url).toBe("https://acme.com/docs/mcp");
  });

  it("lists the tool set in the server card", () => {
    // SAFETY: buildMcpServerCard returns Record<string, unknown>, but always
    // maps MCP_TOOLS into a `tools` list of `{ name }` objects.
    const card = buildMcpServerCard(input) as { tools: { name: string }[] };
    expect(card.tools.map((tool) => tool.name).toSorted()).toEqual(
      MCP_TOOLS.map((tool) => tool.name).toSorted()
    );
  });

  it("emits the SEP-2127 Server Card core with a reverse-DNS name", () => {
    const card = buildMcpServerCard(input);
    expect(card.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
    );
    expect(card.name).toBe("com.example.docs/test-docs");
    expect(card.title).toBe("Test Docs");
    expect(card.version).toBe("0.0.0");
    expect(card.websiteUrl).toBe("https://docs.example.com");
    // The schema requires remote URLs to be absolute, so `remotes` appears
    // exactly when a site makes that possible.
    expect(card.remotes).toEqual([
      { type: "streamable-http", url: "https://docs.example.com/mcp" },
    ]);
    // SAFETY: the card builder always derives `description` from strings.
    const { description } = card as { description: string };
    expect(description.length).toBeLessThanOrEqual(100);
  });

  it("carries initialize-shaped compat fields for older scanners", () => {
    const card = buildMcpServerCard(input);
    expect(card.serverInfo).toEqual({ name: "Test Docs", version: "0.0.0" });
    expect(card.capabilities).toEqual({
      resources: { listChanged: false, subscribe: false },
      tools: { listChanged: false },
    });
    expect(card.transports).toEqual([
      { endpoint: "https://docs.example.com/mcp", type: "streamable-http" },
    ]);
  });

  it("omits remotes and namespaces under localhost without a site", () => {
    const card = buildMcpServerCard({ ...input, site: null });
    expect(card.name).toBe("localhost/test-docs");
    expect(card.remotes).toBeUndefined();
    expect(card.websiteUrl).toBeUndefined();
    // A malformed site keeps the local namespace rather than throwing.
    expect(buildMcpServerCard({ ...input, site: "not a url" }).name).toBe(
      "localhost/test-docs"
    );
  });

  it("keeps the reverse-DNS name inside the schema's ASCII pattern", () => {
    // The server-card schema constrains `name` to ASCII; the route slugifier
    // keeps Unicode letters, so the card must not reuse it. Accented names
    // transliterate rather than losing the letter.
    expect(buildMcpServerCard({ ...input, name: "Café Docs" }).name).toBe(
      "com.example.docs/cafe-docs"
    );
    // An entirely non-ASCII name falls back to `docs` instead of publishing a
    // schema-invalid identifier.
    expect(buildMcpServerCard({ ...input, name: "ドキュメント" }).name).toBe(
      "com.example.docs/docs"
    );
  });

  it("caps card text at the schema's 100-character limit", () => {
    const card = buildMcpServerCard({ ...input, name: "N".repeat(120) });

    // SAFETY: the card builder always derives `description` and `title` from
    // strings.
    const { description, title } = card as {
      description: string;
      title: string;
    };

    expect(description.length).toBe(100);
    expect(title.length).toBe(100);
    expect(description.endsWith("…")).toBe(true);
  });

  it("falls back to a relative URL without a site", () => {
    // SAFETY: buildMcpDiscovery returns Record<string, unknown>, but always
    // builds a document with a one-entry `servers` list of `{ url }` objects.
    const discovery = buildMcpDiscovery({ ...input, site: null }) as {
      servers: { url: string }[];
    };

    expect(discovery.servers[0]?.url).toBe("/mcp");
  });

  it("layers deployment.base under the advertised URL", () => {
    // The endpoint is a generated Astro page, served under the base.
    // SAFETY: buildMcpDiscovery returns Record<string, unknown>, but always
    // builds a document with a one-entry `servers` list of `{ url }` objects.
    const discovery = buildMcpDiscovery({ ...input, base: "/sub" }) as {
      servers: { url: string }[];
    };

    expect(discovery.servers[0]?.url).toBe("https://docs.example.com/sub/mcp");

    // SAFETY: without a site, the card builder always emits a string `url`.
    const card = buildMcpServerCard({
      ...input,
      base: "/sub",
      site: null,
    }) as { url: string };

    expect(card.url).toBe("/sub/mcp");
  });
});

describe("unknown tool", () => {
  it("answers an unregistered tool name with Invalid params", async () => {
    const body = await rpc("tools/call", { name: "bogus_tool" });
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32_602);
    expect(body.error?.message).toContain("Unknown tool: bogus_tool");
  });
});

describe("normalizeRoute", () => {
  it("treats a string that only looks like a URL as a path", () => {
    // An unclosed IPv6 host fails URL parsing, so the input stays a path.
    expect(normalizeRoute("https://[::1/guides", DATA)).toBe(
      "/https://[::1/guides"
    );
  });

  it("compares a malformed percent sequence as written", () => {
    expect(normalizeRoute("/guides/100%", DATA)).toBe("/guides/100%");
    // A well-formed sequence still decodes.
    expect(normalizeRoute("/guides/caf%C3%A9", DATA)).toBe("/guides/café");
  });
});

/** A navigation tree told apart by its one tab's label. */
const navWith = (label: string): Navigation => ({
  ...DATA.navigation,
  tabs: [{ label, path: "/v1.0/guides/install" }],
});

/** {@link DATA} with one archived version holding `byLocale`'s trees. */
const versioned = (byLocale: Record<string, Navigation>): McpData => ({
  ...DATA,
  archivedVersions: ["v1.0"],
  defaultLocale: "en",
  navigationByVersion: { "v1.0": byLocale },
});

describe("getNavigation on a versioned snapshot", () => {
  it("falls back to any tree the version has when neither the locale nor the default does", () => {
    const french = navWith("Guides (fr)");
    expect(
      getNavigation(versioned({ fr: french }), {
        locale: "de",
        version: "v1.0",
      })
    ).toEqual({ navigation: french });
  });

  it("serves the current tree for a version with no trees", () => {
    expect(getNavigation(versioned({}), { version: "v1.0" })).toEqual({
      navigation: DATA.navigation,
    });
  });
});

const scanDirs: string[] = [];

const scanFixture = async (
  files: Record<string, string>
): Promise<BlumeProject> => {
  const root = await mkdtemp(join(tmpdir(), "blume-mcp-"));
  scanDirs.push(root);
  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    })
  );

  return await scanProject(root);
};

afterAll(async () => {
  await Promise.all(
    scanDirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("buildMcpData", () => {
  it("carries declared facet values onto routes and search documents", async () => {
    const project = await scanFixture({
      "blume.config.ts": `const str = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) =>
      typeof value === "string"
        ? { value }
        : { issues: [{ message: "must be a string" }] },
  },
};
export default { content: { types: { rfc: { facets: ["status"], frontmatter: { status: str } } } } };`,
      "docs/guide.md": "---\ntitle: Guide\n---\n# Guide\n\nPlain doc.\n",
      "docs/rfc.md":
        "---\ntitle: RFC 1\ntype: rfc\nstatus: enforced\n---\n# RFC 1\n\nBody.\n",
    });

    const data = await buildMcpData(project);

    const rfcRoute = data.routes.find((route) => route.route === "/rfc");
    expect(rfcRoute?.facets).toStrictEqual({ status: "enforced" });
    const rfcDoc = data.documents.find((doc) => doc.route === "/rfc");
    expect(rfcDoc?.facets).toStrictEqual({ status: "enforced" });
    // Pages without declared facets omit the field entirely.
    const guide = data.routes.find((route) => route.route === "/guide");
    expect(guide && "facets" in guide).toBe(false);
  });

  it("builds a snapshot, honoring config and filtering hidden routes", async () => {
    const project = await scanFixture({
      "blume.config.ts":
        'export default { agents: { mcp: { enabled: true, instructions: "Be concise.", name: "Custom MCP" } }, deployment: { base: "sub/", site: "https://docs.example.com" }, title: "Project Title" };',
      "docs/guides/install.md":
        '---\ntitle: Installation\ndescription: How to install\n---\n# Installation\n\nInstall it now.\n\n<Callout type="tip">Use bun.</Callout>\n',
      "docs/index.md":
        "---\ntitle: Home\ndescription: The home page\n---\n# Home\n\nWelcome to the docs.\n",
      "docs/secret.md":
        "---\ntitle: Secret\nsidebar:\n  hidden: true\n---\n# Secret\n\nHidden content.\n",
      "docs/vis.md":
        '---\ntitle: Vis\n---\n# Vis\n\n<Visibility for="web">\nWebonly body.\n</Visibility>\n\n<Visibility for="agents">\nAgentonly body.\n</Visibility>\n',
    });

    const data = await buildMcpData(project);

    // Config-derived metadata: explicit mcp.name/instructions/site win.
    expect(data.name).toBe("Custom MCP");
    expect(data.instructions).toBe("Be concise.");
    expect(data.site).toBe("https://docs.example.com");
    // `deployment.base` is normalized for layering onto base-less routes.
    expect(data.base).toBe("/sub");
    expect(data.version).toBeTypeOf("string");
    expect(data.version).toBe(project.manifest.blumeVersion);

    // Navigation is passed through from the graph verbatim.
    expect(data.navigation).toBe(project.graph.navigation);

    // Hidden routes are excluded from the route list and search documents.
    const routePaths = data.routes.map((route) => route.route).toSorted();
    expect(routePaths).toStrictEqual(["/", "/guides/install", "/vis"]);
    expect(routePaths).not.toContain("/secret");

    // Route entries carry the page description and a normalized lastModified.
    const install = data.routes.find(
      (route) => route.route === "/guides/install"
    );

    expect(install).toMatchObject({
      contentType: "doc",
      description: "How to install",
      indexable: true,
      lastModified: null,
      title: "Installation",
    });

    // Documents are mapped down to the MCP fields and skip hidden pages.
    const doc = data.documents.find(
      (entry) => entry.route === "/guides/install"
    );

    expect(doc).toBeDefined();
    expect(Object.keys(doc ?? {}).toSorted()).toStrictEqual([
      "content",
      "contentType",
      "description",
      "locale",
      "route",
      "title",
      "version",
    ]);
    expect(doc?.contentType).toBe("doc");
    expect(doc?.title).toBe("Installation");
    expect(data.documents.some((entry) => entry.route === "/secret")).toBe(
      false
    );

    // `pages` maps every route (hidden included) to its raw source Markdown,
    // with components downleveled for agents.
    expect(data.pages["/guides/install"]).toContain("# Installation");
    expect(data.pages["/guides/install"]).toContain("title: Installation");
    expect(data.pages["/guides/install"]).toContain("> **Tip**\n>\n> Use bun.");
    expect(data.pages["/guides/install"]).not.toContain("<Callout");
    expect(data.pages["/secret"]).toContain("Hidden content.");

    // Documents are agent-facing: `<Visibility>` resolves like `get_page`
    // (web-only content dropped, agents-only content kept, tags unwrapped).
    const vis = data.documents.find((entry) => entry.route === "/vis");
    expect(vis?.content).toContain("Agentonly body.");
    expect(vis?.content).not.toContain("Webonly body.");
  });

  it("falls back to config.title for the name and null for the site", async () => {
    const project = await scanFixture({
      "blume.config.ts": 'export default { title: "Fallback Title" };',
      "docs/index.md": "---\ntitle: Home\n---\n# Home\n\nHi.\n",
    });

    const data = await buildMcpData(project);

    expect(data.name).toBe("Fallback Title");
    expect(data.instructions).toBeUndefined();
    expect(data.site).toBeNull();
    expect(data.base).toBe("");
    // Without i18n there is no default locale to derive a tokenizer from.
    expect(data.defaultLocale).toBeUndefined();
  });

  it("leaves i18n fallback copies out of the route list, not out of pages", async () => {
    const project = await scanFixture({
      "blume.config.ts":
        'export default { i18n: { defaultLocale: "en", locales: [{ code: "en", label: "English" }, { code: "fr", label: "Français" }] }, title: "Docs" };',
      "docs/fr/index.md": "---\ntitle: Accueil\n---\n# Accueil\n\nBonjour.\n",
      "docs/guide.md": "---\ntitle: Guide\n---\n# Guide\n\nEnglish only.\n",
      "docs/index.md": "---\ntitle: Home\n---\n# Home\n\nHi.\n",
    });

    const data = await buildMcpData(project);

    const routePaths = data.routes.map((route) => route.route).toSorted();
    expect(routePaths).toStrictEqual(["/", "/fr", "/guide"]);
    // The fallback URL still serves its (fallback-locale) Markdown.
    expect(data.pages["/fr/guide"]).toContain("English only.");
  });

  it("carries i18n.defaultLocale so search_docs can pick a tokenizer", async () => {
    const project = await scanFixture({
      "blume.config.ts":
        'export default { i18n: { defaultLocale: "ja", locales: [{ code: "ja", label: "日本語" }] }, title: "Docs" };',
      "docs/index.md": "---\ntitle: ホーム\n---\n# ホーム\n\nようこそ。\n",
    });

    const data = await buildMcpData(project);
    expect(data.defaultLocale).toBe("ja");
  });
});

/** The `instructions` a server built from `data` answers `initialize` with. */
const initialize = async (data: McpData): Promise<string | undefined> => {
  const response = await createMcpFetchHandler(data)(
    new Request("https://docs.example.com/mcp", {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "probe", version: "0" },
          protocolVersion: "2025-03-26",
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      method: "POST",
    })
  );

  const body: { result?: { instructions?: string } } = await response.json();

  return body.result?.instructions;
};

describe("MCP resources", () => {
  it("advertises the resources capability on initialize", async () => {
    const response = await handler(
      new Request("https://docs.example.com/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "probe", version: "0" },
            protocolVersion: "2025-03-26",
          },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );

    const body: {
      result?: { capabilities?: { resources?: object; tools?: object } };
    } = await response.json();

    expect(Object.keys(body.result?.capabilities ?? {}).toSorted()).toEqual([
      "resources",
      "tools",
    ]);
  });

  it("hands the configured instructions to the client on initialize", async () => {
    expect(await initialize({ ...DATA, instructions: "Be concise." })).toBe(
      "Be concise."
    );
    expect(await initialize(DATA)).toBeUndefined();
  });

  it("lists one text/markdown resource per page at its served URL", async () => {
    const body = await rpc("resources/list");
    expect(body.result?.resources).toEqual([
      {
        description: "How to install Blume",
        mimeType: "text/markdown",
        name: "Installation",
        title: "Installation",
        uri: "https://docs.example.com/guides/install",
      },
      {
        description: "Configuration reference",
        mimeType: "text/markdown",
        name: "Configuration",
        title: "Configuration",
        uri: "https://docs.example.com/guides/config",
      },
    ]);
  });

  it("reads a resource by its listed URI", async () => {
    const body = await rpc("resources/read", {
      uri: "https://docs.example.com/guides/install",
    });

    expect(body.result?.contents).toEqual([
      {
        mimeType: "text/markdown",
        text: "---\ntitle: Installation\n---\n# Installation\n\nInstall it.",
        uri: "https://docs.example.com/guides/install",
      },
    ]);
  });

  it("accepts a bare route or a .md mirror URL as the URI", async () => {
    for (const uri of [
      "/guides/config",
      "https://docs.example.com/guides/config.md",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential reads keep the assertions readable
      const body = await rpc("resources/read", { uri });
      expect(body.result?.contents?.[0]?.text).toContain("# Configuration");
      expect(body.result?.contents?.[0]?.uri).toBe(uri);
    }
  });

  it("answers an unknown URI with the spec's resource-not-found code", async () => {
    const body = await rpc("resources/read", {
      uri: "https://docs.example.com/nope",
    });

    expect(body.error?.code).toBe(-32_002);
    expect(body.error?.message).toContain(
      'No page found at "https://docs.example.com/nope"'
    );
    expect(body.error?.message).toContain("resources/list");
  });

  it("falls back to blume: URIs when no site is configured", async () => {
    const local = createMcpFetchHandler({ ...DATA, base: "/docs", site: null });

    const call = async (method: string, params?: ResourceParams) => {
      const response = await local(
        new Request("http://localhost/mcp", {
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          method: "POST",
        })
      );

      const body: RpcBody = await response.json();

      return body;
    };

    const listed = await call("resources/list");
    expect(listed.result?.resources?.map((resource) => resource.uri)).toEqual([
      "blume:/docs/guides/install",
      "blume:/docs/guides/config",
    ]);

    // The based route round-trips: the scheme comes off, then the base.
    const read = await call("resources/read", {
      uri: "blume:/docs/guides/install",
    });

    expect(read.result?.contents?.[0]?.text).toContain("# Installation");
    expect(read.result?.contents?.[0]?.uri).toBe("blume:/docs/guides/install");
  });

  it("omits description from a resource whose page has none", async () => {
    const bare = createMcpFetchHandler({
      ...DATA,
      routes: DATA.routes
        .slice(0, 1)
        .map((route) => ({ ...route, description: undefined })),
    });

    const response = await bare(
      new Request("https://docs.example.com/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "resources/list",
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      })
    );

    const body: RpcBody = await response.json();
    expect(body.result?.resources?.[0]).toEqual({
      mimeType: "text/markdown",
      name: "Installation",
      title: "Installation",
      uri: "https://docs.example.com/guides/install",
    });
  });
});
