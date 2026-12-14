import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { buildNavigation } from "../src/core/navigation.ts";
import { scanProject } from "../src/core/project-graph.ts";
import { blumeConfigSchema, pageMetaSchema } from "../src/core/schema.ts";
import type {
  FolderMeta,
  PageMetaInput,
  SidebarItemConfig,
} from "../src/core/schema.ts";
import type { Diagnostic, NavNode, PageRecord } from "../src/core/types.ts";

const page = (
  id: string,
  route: string,
  title: string,
  sidebar: PageMetaInput["sidebar"] = {},
  draft = false
): PageRecord => ({
  anchors: [],
  contentType: "doc",
  format: "mdx",
  groups: [],
  headings: [],
  id,
  links: [],
  locale: "",
  // Mirrors deriveTitle's real behavior: an explicit frontmatter title always
  // equals the page's resolved title, which most fixtures want to simulate.
  meta: pageMetaSchema.parse({ draft, sidebar, title }),
  navPath: id,
  route,
  segments: [],
  source: { name: "filesystem", ref: id },
  sourcePath: `/abs/${id}`,
  title,
  translationKey: route,
  version: "",
  versionKey: route,
});

const changelogPage = (
  ref: string,
  title: string,
  date: string
): PageRecord => ({
  anchors: [],
  contentType: "changelog",
  format: "md",
  groups: [],
  headings: [],
  id: `changelog/${ref}`,
  links: [],
  locale: "",
  meta: pageMetaSchema.parse({ date, type: "changelog" }),
  navPath: `changelog/${ref}`,
  route: `/changelog/${ref}`,
  segments: [],
  source: { name: "releases", ref },
  title,
  translationKey: `/changelog/${ref}`,
  version: "",
  versionKey: `/changelog/${ref}`,
});

const asGroup = (node: NavNode | undefined) => {
  if (!node || node.kind !== "group") {
    throw new Error("expected a group node");
  }

  return node;
};

const asPage = (node: NavNode | undefined) => {
  if (!node || node.kind !== "page") {
    throw new Error("expected a page node");
  }

  return node;
};

const labels = (nodes: NavNode[]): string[] => nodes.map((node) => node.label);

const empty = new Map<string, FolderMeta>();

describe("buildNavigation — filesystem sidebar", () => {
  it("nests pages into groups by directory and orders by numeric prefix", () => {
    const nav = buildNavigation(
      [
        page("01-intro.md", "/intro", "Intro"),
        page("guide/02-config.md", "/guide/config", "Config"),
        page("guide/01-setup.md", "/guide/setup", "Setup"),
        page("guide/index.md", "/guide", "Guide Home"),
      ],
      { folderMeta: empty }
    );

    expect(labels(nav.sidebar)).toStrictEqual(["Intro", "Guide"]);
    const guide = asGroup(nav.sidebar[1]);
    // index sorts first (−Infinity), then by numeric prefix.
    expect(labels(guide.children)).toStrictEqual([
      "Guide Home",
      "Setup",
      "Config",
    ]);
  });

  it("excludes pages hidden from the sidebar", () => {
    const nav = buildNavigation(
      [page("a.md", "/a", "A"), page("b.md", "/b", "B", { hidden: true })],
      { folderMeta: empty }
    );

    expect(labels(nav.sidebar)).toStrictEqual(["A"]);
  });

  it("applies sidebar label and badge overrides", () => {
    const nav = buildNavigation(
      [page("a.md", "/a", "Original", { badge: "New", label: "Custom" })],
      { folderMeta: empty }
    );

    const node = asPage(nav.sidebar[0]);
    expect(node.label).toBe("Custom");
    expect(node.badge).toBe("New");
    expect(node.route).toBe("/a");
  });

  it("honors an explicit sidebar.order over the filename", () => {
    const nav = buildNavigation(
      [
        page("a.md", "/a", "A", { order: 2 }),
        page("b.md", "/b", "B", { order: 1 }),
      ],
      { folderMeta: empty }
    );

    expect(labels(nav.sidebar)).toStrictEqual(["B", "A"]);
  });

  it("treats (group) folders as labeled groups, stripping the parens", () => {
    const nav = buildNavigation(
      [page("(legal)/privacy.md", "/privacy", "Privacy")],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.label).toBe("Legal");
    expect(labels(group.children)).toStrictEqual(["Privacy"]);
  });

  it("hoists loose pages above groups in flat display", () => {
    const nav = buildNavigation(
      [
        page("provider/biome.md", "/provider/biome", "Biome"),
        page("rules.md", "/rules", "Rules"),
        page("setup.md", "/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    // Alphabetically "Provider" sorts before "Rules"/"Setup", but a loose page
    // after a flat group header would read as that group's child.
    expect(labels(nav.sidebar)).toStrictEqual(["Rules", "Setup", "Provider"]);
  });

  it("hoists pages recursively inside nested flat groups", () => {
    const nav = buildNavigation(
      [
        page("guide/advanced/deep.md", "/guide/advanced/deep", "Deep"),
        page("guide/zz-usage.md", "/guide/usage", "Usage"),
      ],
      { folderMeta: empty }
    );

    const guide = asGroup(nav.sidebar[0]);
    expect(labels(guide.children)).toStrictEqual(["Usage", "Advanced"]);
  });

  it("hoists root pages above groups but not recursively when display is not flat", () => {
    const nav = buildNavigation(
      [
        page("provider/biome.md", "/provider/biome", "Biome"),
        page("guide/advanced/deep.md", "/guide/advanced/deep", "Deep"),
        page("guide/zz-usage.md", "/guide/usage", "Usage"),
        page("rules.md", "/rules", "Rules"),
      ],
      { display: "group", folderMeta: empty }
    );

    // Root-level loose pages hoist above groups in every display mode.
    expect(labels(nav.sidebar)).toStrictEqual(["Rules", "Guide", "Provider"]);
    expect(asGroup(nav.sidebar[1]).display).toBe("group");
    // But nested pages keep file order — collapsible groups are unambiguous rows.
    const guide = asGroup(nav.sidebar[1]);
    expect(labels(guide.children)).toStrictEqual(["Advanced", "Usage"]);
  });

  it("hoists loose pages above groups inside a tab-owned section", () => {
    // A prefixed content source (`prefix: "docs"`) nests every page under a
    // `/docs` group that a tab surfaces as the sidebar. Hoisting only the tree
    // root would leave that section's loose pages interleaved with its groups.
    const nav = buildNavigation(
      [
        page("docs/index.mdx", "/docs", "Overview"),
        page("docs/adapters/s3.mdx", "/docs/adapters/s3", "S3"),
        page("docs/faq.mdx", "/docs/faq", "FAQ"),
        page("docs/usage.mdx", "/docs/usage", "Usage"),
      ],
      {
        display: "group",
        folderMeta: empty,
        tabs: [{ label: "Docs", path: "/docs" }],
      }
    );

    const section = asGroup(nav.sidebar[0]);
    expect(section.path).toBe("/docs");
    // Loose pages come first (index still leads), then the group.
    expect(labels(section.children)).toStrictEqual([
      "Overview",
      "FAQ",
      "Usage",
      "Adapters",
    ]);
  });

  it("keeps authored interleaving inside a (group) folder of a tab section", () => {
    // `docs/(data)` adds no route segment, so its group shares the `/docs`
    // section's path — but it is a group inside the section, not the section
    // itself. Only the section's own top level hoists; inside the (group), a
    // `group` subgroup is self-delimiting and the meta `pages` order stands.
    const folderMeta = new Map<string, FolderMeta>([
      ["docs/(data)", { pages: ["accounts", "reports", "statements"] }],
      ["docs/(data)/reports", { display: "group" }],
    ]);

    const nav = buildNavigation(
      [
        page("docs/index.mdx", "/docs", "Overview"),
        page("docs/zebra.mdx", "/docs/zebra", "Zebra"),
        page("docs/(data)/accounts.mdx", "/docs/accounts", "Accounts"),
        page("docs/(data)/statements.mdx", "/docs/statements", "Statements"),
        page("docs/(data)/reports/daily.mdx", "/docs/reports/daily", "Daily"),
      ],
      {
        display: "group",
        folderMeta,
        tabs: [{ label: "Docs", path: "/docs" }],
      }
    );

    const section = asGroup(nav.sidebar[0]);
    // The section's own top level still hoists its loose pages.
    expect(labels(section.children)).toStrictEqual([
      "Overview",
      "Zebra",
      "Data",
    ]);
    const data = asGroup(section.children[2]);
    expect(data.path).toBe("/docs");
    expect(labels(data.children)).toStrictEqual([
      "Accounts",
      "Reports",
      "Statements",
    ]);
  });

  it("excludes the root tab from tab-section scoping under a basePath", () => {
    // A `path: "/"` tab spans the whole tree. Tab paths are rebased before
    // tab-section matching, so under `basePath: "/docs"` the root tab becomes
    // `/docs` — exactly a root-level `(group)` folder's routePath. It must
    // still be recognized as the root and not hoist that group's pages above
    // its subgroups (non-flat displays keep file order inside groups).
    const pages = [
      page("(intro)/alpha/one.md", "/docs/alpha/one", "One"),
      page("(intro)/zeta.md", "/docs/zeta", "Zeta"),
    ];

    const options = {
      display: "group" as const,
      folderMeta: empty,
      tabs: [{ label: "Docs", path: "/" }],
    };

    const based = buildNavigation(pages, { ...options, basePath: "/docs" });

    const baseless = buildNavigation(
      [
        page("(intro)/alpha/one.md", "/alpha/one", "One"),
        page("(intro)/zeta.md", "/zeta", "Zeta"),
      ],
      options
    );

    // The based sidebar must order exactly like the base-less one.
    expect(labels(asGroup(based.sidebar[0]).children)).toStrictEqual(
      labels(asGroup(baseless.sidebar[0]).children)
    );
    // The root is carried on the navigation (in based/localized path space) so
    // render-time tab scoping recognizes the root tab the same way.
    expect(based.root).toBe("/docs");
    expect(baseless.root).toBe("/");
  });

  it("resolves a tab with no index page to its first section page", () => {
    // `/examples` has no index page, so linking straight to it would 404. The
    // tab should resolve to the first page shown in the section (sidebar order).
    const folderMeta = new Map<string, FolderMeta>([
      ["examples", { order: 0, pages: ["hello-world", "goodbye"] }],
    ]);

    const nav = buildNavigation(
      [
        page("examples/goodbye.mdx", "/examples/goodbye", "Goodbye"),
        page(
          "examples/hello-world.mdx",
          "/examples/hello-world",
          "Hello World"
        ),
      ],
      { folderMeta, tabs: [{ label: "Examples", path: "/examples" }] }
    );

    const firstPage = asPage(asGroup(nav.sidebar[0]).children[0]);
    expect(firstPage.route).toBe("/examples/hello-world");
    expect(nav.tabs[0]?.href).toBe("/examples/hello-world");
  });

  it("leaves a tab's href unset when its section has an index page", () => {
    const nav = buildNavigation(
      [
        page("docs/index.mdx", "/docs", "Overview"),
        page("docs/usage.mdx", "/docs/usage", "Usage"),
      ],
      { folderMeta: empty, tabs: [{ label: "Docs", path: "/docs" }] }
    );

    expect(nav.tabs[0]?.href).toBeUndefined();
  });

  it("keeps an author-declared tab href instead of resolving one", () => {
    // `/changelog` is served by a generated page, so it isn't in the content
    // tree: resolution would fall back to the section's first entry. A declared
    // `href` is the author's stated target and wins over that fallback.
    const nav = buildNavigation(
      [
        page("changelog/v2.mdx", "/changelog/v2", "v2"),
        page("changelog/v1.mdx", "/changelog/v1", "v1"),
      ],
      {
        folderMeta: empty,
        tabs: [{ href: "/changelog", label: "Changelog", path: "/changelog" }],
      }
    );

    expect(nav.tabs[0]?.href).toBe("/changelog");
  });

  it("resolves a root tab with no root index to the first page", () => {
    // Every route sits under `/`, but none starts with `//`: the root tab's
    // section must still find its first page instead of linking to a 404.
    const nav = buildNavigation(
      [
        page("welcome.mdx", "/welcome", "Welcome", { order: 0 }),
        page("guides/setup.mdx", "/guides/setup", "Setup"),
      ],
      { folderMeta: empty, tabs: [{ label: "Docs", path: "/" }] }
    );

    expect(nav.tabs[0]?.href).toBe("/welcome");
  });

  it("links an archived tree's root tab back to the current docs under a basePath", () => {
    // The archived pages all sit under the based root tab path (`/docs`), but
    // none of them is in the current docs the root tab stands for.
    const nav = buildNavigation(
      [
        page("v1.0/index.md", "/docs/v1.0", "Home v1"),
        page("v1.0/guides/a.md", "/docs/v1.0/guides/a", "A"),
      ],
      {
        basePath: "/docs",
        folderMeta: empty,
        localizedRoot: "/v1.0",
        tabRoot: "/",
        tabs: [{ label: "Docs", path: "/" }],
      }
    );

    expect(nav.tabs[0]?.path).toBe("/docs");
    expect(nav.tabs[0]?.href).toBeUndefined();
  });

  it("links a based tab to an outside route served without the basePath", () => {
    // Outside routes (the generated changelog index, custom pages) are served
    // at their own path, while the tab path is rebased under `/docs`.
    const nav = buildNavigation(
      [
        page("changelog/v2.mdx", "/docs/changelog/v2", "v2"),
        page("changelog/v1.mdx", "/docs/changelog/v1", "v1"),
      ],
      {
        basePath: "/docs",
        extraRoutes: new Set(["/changelog"]),
        folderMeta: empty,
        tabs: [{ label: "Changelog", path: "/changelog" }],
      }
    );

    expect(nav.tabs[0]?.path).toBe("/docs/changelog");
    expect(nav.tabs[0]?.href).toBe("/changelog");
  });

  it("keeps a based tab on its section's own page over an outside route", () => {
    // The tab path is a real page in the tree, so it wins over the base-less
    // outside route that happens to share its name.
    const nav = buildNavigation(
      [
        page("changelog/index.mdx", "/docs/changelog", "Changelog"),
        page("changelog/v1.mdx", "/docs/changelog/v1", "v1"),
      ],
      {
        basePath: "/docs",
        extraRoutes: new Set(["/changelog"]),
        folderMeta: empty,
        tabs: [{ label: "Changelog", path: "/changelog" }],
      }
    );

    expect(nav.tabs[0]?.href).toBeUndefined();
  });

  it("links a tab straight to its path when that route is served outside the tree", () => {
    // The generated changelog index isn't a content page, so without being
    // told about it resolution would land on the newest entry.
    const nav = buildNavigation(
      [
        page("changelog/v2.mdx", "/changelog/v2", "v2"),
        page("changelog/v1.mdx", "/changelog/v1", "v1"),
      ],
      {
        extraRoutes: new Set(["/changelog"]),
        folderMeta: empty,
        tabs: [{ label: "Changelog", path: "/changelog" }],
      }
    );

    expect(nav.tabs[0]?.href).toBeUndefined();
  });

  it("applies folder meta: title, collapsed, and explicit page order", () => {
    const folderMeta = new Map<string, FolderMeta>([
      [
        "guide",
        {
          collapsed: true,
          order: 0,
          pages: ["beta", "alpha"],
          title: "Guides",
        },
      ],
    ]);

    const nav = buildNavigation(
      [
        page("guide/alpha.md", "/guide/alpha", "Alpha"),
        page("guide/beta.md", "/guide/beta", "Beta"),
      ],
      { folderMeta }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.label).toBe("Guides");
    expect(group.collapsed).toBe(true);
    expect(labels(group.children)).toStrictEqual(["Beta", "Alpha"]);
  });

  it("inherits a folder's directory mode down to its subfolders", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["", { directory: "card" }],
      ["guide", { directory: "accordion" }],
      ["guide/advanced/deep", { directory: "none" }],
    ]);

    const nav = buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide"),
        page("guide/advanced/index.md", "/guide/advanced", "Advanced"),
        page("guide/advanced/deep/x.md", "/guide/advanced/deep/x", "X"),
        page("api/index.md", "/api", "API"),
      ],
      { folderMeta }
    );

    const guide = asGroup(nav.sidebar.find((node) => node.label === "Guide"));

    const advanced = asGroup(
      guide.children.find((node) => node.label === "Advanced")
    );

    const deep = asGroup(
      advanced.children.find((node) => node.kind === "group")
    );

    expect(guide.directory).toBe("accordion");
    expect(advanced.directory).toBe("accordion");
    expect(deep.directory).toBe("none");
    // The content root's own meta sets the default for every top-level group.
    expect(
      asGroup(nav.sidebar.find((node) => node.label === "API")).directory
    ).toBe("card");
  });

  it("leaves directory unset when no folder asks for one", () => {
    const nav = buildNavigation([page("guide/index.md", "/guide", "Guide")], {
      folderMeta: new Map<string, FolderMeta>(),
    });

    expect(asGroup(nav.sidebar[0]).directory).toBeUndefined();
  });

  it("spells acronyms in a folder's inferred label", () => {
    const nav = buildNavigation(
      [
        page("api-reference/auth.md", "/api-reference/auth", "Auth"),
        page("02-faq/billing.md", "/faq/billing", "Billing"),
        page("guides_and-tips/intro.md", "/guides_and-tips/intro", "Intro"),
      ],
      { folderMeta: new Map<string, FolderMeta>() }
    );

    // The numeric prefix orders "FAQ" first and drops out of the label.
    expect(nav.sidebar.map((node) => asGroup(node).label)).toStrictEqual([
      "FAQ",
      "API Reference",
      "Guides And Tips",
    ]);
  });

  it("orders changelog entries newest-first by publish date", () => {
    // Dates deliberately disagree with label order to prove the sort keys on
    // the publish date, not the version string.
    const nav = buildNavigation(
      [
        changelogPage("v6-0-0", "app@6.0.0", "2024-01-01"),
        changelogPage("v5-6-4", "app@5.6.4", "2024-03-01"),
        changelogPage("v5-6-0", "app@5.6.0", "2024-05-01"),
      ],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(labels(group.children)).toStrictEqual([
      "app@5.6.0",
      "app@5.6.4",
      "app@6.0.0",
    ]);
  });
});

describe("buildNavigation — per-group display", () => {
  it("resolves a group's display from folder meta over the global mode", () => {
    const nav = buildNavigation(
      [
        page("guide/setup.md", "/guide/setup", "Setup"),
        page("api/auth.md", "/api/auth", "Auth"),
      ],
      {
        folderMeta: new Map<string, FolderMeta>([
          ["guide", { display: "page" }],
        ]),
      }
    );

    // Groups sort alphabetically: "API" first, then "Guide".
    expect(asGroup(nav.sidebar[1]).display).toBe("page");
    // The sibling group keeps the global mode (default `flat`).
    expect(asGroup(nav.sidebar[0]).display).toBe("flat");
  });

  it("lets index frontmatter sidebar.display beat folder meta", () => {
    const nav = buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide", { display: "page" }),
        page("guide/setup.md", "/guide/setup", "Setup"),
      ],
      {
        folderMeta: new Map<string, FolderMeta>([
          ["guide", { display: "group" }],
        ]),
      }
    );

    const guide = asGroup(nav.sidebar[0]);
    expect(guide.display).toBe("page");
    // The index page still lists first inside the drill-in panel.
    expect(labels(guide.children)).toStrictEqual(["Guide", "Setup"]);
  });

  it("falls back to a non-flat global mode when nothing overrides", () => {
    const nav = buildNavigation(
      [page("guide/setup.md", "/guide/setup", "Setup")],
      { display: "group", folderMeta: empty }
    );

    expect(asGroup(nav.sidebar[0]).display).toBe("group");
  });

  it("does not inherit a group's display into nested subgroups", () => {
    const nav = buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide", { display: "page" }),
        page("guide/advanced/tuning.md", "/guide/advanced/tuning", "Tuning"),
      ],
      { folderMeta: empty }
    );

    const guide = asGroup(nav.sidebar[0]);
    expect(guide.display).toBe("page");
    // The subgroup resolves its own chain and lands on the global default.
    expect(asGroup(guide.children.at(-1))).toHaveProperty("display", "flat");
  });

  it("accepts a meta display on a parenthesized (group) folder", () => {
    const nav = buildNavigation(
      [page("(legal)/privacy.md", "/privacy", "Privacy")],
      {
        folderMeta: new Map<string, FolderMeta>([
          ["(legal)", { display: "page" }],
        ]),
      }
    );

    expect(asGroup(nav.sidebar[0]).display).toBe("page");
  });

  it("applies a hidden index page's display without listing the page", () => {
    const nav = buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide", {
          display: "page",
          hidden: true,
        }),
        page("guide/setup.md", "/guide/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    const guide = asGroup(nav.sidebar[0]);
    expect(guide.display).toBe("page");
    expect(labels(guide.children)).toStrictEqual(["Setup"]);
  });

  it("hoists loose pages above a sibling group overridden to flat", () => {
    const nav = buildNavigation(
      [
        page("guide/advanced/deep.md", "/guide/advanced/deep", "Deep"),
        page("guide/zz-usage.md", "/guide/usage", "Usage"),
      ],
      {
        display: "group",
        folderMeta: new Map<string, FolderMeta>([
          ["guide/advanced", { display: "flat" }],
        ]),
      }
    );

    // "Advanced" renders as a plain flat section header inside the
    // collapsible "Guide" group, so a loose page sorted after it would
    // visually read as its last child — hoist exactly like a flat sidebar.
    const guide = asGroup(nav.sidebar[0]);
    expect(asGroup(guide.children.at(-1)).display).toBe("flat");
    expect(labels(guide.children)).toStrictEqual(["Usage", "Advanced"]);
  });

  it("keeps authored interleaving when no sibling group renders flat", () => {
    const nav = buildNavigation(
      [
        page("guide/alpha/x.md", "/guide/alpha/x", "X"),
        page("guide/zeta.md", "/guide/zeta", "Zeta"),
      ],
      {
        folderMeta: new Map<string, FolderMeta>([
          ["guide", { display: "page" }],
          ["guide/alpha", { display: "group" }],
        ]),
      }
    );

    const guide = asGroup(nav.sidebar[0]);
    expect(guide.display).toBe("page");
    // Inside the drill-in panel the collapsible "Alpha" row is
    // self-delimiting, so the loose page keeps its sorted position after it,
    // exactly as a globally page/group sidebar would order the same tree —
    // even though the global mode here is flat.
    expect(labels(guide.children)).toStrictEqual(["Alpha", "Zeta"]);
  });

  it("warns when a non-index page sets sidebar.display", () => {
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/setup.md", "/guide/setup", "Setup", { display: "page" })],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_SIDEBAR_DISPLAY_IGNORED");
    expect(diagnostics[0]?.file).toBe("/abs/guide/setup.md");
    expect(diagnostics[0]?.message).toContain("guide/setup.md");
  });

  it("warns for a non-index sidebar.display even with an explicit sidebar", () => {
    const diagnostics: Diagnostic[] = [];

    const nav = buildNavigation(
      [page("guide/setup.md", "/guide/setup", "Setup", { display: "page" })],
      { diagnostics, folderMeta: empty, sidebar: ["guide/setup"] }
    );

    // The explicit sidebar still renders unchanged...
    expect(labels(nav.sidebar)).toStrictEqual(["Setup"]);
    // ...but the dead key is flagged instead of silently dropped.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_SIDEBAR_DISPLAY_IGNORED");
    expect(diagnostics[0]?.file).toBe("/abs/guide/setup.md");
  });

  it("does not warn for display on an index page", () => {
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide", { display: "page" }),
        page("guide/setup.md", "/guide/setup", "Setup"),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("warns for an index page's sidebar.display under an explicit sidebar", () => {
    // An explicit config sidebar never reads index frontmatter (or folder
    // meta) display, so the usually-honored placement is dead there too —
    // and the suggestion must point at the config, not at frontmatter.
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/index.md", "/guide", "Guide", { display: "page" })],
      { diagnostics, folderMeta: empty, sidebar: ["guide/index"] }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_SIDEBAR_DISPLAY_IGNORED");
    expect(diagnostics[0]?.message).toContain("explicit navigation.sidebar");
    expect(diagnostics[0]?.suggestion).toContain("navigation.sidebar");
  });

  it("warns for the content root index's sidebar.display", () => {
    // The root is not a sidebar group, so a root index's display configures
    // nothing — the sidebar-wide mode lives in navigation.sidebar.display.
    const diagnostics: Diagnostic[] = [];
    buildNavigation([page("index.md", "/", "Home", { display: "group" })], {
      diagnostics,
      folderMeta: empty,
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_SIDEBAR_DISPLAY_IGNORED");
    expect(diagnostics[0]?.message).toContain("content root");
    expect(diagnostics[0]?.suggestion).toContain("navigation.sidebar.display");
  });
});

describe("buildNavigation — group route paths", () => {
  it("keeps the folder route when the index page is inserted first", () => {
    // index.mdx sorts before its siblings, and an index page's route has no
    // page segment to drop — the group used to get "/" and tab scoping broke.
    const nav = buildNavigation(
      [
        page("guides/index.mdx", "/guides", "Guide Home"),
        page("guides/quickstart.mdx", "/guides/quickstart", "Quickstart"),
      ],
      { folderMeta: empty }
    );

    expect(asGroup(nav.sidebar[0]).path).toBe("/guides");
  });

  it("treats a numeric-prefixed index (01-index) as the folder index", () => {
    // Route mapping strips the ordering prefix before dropping `index`, so
    // `01-index.mdx` routes to the folder — it must sort first (like `index`)
    // and keep the group's route path, not shift it by a phantom page segment.
    const nav = buildNavigation(
      [
        // Inserted first so the group's routePath comes from the index page.
        page("guides/01-index.mdx", "/guides", "Guide Home"),
        page("guides/02-setup.mdx", "/guides/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.path).toBe("/guides");
    expect(labels(group.children)).toStrictEqual(["Guide Home", "Setup"]);
  });

  it("paths nested groups from a nested index page", () => {
    const nav = buildNavigation([page("a/b/index.mdx", "/a/b", "B Home")], {
      folderMeta: empty,
    });

    const a = asGroup(nav.sidebar[0]);
    expect(a.path).toBe("/a");
    expect(asGroup(a.children[0]).path).toBe("/a/b");
  });

  it("skips (group) folders when mapping dirs to route segments", () => {
    const nav = buildNavigation(
      [page("(main)/guides/setup.mdx", "/guides/setup", "Setup")],
      { folderMeta: empty }
    );

    const main = asGroup(nav.sidebar[0]);
    // The wrapper group contributes no route segment and spans the root.
    expect(main.path).toBe("/");
    expect(asGroup(main.children[0]).path).toBe("/guides");
  });

  it("right-aligns a locale/base route prefix onto the folder segments", () => {
    const nav = buildNavigation(
      [
        page("guides/index.mdx", "/fr/guides", "Accueil"),
        page("guides/setup.mdx", "/fr/guides/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    expect(asGroup(nav.sidebar[0]).path).toBe("/fr/guides");
  });
});

describe("buildNavigation — explicit config sidebar", () => {
  const pages = [
    page("index.md", "/", "Home"),
    page("foo.md", "/foo", "Foo"),
    page("bar.md", "/bar", "Bar"),
  ];

  it("resolves string refs, groups, and external links in order", () => {
    const sidebar: SidebarItemConfig[] = [
      "index",
      "/foo",
      { items: ["/bar"], label: "Group" },
      { href: "https://x.com", label: "External" },
    ];

    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });

    expect(labels(nav.sidebar)).toStrictEqual([
      "Home",
      "Foo",
      "Group",
      "External",
    ]);
    expect(labels(asGroup(nav.sidebar[2]).children)).toStrictEqual(["Bar"]);
    const external = asPage(nav.sidebar[3]);
    expect(external.route).toBe("https://x.com");
    expect(external.pageId).toBe("");
  });

  it("drops an object item with no ref, root, href, or items", () => {
    // A label-only entry names nothing navigable, so it can't become a node.
    const sidebar: SidebarItemConfig[] = [{ label: "Dangling" }, "/foo"];
    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });
    expect(labels(nav.sidebar)).toStrictEqual(["Foo"]);
  });

  it("normalizes index refs and drops refs with no matching page", () => {
    const sidebar: SidebarItemConfig[] = ["index", "foo/index", "/bar", "nope"];
    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });
    // "foo/index" → /foo, "nope" → /nope (unmatched, dropped).
    expect(labels(nav.sidebar)).toStrictEqual(["Home", "Foo", "Bar"]);
  });

  it("resolves a trailing-slash ref to its slashless route", () => {
    // Routes are stored slashless (`/foo`, not `/foo/`); a hand-written
    // `"foo/"` ref must still find its page instead of being dropped.
    const nav = buildNavigation(pages, {
      folderMeta: empty,
      sidebar: ["foo/", "/bar/"],
    });

    expect(labels(nav.sidebar)).toStrictEqual(["Foo", "Bar"]);
  });

  it("normalizes a leading-slash /index ref to the root route", () => {
    // "/index" used to trim to "" and emit a link to nowhere.
    const nav = buildNavigation(pages, {
      folderMeta: empty,
      sidebar: ["/index"],
    });

    const home = asPage(nav.sidebar[0]);
    expect(home.route).toBe("/");
  });

  it("passes tabs through unchanged", () => {
    const tabs = [{ label: "Docs", path: "/docs" }];

    const nav = buildNavigation(pages, {
      folderMeta: empty,
      sidebar: [],
      tabs,
    });

    expect(nav.tabs).toStrictEqual(tabs);
    expect(nav.sidebar).toStrictEqual([]);
  });

  it("passes featured links through on both build paths", () => {
    const featured = [
      { href: "https://blog.example.com", icon: "newspaper", label: "Blog" },
      { href: "/contact", label: "Contact" },
    ];

    // Config-sidebar path.
    expect(
      buildNavigation(pages, { featured, folderMeta: empty, sidebar: [] })
        .featured
    ).toStrictEqual(featured);
    // Generated (filesystem) path.
    expect(
      buildNavigation(pages, { featured, folderMeta: empty }).featured
    ).toStrictEqual(featured);
    // Defaults to empty when omitted.
    expect(
      buildNavigation(pages, { folderMeta: empty }).featured
    ).toStrictEqual([]);
  });

  it("resolves a group's root ref to a real page route", () => {
    const sidebar: SidebarItemConfig[] = [
      { items: ["/bar"], label: "Group", root: "/foo" },
    ];

    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });
    const group = asGroup(nav.sidebar[0]);
    // routeForRef maps the ref through byRoute to the page's route.
    expect(group.route).toBe("/foo");
  });

  it("inherits a config group's directory mode into nested groups", () => {
    const sidebar: SidebarItemConfig[] = [
      {
        directory: "card",
        items: [
          { items: ["/bar"], label: "Inner" },
          { directory: "none", items: ["/bar"], label: "Off" },
        ],
        label: "Outer",
        root: "/foo",
      },
      { items: ["/bar"], label: "Plain" },
    ];

    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });
    const outer = asGroup(nav.sidebar[0]);
    expect(outer.directory).toBe("card");
    expect(asGroup(outer.children[0]).directory).toBe("card");
    expect(asGroup(outer.children[1]).directory).toBe("none");
    expect(asGroup(nav.sidebar[1]).directory).toBeUndefined();
  });

  it("stamps the global display on config groups unless overridden", () => {
    const sidebar: SidebarItemConfig[] = [
      { items: ["/bar"], label: "Drill" },
      { display: "flat", items: ["/foo"], label: "Flat" },
    ];

    const nav = buildNavigation(pages, {
      display: "page",
      folderMeta: empty,
      sidebar,
    });

    expect(asGroup(nav.sidebar[0]).display).toBe("page");
    expect(asGroup(nav.sidebar[1]).display).toBe("flat");
  });

  it("renders a root-only item as a page, matched or unmatched", () => {
    const sidebar: SidebarItemConfig[] = [
      { label: "Matched", root: "/foo" },
      { label: "Unmatched", root: "/missing" },
    ];

    const nav = buildNavigation(pages, { folderMeta: empty, sidebar });

    const matched = asPage(nav.sidebar[0]);
    expect(matched.label).toBe("Matched");
    expect(matched.route).toBe("/foo");
    expect(matched.pageId).toBe("foo.md");

    const unmatched = asPage(nav.sidebar[1]);
    expect(unmatched.route).toBe("/missing");
    expect(unmatched.pageId).toBe("");
  });
});

const withIcons = (
  id: string,
  route: string,
  meta: PageMetaInput
): PageRecord => ({
  ...page(id, route, id),
  meta: pageMetaSchema.parse(meta),
});

describe("buildNavigation — page icons", () => {
  it("falls back to the top-level icon shorthand when sidebar.icon is unset", () => {
    const nav = buildNavigation(
      [withIcons("install.md", "/install", { icon: "download" })],
      { folderMeta: empty }
    );

    expect(asPage(nav.sidebar[0]).icon).toBe("download");
  });

  it("prefers sidebar.icon over the top-level icon", () => {
    const nav = buildNavigation(
      [
        withIcons("install.md", "/install", {
          icon: "download",
          sidebar: { icon: "rocket" },
        }),
      ],
      { folderMeta: empty }
    );

    expect(asPage(nav.sidebar[0]).icon).toBe("rocket");
  });

  it("reads the top-level icon for an explicit-config sidebar page ref", () => {
    const nav = buildNavigation(
      [withIcons("install.md", "/install", { icon: "download" })],
      { folderMeta: empty, sidebar: ["install"] }
    );

    expect(asPage(nav.sidebar[0]).icon).toBe("download");
  });
});

describe("buildNavigation — index title / folder meta title diagnostics", () => {
  it("warns when a hidden index page's title diverges from its folder's meta.title", () => {
    // With its own row hidden, the linked group header is the page's only
    // sidebar label, so the header and the page's own title disagree.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/index.md", "/guide", "Guide Home", { hidden: true })],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_NAV_INDEX_TITLE_MISMATCH");
    expect(diagnostics[0]?.message).toContain('"Guide Home"');
    expect(diagnostics[0]?.message).toContain('"Guides"');
  });

  it("names only ways out that clear the warning under --strict", () => {
    // `validate --strict` fails on any warning, so "leave it if intentional"
    // is no way out. Each one the suggestion names must clear it.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/index.md", "/guide", "Guide Home", { hidden: true })],
      { diagnostics, folderMeta }
    );
    const suggestion = diagnostics[0]?.suggestion ?? "";
    expect(suggestion).not.toContain("leave it");
    expect(suggestion).toContain("so they match");
    expect(suggestion).toContain('sidebar.label to "Guides"');
    expect(suggestion).toContain("remove sidebar.hidden");
  });

  it("does not claim the <title> shows the page title when seo.title replaces it", () => {
    // The built <title> reads seo.title ("Guides"), while the heading still
    // reads the page's own title, so the warning stands, but its message must
    // not say the <title> does.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        {
          ...page("guide/index.md", "/guide", "Guide Home"),
          meta: pageMetaSchema.parse({
            seo: { title: "Guides" },
            sidebar: { hidden: true },
            title: "Guide Home",
          }),
        },
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).not.toContain("<title>");
    expect(diagnostics[0]?.message).toContain(
      '"Guides" is the only sidebar label it has'
    );
  });

  it("does not warn when the index page's sidebar.label names the folder title", () => {
    // sidebar.label is how any page keeps a title apart from its sidebar
    // label; on a hidden index it says the header is the label it means.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide Home", {
          hidden: true,
          label: "Guides",
        }),
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("warns when the index page's sidebar.label names neither title", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/index.md", "/guide", "Guide Home", {
          hidden: true,
          label: "Guide",
        }),
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_NAV_INDEX_TITLE_MISMATCH");
  });

  it("does not warn when the index page's own row is visible", () => {
    // The row shows the page's own label beneath the linked header ("CLI"
    // over "Overview"), so the sidebar already carries both titles.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation([page("guide/index.md", "/guide", "Guide Home")], {
      diagnostics,
      folderMeta,
    });
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn when the index page's title already matches", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/index.md", "/guide", "Guides", { hidden: true })],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn when the folder has no explicit meta.title", () => {
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/index.md", "/guide", "Guide Home", { hidden: true })],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn about a non-index page's title diverging from the group", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [page("guide/setup.md", "/guide/setup", "Setup", { hidden: true })],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn when the index page has no explicit frontmatter title", () => {
    // No frontmatter `title` — `title` here simulates a derived value (from an
    // H1 or the filename), which almost never coincidentally matches a custom
    // folder title. Flagging that would be noise on exactly the plain-landing
    // -page case least worth warning about.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        {
          anchors: [],
          contentType: "doc",
          format: "mdx",
          groups: [],
          headings: [],
          id: "guide/index.md",
          links: [],
          locale: "",
          meta: pageMetaSchema.parse({ sidebar: { hidden: true } }),
          navPath: "guide/index.md",
          route: "/guide",
          segments: [],
          source: { name: "filesystem", ref: "guide/index.md" },
          sourcePath: "/abs/guide/index.md",
          title: "Index",
          translationKey: "/guide",
          version: "",
          versionKey: "/guide",
        },
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn about the root group's meta.title (never rendered as a label)", () => {
    const folderMeta = new Map<string, FolderMeta>([["", { title: "Home" }]]);
    const diagnostics: Diagnostic[] = [];
    buildNavigation([page("index.md", "/", "Welcome", { hidden: true })], {
      diagnostics,
      folderMeta,
    });
    expect(diagnostics).toHaveLength(0);
  });

  it("warns for a sidebar-hidden index page without leaking it into the tree", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];

    const nav = buildNavigation(
      [page("guide/index.md", "/guide", "Guide Home", { hidden: true })],
      { diagnostics, folderMeta }
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_NAV_INDEX_TITLE_MISMATCH");
    // Hidden means hidden: the diagnostic must not leak the page into the tree.
    expect(nav.sidebar).toHaveLength(0);
  });

  it("does not warn about a fallback-filled index page (its title belongs to another locale)", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { title: "Guides" }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        {
          ...page("guide/index.md", "/guide", "Guide Home", { hidden: true }),
          fallback: true,
        },
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(0);
  });
});

const undated = (ref: string, title: string): PageRecord => ({
  ...changelogPage(ref, title, "2024-01-01"),
  meta: pageMetaSchema.parse({ type: "changelog" }),
});

describe("buildNavigation — duplicate sidebar order diagnostics", () => {
  it("warns when two pages share an explicit sidebar.order", () => {
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/alpha.md", "/guide/alpha", "Alpha", { order: 1 }),
        page("guide/beta.md", "/guide/beta", "Beta", { order: 1 }),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_DUPLICATE_SIDEBAR_ORDER");
    expect(diagnostics[0]?.message).toContain('"Alpha"');
    expect(diagnostics[0]?.message).toContain('"Beta"');
    // Anchored to the first tied page's source file.
    expect(diagnostics[0]?.file).toBe("/abs/guide/alpha.md");
  });

  it("lists a three-way tie with commas", () => {
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/a.md", "/guide/a", "A", { order: 2 }),
        page("guide/b.md", "/guide/b", "B", { order: 2 }),
        page("guide/c.md", "/guide/c", "C", { order: 2 }),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('"A", "B", and "C" all have');
  });

  it("warns when two folders share a folder-meta order", () => {
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { order: 4 }],
      ["reference", { order: 4 }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/setup.md", "/guide/setup", "Setup"),
        page("reference/api.md", "/reference/api", "Api"),
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("BLUME_DUPLICATE_SIDEBAR_ORDER");
    // A folder-only tie has no single source file to anchor to.
    expect(diagnostics[0]?.file).toBeUndefined();
  });

  it("does not warn when both sides fall back to the default order", () => {
    // Neither page has a numeric prefix or explicit order — both land on the
    // same fallback order and sort alphabetically, which is intentional.
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/alpha.md", "/guide/alpha", "Alpha"),
        page("guide/beta.md", "/guide/beta", "Beta"),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not throw when no diagnostics sink is passed", () => {
    expect(() =>
      buildNavigation(
        [
          page("guide/alpha.md", "/guide/alpha", "Alpha", { order: 1 }),
          page("guide/beta.md", "/guide/beta", "Beta", { order: 1 }),
        ],
        { folderMeta: empty }
      )
    ).not.toThrow();
  });

  it("does not warn when two changelog entries share a publish date", () => {
    // The order is derived from the date, not chosen by the author, so a
    // same-day release pair isn't a duplicate-order authoring mistake.
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        changelogPage("app-1", "app@1.0.1", "2024-01-01"),
        changelogPage("app-2", "app@1.0.2", "2024-01-01"),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn for undated changelog entries with date-prefixed filenames", () => {
    // With no date, the order falls back to the numeric filename prefix — a
    // date stamp (`2024-...`), not an authored rank, so the tie isn't flagged.
    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        undated("2024-01-05-first", "app@1.0.0"),
        undated("2024-01-09-second", "app@1.1.0"),
      ],
      { diagnostics, folderMeta: empty }
    );
    expect(diagnostics).toHaveLength(0);
  });

  it("does not warn when a folder-meta pages[] rank meets an explicit sidebar.order", () => {
    // "alpha" gets rank 0 from meta.pages; "beta" separately claims order 0
    // via its own frontmatter. A rank is a list position, not a number the
    // author picked, so the two never conflict.
    const folderMeta = new Map<string, FolderMeta>([
      ["guide", { pages: ["alpha"] }],
    ]);

    const diagnostics: Diagnostic[] = [];
    buildNavigation(
      [
        page("guide/alpha.md", "/guide/alpha", "Alpha"),
        page("guide/beta.md", "/guide/beta", "Beta", { order: 0 }),
      ],
      { diagnostics, folderMeta }
    );
    expect(diagnostics).toStrictEqual([]);
  });
});

describe("navigation.sidebar config schema", () => {
  it("defaults to flat display with no explicit items", () => {
    const config = blumeConfigSchema.parse({});
    expect(config.navigation.sidebar).toStrictEqual({ display: "flat" });
  });

  it("normalizes a bare array to { display: 'flat', items }", () => {
    const config = blumeConfigSchema.parse({
      navigation: { sidebar: ["intro"] },
    });

    expect(config.navigation.sidebar).toStrictEqual({
      display: "flat",
      items: ["intro"],
    });
  });

  it("accepts an object with a global display mode", () => {
    const config = blumeConfigSchema.parse({
      navigation: { sidebar: { display: "group" } },
    });

    expect(config.navigation.sidebar).toStrictEqual({ display: "group" });
  });
});

describe("buildNavigation — basePath", () => {
  // Content routes arrive already based (from normalize); config paths are
  // authored as if mounted at root and are based here.
  const pages = [page("foo.md", "/docs/foo", "Foo")];

  it("bases config tabs, featured, and selector paths, leaving externals", () => {
    const nav = buildNavigation(pages, {
      basePath: "/docs",
      featured: [
        { href: "/changelog", label: "Changelog" },
        { href: "https://x.com", label: "External" },
      ],
      folderMeta: empty,
      selectors: [
        { items: [{ label: "v1", path: "/v1" }], kind: "version", label: "v2" },
      ],
      tabs: [
        {
          items: [{ label: "Guide", path: "/guide" }],
          label: "Docs",
          path: "/",
        },
        { label: "Blog", path: "https://blog.example.com" },
        { href: "/changelog", label: "Changelog", path: "/changelog" },
        {
          href: "https://releases.example.com",
          label: "Releases",
          path: "/releases",
        },
      ],
    });

    expect(nav.featured.map((link) => link.href)).toStrictEqual([
      "/docs/changelog",
      "https://x.com",
    ]);
    expect(nav.selectors[0]?.items?.[0]?.path).toBe("/docs/v1");
    expect(nav.tabs[0]?.path).toBe("/docs");
    expect(nav.tabs[0]?.items?.[0]?.path).toBe("/docs/guide");
    expect(nav.tabs[1]?.path).toBe("https://blog.example.com");
    // A declared href is a route like any other: it carries the base too.
    expect(nav.tabs[2]?.href).toBe("/docs/changelog");
    // An external declared href is left alone, like an external tab path.
    expect(nav.tabs[3]?.href).toBe("https://releases.example.com");
  });

  it("bases explicit-sidebar refs, hrefs, and unmatched fallbacks", () => {
    const sidebar: SidebarItemConfig[] = [
      // A base-less string ref still resolves to the based page route.
      "foo",
      { href: "/external-page", label: "Ext" },
      { items: [], label: "Missing", root: "/nope" },
    ];

    const nav = buildNavigation(pages, {
      basePath: "/docs",
      folderMeta: empty,
      sidebar,
    });

    expect(asPage(nav.sidebar[0]).route).toBe("/docs/foo");
    expect(asPage(nav.sidebar[1]).route).toBe("/docs/external-page");
    // An unmatched group `root` falls back to the based ref.
    expect(asGroup(nav.sidebar[2]).route).toBe("/docs/nope");
  });
});

describe("buildNavigation — generated group links", () => {
  it("links a group row to its folder's index page", () => {
    const nav = buildNavigation(
      [
        page("guides/index.mdx", "/guides", "Guides"),
        page("guides/setup.mdx", "/guides/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.route).toBe("/guides");
    // The index page keeps its own row: existing sidebars and pagination
    // order stay as they were, and only the header gains the link.
    expect(labels(group.children)).toStrictEqual(["Guides", "Setup"]);
  });

  it("leaves an index-less group unlinked so the row never 404s", () => {
    const nav = buildNavigation(
      [page("guides/setup.mdx", "/guides/setup", "Setup")],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.path).toBe("/guides");
    expect(group.route).toBeUndefined();
  });

  it("keeps the header link when the index row is hidden", () => {
    // Hiding the index page is how a site drops the duplicate label under a
    // linked header, so the link has to survive the hidden filter.
    const nav = buildNavigation(
      [
        page("guides/index.mdx", "/guides", "Guides", { hidden: true }),
        page("guides/setup.mdx", "/guides/setup", "Setup"),
      ],
      { folderMeta: empty }
    );

    const group = asGroup(nav.sidebar[0]);
    expect(group.route).toBe("/guides");
    expect(labels(group.children)).toStrictEqual(["Setup"]);
  });

  it("links nested groups and never the content root", () => {
    const nav = buildNavigation(
      [
        page("index.mdx", "/", "Home"),
        page("a/index.mdx", "/a", "A"),
        page("a/b/index.mdx", "/a/b", "B"),
      ],
      { folderMeta: empty }
    );

    // The root is not a group; its index stays a plain page row.
    expect(asPage(nav.sidebar[0]).route).toBe("/");
    const a = asGroup(nav.sidebar[1]);
    expect(a.route).toBe("/a");
    expect(asGroup(a.children[1]).route).toBe("/a/b");
  });

  it("lets a tab land on a hidden index page through the group link", () => {
    // Before the group carried the index route, hiding the index row made the
    // tab fall back to the section's first page.
    const nav = buildNavigation(
      [
        page("docs/index.mdx", "/docs", "Docs", { hidden: true }),
        page("docs/setup.mdx", "/docs/setup", "Setup"),
      ],
      { folderMeta: empty, tabs: [{ label: "Docs", path: "/docs" }] }
    );

    expect(nav.tabs[0]?.href).toBeUndefined();
  });

  it("still resolves a tab to a page nested inside an unlinked group", () => {
    // The parent folder has no index, so the match comes from walking its
    // children rather than from the group row itself.
    const nav = buildNavigation(
      [page("docs/setup.mdx", "/docs/setup", "Setup")],
      { folderMeta: empty, tabs: [{ label: "Setup", path: "/docs/setup" }] }
    );

    expect(nav.tabs[0]?.href).toBeUndefined();
  });
});

describe("scanProject changelog tab", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      dirs.map((dir) => rm(dir, { force: true, recursive: true }))
    );
  });

  it("points a /changelog tab at the generated index, not the newest entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "blume-nav-"));
    dirs.push(root);
    await mkdir(join(root, "docs", "changelog"), { recursive: true });
    await writeFile(
      join(root, "docs", "index.mdx"),
      "---\ntitle: Home\n---\n# Home\n"
    );
    await writeFile(
      join(root, "docs", "changelog", "v1.mdx"),
      "---\ntitle: v1.0.0\ntype: changelog\ndate: 2026-06-20\n---\nFirst release.\n"
    );
    await writeFile(
      join(root, "blume.config.ts"),
      `export default {
        navigation: { tabs: [{ label: "Changelog", path: "/changelog" }] },
      };\n`
    );

    const project = await scanProject(root, { mode: "build" });
    const [tab] = project.graph.navigation.tabs;
    expect(tab?.path).toBe("/changelog");
    expect(tab?.href).toBeUndefined();
  });

  it("points a /changelog tab at the generated index under a basePath", async () => {
    // The generated index is served at `/changelog` whatever the basePath,
    // while the tab path is rebased to `/docs/changelog`, which no page backs.
    const root = await mkdtemp(join(tmpdir(), "blume-nav-"));
    dirs.push(root);
    await mkdir(join(root, "docs", "changelog"), { recursive: true });
    await writeFile(
      join(root, "docs", "index.mdx"),
      "---\ntitle: Home\n---\n# Home\n"
    );
    await writeFile(
      join(root, "docs", "changelog", "v1.mdx"),
      "---\ntitle: v1.0.0\ntype: changelog\ndate: 2026-06-20\n---\nFirst release.\n"
    );
    await writeFile(
      join(root, "blume.config.ts"),
      `export default {
        basePath: "/docs",
        navigation: { tabs: [{ label: "Changelog", path: "/changelog" }] },
      };\n`
    );

    const project = await scanProject(root, { mode: "build" });
    const [tab] = project.graph.navigation.tabs;
    expect(tab?.path).toBe("/docs/changelog");
    expect(tab?.href).toBe("/changelog");
  });
});
