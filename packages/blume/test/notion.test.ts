import { afterAll, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

import { join } from "pathe";

import {
  parseYouTubeId,
  youtubeEmbedUrl,
} from "../src/components/content/youtube.ts";
import { blumeConfigSchema } from "../src/core/schema.ts";
import { notionSource } from "../src/core/sources/notion.ts";
import type { NotionClientLike } from "../src/core/sources/notion.ts";
import { resolveSources } from "../src/core/sources/resolve.ts";
import type { SourceContext, SourceEntry } from "../src/core/sources/types.ts";
import type { ProjectContext } from "../src/core/types.ts";
import { notion } from "../src/sources/notion.ts";
import { withEnv } from "./cms-fixtures.ts";
import { renderMdx } from "./mdx-render.ts";

const dirs: string[] = [];

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "blume-notion-"));
  dirs.push(dir);

  return dir;
};

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { force: true, recursive: true })));
});

const rich = (plainText: string, annotations?: Record<string, boolean>) => ({
  annotations,
  plain_text: plainText,
});

type RichTextFixture = ReturnType<typeof rich>;

/** The property shapes these fixtures store, structurally within the SDK's. */
interface PropertyFixture {
  type: string;
  number?: number;
  rich_text?: RichTextFixture[];
  status?: { name: string };
  title?: RichTextFixture[];
}

const PAGE = {
  id: "page1",
  last_edited_time: "2024-05-01T00:00:00Z",
  properties: {
    Description: { rich_text: [rich("A short intro")], type: "rich_text" },
    Name: { title: [rich("Hello World")], type: "title" },
    Order: { number: 2, type: "number" },
    Status: { status: { name: "Published" }, type: "status" },
  },
};

const BLOCKS = {
  callout1: [
    {
      id: "c-p",
      paragraph: { rich_text: [rich("be careful")] },
      type: "paragraph",
    },
  ],
  col1: [
    { id: "l-p", paragraph: { rich_text: [rich("left")] }, type: "paragraph" },
  ],
  col2: [
    { id: "r-p", paragraph: { rich_text: [rich("right")] }, type: "paragraph" },
  ],
  collist1: [
    { has_children: true, id: "col1", type: "column" },
    { has_children: true, id: "col2", type: "column" },
  ],
  "li-empty": [],
  li1: [
    {
      bulleted_list_item: { rich_text: [rich("child item")] },
      id: "li2",
      type: "bulleted_list_item",
    },
  ],
  page1: [
    { heading_2: { rich_text: [rich("Title")] }, id: "h1", type: "heading_2" },
    {
      bulleted_list_item: { rich_text: [rich("parent item")] },
      has_children: true,
      id: "li1",
      type: "bulleted_list_item",
    },
    {
      bulleted_list_item: { rich_text: [rich("lonely item")] },
      // has_children with an empty children list: the item renders alone.
      has_children: true,
      id: "li-empty",
      type: "bulleted_list_item",
    },
    {
      has_children: true,
      id: "pk",
      paragraph: { rich_text: [rich("intro paragraph")] },
      type: "paragraph",
    },
    {
      id: "p1",
      paragraph: { rich_text: [rich("Body "), rich("bold", { bold: true })] },
      type: "paragraph",
    },
    {
      callout: { rich_text: [rich("Note")] },
      has_children: true,
      id: "callout1",
      type: "callout",
    },
    {
      has_children: true,
      id: "toggle1",
      toggle: { rich_text: [rich("More")] },
      type: "toggle",
    },
    {
      column_list: {},
      has_children: true,
      id: "collist1",
      type: "column_list",
    },
    {
      code: { language: "ts", rich_text: [rich("const x = 1")] },
      id: "code1",
      type: "code",
    },
    {
      id: "img1",
      image: {
        caption: [rich("Pic")],
        file: { url: "https://notion.so/signed/pic.png" },
      },
      type: "image",
    },
  ],
  pk: [
    {
      id: "pk-child",
      paragraph: { rich_text: [rich("indented detail")] },
      type: "paragraph",
    },
  ],
  toggle1: [
    {
      id: "t-p",
      paragraph: { rich_text: [rich("hidden")] },
      type: "paragraph",
    },
  ],
};

// Keyed by parent block id, like the Notion children API; the Map allows
// arbitrary string lookups without widening the fixture's inferred shape.
const blockLists = new Map(Object.entries(BLOCKS));

// v5 reads a database's rows through its data source: `databases.retrieve`
// names it, `dataSources.query` pages it.
const databases: NotionClientLike["databases"] = {
  retrieve: () =>
    Promise.resolve({ data_sources: [{ id: "ds1", name: "Handbook" }] }),
};

type BlockList = Awaited<
  ReturnType<NotionClientLike["blocks"]["children"]["list"]>
>["results"];

type PageList = Awaited<
  ReturnType<NotionClientLike["dataSources"]["query"]>
>["results"];

/** A client serving one database whose pages hold the given block trees. */
const clientFor = (
  lists: Map<string, BlockList>,
  pages: PageList
): NotionClientLike => ({
  blocks: {
    children: {
      list: ({ block_id }: { block_id: string }) =>
        Promise.resolve({
          has_more: false,
          next_cursor: null,
          results: lists.get(block_id) ?? [],
        }),
    },
  },
  dataSources: {
    query: () =>
      Promise.resolve({
        has_more: false,
        next_cursor: null,
        results: pages,
      }),
  },
  databases,
});

const client = (): NotionClientLike => clientFor(blockLists, [PAGE]);

// `typeof fetch` carries the `preconnect` namespace member, so the stub borrows
// it from the real fetch; the source only ever calls the function itself.
const fetchImpl: typeof fetch = Object.assign(
  () => Promise.resolve(new Response(new ArrayBuffer(8))),
  fetch
);

const ctxFor = async (): Promise<SourceContext> => {
  const dir = await tempDir();

  return {
    assetsBaseUrl: "/blume-assets/handbook",
    assetsDir: join(dir, "assets"),
    cacheDir: join(dir, "cache"),
    mode: "build",
    projectRoot: dir,
  };
};

describe("notionSource", () => {
  it("maps a database page to a staged MDX entry with frontmatter", async () => {
    const source = notionSource(
      { client: client(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry?.ref).toBe("hello-world.mdx");
    expect(entry?.data).toStrictEqual({
      description: "A short intro",
      sidebar: { order: 2 },
      title: "Hello World",
    });
    expect(entry?.lastModified).toBe("2024-05-01T00:00:00Z");
  });

  it("keeps literal braces, tags, and marks from reaching the MDX as syntax", async () => {
    const page = {
      ...PAGE,
      id: "esc",
      properties: {
        ...PAGE.properties,
        Name: {
          title: [rich("Use "), rich("{x}", { bold: true })],
          type: "title",
        },
      },
    };

    const lists = new Map<string, BlockList>([
      [
        "esc",
        [
          {
            id: "p",
            paragraph: {
              rich_text: [
                rich("Set {x} or <b>tags</b> "),
                {
                  ...rich("the docs", { italic: true }),
                  href: "https://x.dev/a b",
                },
                rich(" and "),
                rich("a`b", { code: true }),
              ],
            },
            type: "paragraph",
          },
          {
            id: "esm",
            paragraph: {
              rich_text: [rich("import the CSV, then read &copy; notes")],
            },
            type: "paragraph",
          },
          {
            code: { language: "ts", rich_text: [rich("const s = `x`;\n{y}")] },
            id: "code",
            type: "code",
          },
          {
            id: "toggle",
            toggle: {
              rich_text: [rich("More "), rich("info", { bold: true })],
            },
            type: "toggle",
          },
          {
            id: "img",
            image: {
              caption: [rich("A <chart>")],
              file: { url: "https://notion.so/signed/chart.png" },
            },
            type: "image",
          },
        ],
      ],
    ]);

    const source = notionSource(
      {
        client: clientFor(lists, [page]),
        database: "db1",
        fetchImpl,
        name: "handbook",
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    const [entry] = entries;
    const body = entry?.body.text ?? "";
    expect(body).toContain(
      "Set \\{x\\} or \\<b>tags\\</b> [*the docs*](<https://x.dev/a b>) and ``a`b``"
    );
    // MDX would read a paragraph opening with `import ` as ESM and fail the
    // page; a character reference is decoded unless escaped.
    expect(body).toContain(
      String.raw`&#105;mport the CSV, then read \&copy; notes`
    );
    // Code keeps its text verbatim, fenced past its own backticks.
    expect(body).toContain("```ts\nconst s = `x`;\n{y}\n```");
    // Titles and captions that render as text carry no Markdown.
    expect(body).toContain('<AccordionItem title={"More info"}>');
    expect(body).toContain(String.raw`![A \<chart>](/blume-assets/handbook/`);
    expect(entry?.data.title).toBe("Use {x}");
  });

  it("reads text blocks as MDX source when mdx is set", async () => {
    const page = { ...PAGE, id: "mdx" };

    const lists = new Map<string, BlockList>([
      [
        "mdx",
        [
          {
            id: "cards",
            paragraph: {
              rich_text: [
                rich(
                  '<CardGroup cols={3}>\n<Card title="New" href="/a">\n**New release** in {version} — '
                ),
                {
                  ...rich("the docs", { italic: true }),
                  href: "https://x.dev/a",
                },
                rich(" and "),
                rich("a`b", { code: true }),
                rich("\n</Card>\n</CardGroup>"),
              ],
            },
            type: "paragraph",
          },
          {
            id: "esm",
            paragraph: { rich_text: [rich('import { X } from "./x";')] },
            type: "paragraph",
          },
          {
            callout: { rich_text: [rich("Use <Badge>new</Badge>")] },
            id: "note",
            type: "callout",
          },
          {
            code: { language: "mdx", rich_text: [rich("<Card />\n{y}")] },
            id: "code",
            type: "code",
          },
          {
            id: "toggle",
            toggle: { rich_text: [rich("More <b>")] },
            type: "toggle",
          },
          {
            id: "img",
            image: {
              caption: [rich("A <chart>")],
              file: { url: "https://notion.so/signed/chart.png" },
            },
            type: "image",
          },
        ],
      ],
    ]);

    const source = notionSource(
      {
        client: clientFor(lists, [page]),
        database: "db1",
        fetchImpl,
        mdx: true,
        name: "handbook",
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    const [entry] = entries;
    const body = entry?.body.text ?? "";
    // Text goes in as typed; Notion's own marks, links, and code still apply.
    expect(body).toContain(
      '<CardGroup cols={3}>\n<Card title="New" href="/a">\n**New release** in {version} — [*the docs*](https://x.dev/a) and ``a`b``\n</Card>\n</CardGroup>'
    );
    expect(body).toContain('import { X } from "./x";');
    expect(body).toContain("<Callout>\nUse <Badge>new</Badge>\n</Callout>");
    // Code, toggle titles, and captions are text either way.
    expect(body).toContain("```mdx\n<Card />\n{y}\n```");
    expect(body).toContain('<AccordionItem title={"More <b>"}>');
    expect(body).toContain(String.raw`![A \<chart>](/blume-assets/handbook/`);
  });

  it("retries a rate-limited query and recovers", async () => {
    let calls = 0;

    const flaky = {
      ...client(),
      dataSources: {
        query: () => {
          calls += 1;

          if (calls === 1) {
            return Promise.reject(
              Object.assign(new Error("rate limited"), {
                headers: { "retry-after": "0" },
                status: 429,
              })
            );
          }

          return Promise.resolve({
            has_more: false,
            next_cursor: null,
            results: [PAGE],
          });
        },
      },
      databases,
    } satisfies NotionClientLike;

    const source = notionSource(
      { client: flaky, database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(entries).toHaveLength(1);
  });

  it("rethrows a non-rate-limit error without retrying", async () => {
    let calls = 0;

    const broken = {
      ...client(),
      dataSources: {
        query: () => {
          calls += 1;

          return Promise.reject(
            Object.assign(new Error("boom"), { status: 500 })
          );
        },
      },
      databases,
    } satisfies NotionClientLike;

    const source = notionSource(
      { client: broken, database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    // No cache snapshot exists, so the rethrown error surfaces as a hard
    // fetch failure — and the 500 was never retried.
    await expect(source.load()).rejects.toMatchObject({
      diagnostic: { code: "BLUME_SOURCE_FETCH_FAILED" },
    });
    expect(calls).toBe(1);
  });

  it("converts blocks to MDX with Blume components", async () => {
    const source = notionSource(
      { client: client(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    const body = entries[0]?.body.text ?? "";
    expect(body).toContain("## Title");
    expect(body).toContain("Body **bold**");
    expect(body).toContain("<Callout>");
    expect(body).toContain("be careful");
    expect(body).toContain('<AccordionItem title={"More"}>');
    expect(body).toContain("hidden");
    expect(body).toContain("<Columns>");
    expect(body).toContain("<Column>");
    expect(body).toContain("left");
    expect(body).toContain("right");
    expect(body).toContain("```ts");
    // A list item's children (nested Notion bullets) must survive, indented
    // under their parent item.
    expect(body).toContain("- parent item\n  - child item");
    // Empty children collapse to just the item.
    expect(body).toContain("- lonely item");
    // A paragraph's children survive as following sibling blocks.
    expect(body).toContain("intro paragraph\n\nindented detail");
  });

  it("watch polls fresh past the dev cache and fires on an edited page", async () => {
    let calls = 0;

    const dynamic = {
      ...client(),
      dataSources: {
        query: () => {
          calls += 1;

          return Promise.resolve({
            has_more: false,
            next_cursor: null,
            results: [
              {
                ...PAGE,
                properties: {
                  ...PAGE.properties,
                  Name: { title: [rich(`Hello ${calls}`)], type: "title" },
                },
              },
            ],
          });
        },
      },
      databases,
    } satisfies NotionClientLike;

    const source = notionSource(
      {
        client: dynamic,
        database: "db1",
        fetchImpl,
        name: "handbook",
        pollInterval: 0.01,
      },
      { ...(await ctxFor()), refresh: false }
    );

    await source.load();

    let changes = 0;

    const stop = source.watch?.(() => {
      changes += 1;
    });

    await sleep(150);
    stop?.();
    expect(changes).toBeGreaterThanOrEqual(1);
  });

  it("materializes images to the public asset path", async () => {
    const source = notionSource(
      { client: client(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    const body = entries[0]?.body.text ?? "";
    expect(body).toContain("![Pic](/blume-assets/handbook/");
    expect(body).not.toContain("notion.so/signed");
  });

  it("maps a non-published status to draft", async () => {
    const draftClient = {
      ...client(),
      dataSources: {
        query: () =>
          Promise.resolve({
            has_more: false,
            next_cursor: null,
            results: [
              {
                ...PAGE,
                properties: {
                  ...PAGE.properties,
                  Status: { status: { name: "Draft" }, type: "status" },
                },
              },
            ],
          }),
      },
      databases,
    } satisfies NotionClientLike;

    const source = notionSource(
      {
        client: draftClient,
        database: "db1",
        fetchImpl,
        name: "handbook",
        publishedValue: "Published",
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(entries[0]?.data.draft).toBe(true);
  });

  it("keeps a Published page published when publishedValue is unset", async () => {
    const source = notionSource(
      { client: client(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    // Status is "Published" in the fixture, matching the documented default
    // publishedValue of "Published".
    expect(entries[0]?.data.draft).toBeUndefined();
  });

  it("defaults publishedValue to Published when unset", async () => {
    const clientWith = (properties: Record<string, PropertyFixture>) =>
      ({
        ...client(),
        dataSources: {
          query: () =>
            Promise.resolve({
              has_more: false,
              next_cursor: null,
              results: [{ ...PAGE, properties }],
            }),
        },
        databases,
      }) satisfies NotionClientLike;

    const loadDraft = async (properties: Record<string, PropertyFixture>) => {
      const source = notionSource(
        {
          client: clientWith(properties),
          database: "db1",
          fetchImpl,
          name: "handbook",
        },
        await ctxFor()
      );

      const { entries } = await source.load();

      return entries[0]?.data.draft;
    };

    // A non-Published status maps to draft even without publishedValue set —
    // the documented default is "Published".
    expect(
      await loadDraft({
        ...PAGE.properties,
        Status: { status: { name: "Draft" }, type: "status" },
      })
    ).toBe(true);
    // A page with no Status/select property at all stays published.
    expect(
      await loadDraft({ Name: { title: [rich("Hello World")], type: "title" } })
    ).toBeUndefined();
  });
});

describe("notionSource (block + property edge cases)", () => {
  const richPage = {
    id: "rich",
    last_edited_time: "2024-06-01T00:00:00Z",
    properties: {
      Name: { title: [rich("Rich Page")], type: "title" },
    },
  };

  const richBlocks = {
    rich: [
      { heading_1: { rich_text: [rich("H1")] }, id: "h1", type: "heading_1" },
      { heading_3: { rich_text: [rich("H3")] }, id: "h3", type: "heading_3" },
      {
        bulleted_list_item: { rich_text: [rich("first")] },
        id: "b1",
        type: "bulleted_list_item",
      },
      {
        bulleted_list_item: { rich_text: [rich("second")] },
        id: "b2",
        type: "bulleted_list_item",
      },
      {
        id: "n1",
        numbered_list_item: { rich_text: [rich("step")] },
        type: "numbered_list_item",
      },
      {
        id: "td1",
        to_do: { checked: true, rich_text: [rich("done")] },
        type: "to_do",
      },
      { id: "q1", quote: { rich_text: [rich("wisdom")] }, type: "quote" },
      { divider: {}, id: "d1", type: "divider" },
      {
        id: "ann",
        paragraph: {
          rich_text: [
            rich("c", { code: true }),
            rich("i", { italic: true }),
            rich("s", { strikethrough: true }),
          ],
        },
        type: "paragraph",
      },
      {
        callout: { rich_text: [rich("just text")] },
        id: "callout-empty",
        type: "callout",
      },
      { id: "weird", synced_block: {}, type: "synced_block" },
    ],
  };

  const richBlockLists = new Map(Object.entries(richBlocks));

  const richClient = (): NotionClientLike =>
    clientFor(richBlockLists, [richPage]);

  it("renders every leaf block type and inline annotation", async () => {
    const source = notionSource(
      { client: richClient(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    const body = entries[0]?.body.text ?? "";
    expect(body).toContain("# H1");
    expect(body).toContain("### H3");
    expect(body).toContain("1. step");
    expect(body).toContain("- [x] done");
    expect(body).toContain("> wisdom");
    expect(body).toContain("---");
    expect(body).toContain("`c`");
    expect(body).toContain("*i*");
    expect(body).toContain("~~s~~");
    // Consecutive bullet items stay in one tight list (single newline between).
    expect(body).toContain("- first\n- second");
  });

  it("renders a childless callout and notes unsupported container blocks", async () => {
    const source = notionSource(
      { client: richClient(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    const body = entries[0]?.body.text ?? "";
    expect(body).toContain("<Callout>\njust text\n</Callout>");
    expect(body).toContain("{/* unsupported Notion block: synced_block */}");
  });

  it("uses an explicit title property name", async () => {
    const source = notionSource(
      {
        client: richClient(),
        database: "db1",
        fetchImpl,
        name: "handbook",
        properties: { title: "Name" },
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(entries[0]?.data.title).toBe("Rich Page");
    expect(entries[0]?.ref).toBe("rich-page.mdx");
  });

  it("read() serves the staged raw, then falls back to the cache for unknown refs", async () => {
    const source = notionSource(
      { client: richClient(), database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    await source.load();
    const raw = await source.read?.("rich-page.mdx");
    expect(raw).toContain("title: Rich Page");
    const missing = await source.read?.("nope.mdx");
    expect(missing).toBe("");
  });

  it("falls back to the cache and warns offline when the SDK is missing", async () => {
    mock.module("@notionhq/client", () => {
      throw new Error("Cannot find package '@notionhq/client'");
    });
    const dir = await tempDir();
    const cacheDir = join(dir, "cache");
    await mkdir(cacheDir, { recursive: true });

    const seed: SourceEntry[] = [
      {
        body: { format: "mdx", text: "# Cached" },
        data: { title: "Cached" },
        raw: "---\ntitle: Cached\n---\n# Cached",
        ref: "cached.mdx",
      },
    ];

    await writeFile(join(cacheDir, "entries.json"), JSON.stringify(seed));

    const source = notionSource(
      { database: "db1", name: "handbook" },
      {
        assetsBaseUrl: "/blume-assets/handbook",
        assetsDir: join(dir, "assets"),
        cacheDir,
        mode: "build",
        projectRoot: dir,
      }
    );

    const { diagnostics, entries } = await source.load();
    expect(entries).toHaveLength(1);
    expect(diagnostics.map((d) => d.code)).toContain("BLUME_SOURCE_OFFLINE");
    expect(diagnostics[0]?.message).toContain("@notionhq/client");
  });

  it("builds the SDK client from NOTION_TOKEN, and fails before a request without it", async () => {
    const auths: (string | undefined)[] = [];
    mock.module("@notionhq/client", () => ({
      Client: class {
        blocks = client().blocks;
        dataSources = client().dataSources;
        databases = databases;
        constructor(config: { auth?: string }) {
          auths.push(config.auth);
        }
      },
    }));
    await withEnv("NOTION_TOKEN", "secret-token", async () => {
      const source = notionSource(
        { database: "db1", fetchImpl, name: "handbook" },
        await ctxFor()
      );

      const { entries } = await source.load();
      expect(entries).toHaveLength(1);
    });
    await withEnv("NOTION_TOKEN", undefined, async () => {
      const source = notionSource(
        { database: "db1", fetchImpl, name: "handbook" },
        await ctxFor()
      );

      await expect(source.load()).rejects.toMatchObject({
        diagnostic: {
          code: "BLUME_MISSING_SECRET",
          message: 'Source "handbook" needs NOTION_TOKEN, which is not set.',
        },
      });
    });
    // No client was built for the second load, so nothing was requested.
    expect(auths).toStrictEqual(["secret-token"]);
  });
});

// Pages without a title property slug to their id, so any count is fine.
const pageStub = (id: string) => ({ id, properties: {} });

describe("notionSource (video blocks)", () => {
  const videoPage = {
    id: "vid",
    last_edited_time: "2024-07-01T00:00:00Z",
    properties: {
      Name: { title: [rich("Video Page")], type: "title" },
    },
  };

  // The sample video from issue #265, in the two spellings Notion stores: the
  // watch URL a paste produces and the youtu.be short link.
  const SAMPLE_ID = "uy6K0h132-c";
  const SAMPLE_WATCH_URL = `https://www.youtube.com/watch?v=${SAMPLE_ID}`;
  const SAMPLE_SHORT_URL = `https://youtu.be/${SAMPLE_ID}`;

  const PLAYLIST_URL =
    "https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG";

  const UPLOAD_URL = "https://notion.so/signed/clip.mp4?X-Amz=1";
  const VIMEO_URL = "https://vimeo.com/123";

  const videoBlocks = {
    vid: [
      // A YouTube link pasted into Notion: an external URL on a video block.
      {
        id: "yt-caption",
        type: "video",
        video: {
          caption: [rich("Launch demo")],
          external: { url: SAMPLE_WATCH_URL },
        },
      },
      {
        id: "yt-plain",
        type: "video",
        video: { external: { url: SAMPLE_SHORT_URL } },
      },
      {
        id: "yt-list",
        type: "video",
        video: { external: { url: PLAYLIST_URL } },
      },
      // An uploaded video: a signed, expiring Notion-hosted file URL.
      {
        id: "upload",
        type: "video",
        video: {
          caption: [rich("Screen recording")],
          file: { url: UPLOAD_URL },
        },
      },
      {
        id: "direct",
        type: "video",
        video: { external: { url: "https://cdn.example.com/raw.mp4" } },
      },
      // A caption with a double quote, a soft line break, and an annotation.
      {
        id: "quoted",
        type: "video",
        video: {
          caption: [
            rich('Click the "Deploy"\nbutton'),
            rich(" now", { bold: true }),
          ],
          external: { url: SAMPLE_SHORT_URL },
        },
      },
      // A media URL whose path happens to fit YouTube's `/live/<id>` shape.
      {
        id: "lookalike",
        type: "video",
        video: {
          external: { url: "https://cdn.example.com/live/promo-video.mp4" },
        },
      },
      // A pasted Vimeo link: a video block whose URL is a watch page.
      { id: "vimeo", type: "video", video: { external: { url: VIMEO_URL } } },
      // A video block carrying neither an external nor a file url.
      { id: "empty", type: "video", video: {} },
    ],
  };

  const videoClient = (): NotionClientLike =>
    clientFor(new Map(Object.entries(videoBlocks)), [videoPage]);

  // Vimeo answers with its watch page; everything else is media bytes.
  const videoFetch: typeof fetch = Object.assign(
    (input: string | URL | Request) =>
      Promise.resolve(
        String(input) === VIMEO_URL
          ? new Response("<!doctype html>", {
              headers: { "content-type": "text/html" },
            })
          : new Response(new ArrayBuffer(8))
      ),
    fetch
  );

  const loadVideos = async () => {
    const source = notionSource(
      {
        client: videoClient(),
        database: "db1",
        fetchImpl: videoFetch,
        name: "handbook",
      },
      await ctxFor()
    );

    const { diagnostics, entries } = await source.load();

    return { body: entries[0]?.body.text ?? "", diagnostics };
  };

  it("renders a YouTube video block as the embed component", async () => {
    const { body } = await loadVideos();
    // The caption is the Frame's caption, as for an upload; the iframe's
    // accessible name is its plain text.
    expect(body).toContain(
      `<Frame caption={"Launch demo"}>\n<YouTube title={"Launch demo"} url={"${SAMPLE_WATCH_URL}"} />\n</Frame>`
    );
    expect(body).toContain(`<YouTube url={"${SAMPLE_SHORT_URL}"} />`);
  });

  it("renders a YouTube playlist link as the embed component", async () => {
    const { body } = await loadVideos();
    expect(body).toContain(`<YouTube url={"${PLAYLIST_URL}"} />`);
  });

  it("emits a url the player resolves to the sample video's embed", async () => {
    const { body } = await loadVideos();

    // Close the loop the MDX text alone can't: feed each emitted `url` prop
    // through the same helpers `<YouTube>` uses, so the assertion covers what
    // the component will actually put in the iframe rather than just the
    // string the source wrote.
    const urls = body
      .matchAll(/<YouTube[^>]*\surl=\{"(?<url>[^"]+)"\}/gu)
      .map((match) => match.groups?.url ?? "")
      .filter((url) => url !== PLAYLIST_URL)
      .toArray();

    expect(urls).toHaveLength(3);

    for (const url of urls) {
      const id = parseYouTubeId(url);
      expect(id).toBe(SAMPLE_ID);
      expect(youtubeEmbedUrl(id ?? "")).toBe(
        `https://www.youtube-nocookie.com/embed/${SAMPLE_ID}`
      );
    }
  });

  it("writes string props in expression form so quotes and breaks survive", async () => {
    const { body } = await loadVideos();
    // `caption="Click the \"Deploy\" button"` fails MDX compilation of the
    // whole page: a quoted JSX attribute decodes no escapes. The expression
    // form is a JSON string literal, which does.
    expect(body).toContain(
      `<Frame caption={"Click the \\"Deploy\\"\\nbutton **now**"}>`
    );
    expect(body).toContain(
      `<YouTube title={"Click the \\"Deploy\\"\\nbutton now"}`
    );
  });

  it("materializes an uploaded video and captions it with a Frame", async () => {
    const { body } = await loadVideos();
    expect(body).toContain('<Frame caption={"Screen recording"}>');
    expect(body).toContain('<video controls src="/blume-assets/handbook/');
    // The signed Notion URL expires, so it must not survive into the build.
    expect(body).not.toContain("notion.so/signed");
  });

  it("renders an uncaptioned direct media url as a bare video element", async () => {
    const { body } = await loadVideos();
    // No Frame wrapper when the block carries no caption.
    expect(body).not.toContain('<Frame caption={""}>');
    expect(body).toContain("<video controls src=");
  });

  it("only treats a YouTube hostname as an embed", async () => {
    const { body } = await loadVideos();
    expect(body).not.toContain('<YouTube url={"https://cdn.example.com');
    expect(body).toContain('<video controls src="/blume-assets/handbook/');
    expect(body).not.toContain("live/promo-video.mp4");
  });

  it("warns about a video link that is a web page, not a media file", async () => {
    const { body, diagnostics } = await loadVideos();
    expect(body).toContain(`<video controls src="${VIMEO_URL}" />`);
    expect(diagnostics).toStrictEqual([
      expect.objectContaining({
        code: "BLUME_ASSET_FETCH_FAILED",
        message: expect.stringContaining("text/html"),
      }),
    ]);
  });

  it("drops a video block that carries no url", async () => {
    const { body } = await loadVideos();
    expect(body).not.toContain('<video controls src=""');
    // The unsupported-block comment is the pre-fix behavior; a video block
    // must never fall through to it.
    expect(body).not.toContain("unsupported Notion block: video");
  });
});

// A `table` block holds its rows as `table_row` children, each cell its own
// rich text.
const row = (id: string, cells: (RichTextFixture & { href?: string })[][]) => ({
  id,
  table_row: { cells },
  type: "table_row",
});

/** A table's own lines, between the paragraphs around it. */
const tableLines = (body: string): string[] =>
  body.split("\n\n")[1]?.split("\n") ?? [];

describe("notionSource (table blocks)", () => {
  const tablePage = {
    id: "tbl",
    last_edited_time: "2024-08-01T00:00:00Z",
    properties: {
      Name: { title: [rich("Table Page")], type: "title" },
    },
  };

  const loadTable = async (
    rows: BlockList,
    {
      mdx,
      table = {},
    }: { mdx?: boolean; table?: { has_column_header?: boolean } } = {}
  ) => {
    const lists = new Map<string, BlockList>([
      [
        "tbl",
        [
          {
            id: "intro",
            paragraph: { rich_text: [rich("Plans")] },
            type: "paragraph",
          },
          { has_children: true, id: "plans", table, type: "table" },
          {
            id: "outro",
            paragraph: { rich_text: [rich("Done")] },
            type: "paragraph",
          },
        ],
      ],
      ["plans", rows],
    ]);

    const source = notionSource(
      {
        client: clientFor(lists, [tablePage]),
        database: "db1",
        fetchImpl,
        mdx,
        name: "handbook",
      },
      await ctxFor()
    );

    const { entries } = await source.load();

    return entries[0]?.body.text ?? "";
  };

  it("renders a table as a GFM table whose first row is the header", async () => {
    const body = await loadTable(
      [
        row("head", [[rich("Plan")], [rich("Limit")]]),
        row("free", [[rich("Free", { bold: true })], [rich("3 {seats}")]]),
        // A `|` would split the cell, in a code span too, and a line break
        // would end the row, whichever line ending it is.
        row("pipe", [
          [rich("Pipe")],
          [rich("a|b", { code: true }), rich(" or c|d")],
        ]),
        row("break", [[rich("Break")], [rich("one\ntwo\r\nthree\rfour")]]),
        row("blank", [[rich("Blank")], []]),
      ],
      { table: { has_column_header: true } }
    );

    expect(body).toBe(
      [
        "Plans",
        "",
        "| Plan | Limit |",
        "| --- | --- |",
        "| **Free** | 3 \\{seats\\} |",
        "| Pipe | `a\\|b` or c\\|d |",
        "| Break | one two three four |",
        "| Blank |  |",
        "",
        "Done",
      ].join("\n")
    );
  });

  it("keeps a backslash typed before a pipe, in code and in prose", async () => {
    const body = await loadTable([
      row("head", [[rich("Command")], [rich("Note")]]),
      // A code span can't hold an odd run of backslashes before a pipe: `\\|`
      // would split the row, so the code is a `<code>` element instead, its
      // punctuation escaped so the compiler leaves the text alone.
      row("odd", [[rich("grep 'a\\|b' *", { code: true })], [rich("x")]]),
      // An even run fits a code span, which keeps both backslashes.
      row("even", [[rich("a\\\\|b", { code: true })], [rich("x")]]),
      // In a link's label too, under the marks around it.
      row("link", [
        [
          {
            ...rich("a\\|b", { bold: true, code: true }),
            href: "https://x.dev/p|q",
          },
        ],
        [rich("x")],
      ]),
      row("prose", [[rich("a \\| b")], [rich("x")]]),
    ]);

    expect(tableLines(body)).toEqual([
      "| Command | Note |",
      "| --- | --- |",
      String.raw`| <code>grep \'a\\\|b\' \*</code> | x |`,
      "| `a\\\\\\|b` | x |",
      String.raw`| [**<code>a\\\|b</code>**](https://x.dev/p\|q) | x |`,
      String.raw`| a \\\| b | x |`,
    ]);
    // The page compiles to the code as typed: straight quotes, one backslash.
    const { code } = await renderMdx(body);
    expect(code).toContain(String.raw`children: "grep 'a\\|b' *"`);
    expect(code).toContain(String.raw`children: "a\\\\|b"`);
  });

  it("percent-encodes a pipe in a bare URL, where a backslash would reach the href", async () => {
    const body = await loadTable([
      row("head", [[rich("Link")], [rich("Note")]]),
      row("bare", [
        [rich("see https://x.dev/a|b or www.x.dev/c|d")],
        [rich("x")],
      ]),
      // A link's label isn't autolinked, so its pipe is escaped as prose.
      row("label", [
        [{ ...rich("https://x.dev/a|b"), href: "https://x.dev/a|b" }],
        [rich("x")],
      ]),
    ]);

    expect(tableLines(body)).toEqual([
      "| Link | Note |",
      "| --- | --- |",
      "| see https://x.dev/a%7Cb or www.x.dev/c%7Cd | x |",
      String.raw`| [https://x.dev/a\|b](https://x.dev/a\|b) | x |`,
    ]);
  });

  it("leaves the header empty when the table's header row is off", async () => {
    const body = await loadTable(
      [
        row("name", [[rich("Name")], [rich("Alice")]]),
        row("role", [[rich("Role")], [rich("Dev")]]),
      ],
      { table: { has_column_header: false } }
    );

    expect(tableLines(body)).toEqual([
      "|  |  |",
      "| --- | --- |",
      "| Name | Alice |",
      "| Role | Dev |",
    ]);
  });

  it("widens the header to the widest row", async () => {
    const body = await loadTable([
      { id: "bare", table_row: {}, type: "table_row" },
      row("wide", [[rich("a")], [rich("b")]]),
    ]);

    expect(tableLines(body)).toEqual(["|  |  |", "| --- | --- |", "| a | b |"]);
  });

  it("renders a cell's text as written when mdx is set", async () => {
    // A row is one line that splits at every `|`, so MDX typed in a cell
    // can't be read as MDX: it stays text, like the rest of what Notion holds.
    const body = await loadTable(
      [
        row("head", [[rich("Field")], [rich("Value")]]),
        row("mdx", [
          [rich('<Card title="a|b" />')],
          [rich("{1 || 2}\n**bold**")],
        ]),
      ],
      { mdx: true }
    );

    expect(tableLines(body)).toEqual([
      "| Field | Value |",
      "| --- | --- |",
      String.raw`| \<Card title="a\|b" /> | \{1 \|\| 2\} \*\*bold\*\* |`,
    ]);
  });

  it("renders a table without cells as nothing", async () => {
    expect(await loadTable([])).toBe("Plans\n\nDone");
    expect(
      await loadTable([{ id: "bare", table_row: {}, type: "table_row" }])
    ).toBe("Plans\n\nDone");
  });
});

/**
 * A client whose block fetches report how many are in flight at once. Each
 * call parks for a tick so overlapping requests are actually observed
 * overlapping — with 429 fan-out this is exactly the burst the limiter caps.
 */
const trackingClient = (
  pageCount: number,
  onRequest: (inFlight: number) => void
): NotionClientLike => {
  let inFlight = 0;

  return {
    blocks: {
      children: {
        list: async () => {
          inFlight += 1;
          onRequest(inFlight);
          await sleep(5);
          inFlight -= 1;

          return { has_more: false, next_cursor: null, results: [] };
        },
      },
    },
    dataSources: {
      query: () =>
        Promise.resolve({
          has_more: false,
          next_cursor: null,
          results: Array.from({ length: pageCount }, (_, i) =>
            pageStub(`p${i}`)
          ),
        }),
    },
    databases,
  };
};

describe("notionSource (request pacing)", () => {
  it("bounds concurrent API requests to the default pool of 3", async () => {
    let peak = 0;

    const source = notionSource(
      {
        client: trackingClient(10, (n) => {
          peak = Math.max(peak, n);
        }),
        database: "db1",
        fetchImpl,
        name: "handbook",
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    // All ten pages import, but never more than three requests at once.
    expect(entries).toHaveLength(10);
    expect(peak).toBe(3);
  });

  it("honors a configured concurrency", async () => {
    let peak = 0;

    const source = notionSource(
      {
        client: trackingClient(6, (n) => {
          peak = Math.max(peak, n);
        }),
        concurrency: 1,
        database: "db1",
        fetchImpl,
        name: "handbook",
      },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(entries).toHaveLength(6);
    expect(peak).toBe(1);
  });
});

describe("resolveSources (notion)", () => {
  it("wires a notion config into a staged source", () => {
    const config = blumeConfigSchema.parse({
      content: {
        sources: [
          notion({
            concurrency: 2,
            database: "db1",
            mdx: true,
            prefix: "handbook",
          }),
        ],
      },
    });

    const context: ProjectContext = {
      componentsFile: null,
      configFile: null,
      contentRoot: "/p/docs",
      outDir: "/p/.blume",
      pagesRoot: null,
      root: "/p",
      themeFile: null,
    };

    const sources = resolveSources(config, context, { mode: "build" });
    expect(sources[0]?.name).toBe("handbook");
    expect(sources[0]?.staged).toBe(true);
  });
});

describe("notionSource data sources", () => {
  it("reads the database through its first data source", async () => {
    const calls: string[] = [];

    const tracking: NotionClientLike = {
      ...client(),
      dataSources: {
        query: ({ data_source_id }) => {
          calls.push(`query:${data_source_id}`);

          return Promise.resolve({
            has_more: false,
            next_cursor: null,
            results: [PAGE],
          });
        },
      },
      databases: {
        retrieve: ({ database_id }) => {
          calls.push(`retrieve:${database_id}`);

          return Promise.resolve({
            data_sources: [
              { id: "ds-first", name: "Handbook" },
              { id: "ds-second", name: "Archive" },
            ],
          });
        },
      },
    };

    const source = notionSource(
      { client: tracking, database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    expect(entries).toHaveLength(1);
    expect(calls).toEqual(["retrieve:db1", "query:ds-first"]);
  });

  it("follows the query's next_cursor until the last page", async () => {
    const cursors: (string | undefined)[] = [];

    const second = {
      ...PAGE,
      id: "page2",
      properties: {
        ...PAGE.properties,
        Name: { title: [rich("Second Page")], type: "title" },
      },
    };

    const paged: NotionClientLike = {
      ...client(),
      dataSources: {
        query: ({ start_cursor }) => {
          cursors.push(start_cursor);

          return Promise.resolve(
            start_cursor === "cursor-2"
              ? { has_more: false, next_cursor: null, results: [second] }
              : { has_more: true, next_cursor: "cursor-2", results: [PAGE] }
          );
        },
      },
    };

    const source = notionSource(
      { client: paged, database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    const { entries } = await source.load();
    // Both pages of results land, the second fetched with the first's cursor.
    expect(cursors).toEqual([undefined, "cursor-2"]);
    expect(entries.map((entry) => entry.ref)).toEqual([
      "hello-world.mdx",
      "second-page.mdx",
    ]);
  });

  it("fails clearly when the database has no data source", async () => {
    const empty: NotionClientLike = {
      ...client(),
      databases: { retrieve: () => Promise.resolve({ data_sources: [] }) },
    };

    const source = notionSource(
      { client: empty, database: "db1", fetchImpl, name: "handbook" },
      await ctxFor()
    );

    // A misconfiguration names itself rather than reading as a fetch failure.
    const failure = source.load();
    await expect(failure).rejects.toMatchObject({
      diagnostic: { code: "BLUME_SOURCE_MISCONFIGURED" },
    });
    await expect(failure).rejects.toThrow(/no data source/u);
  });
});
