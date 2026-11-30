import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import { dirname, join } from "pathe";

import { buildRawMarkdown } from "../src/ai/markdown.ts";
import { includeHmrPlugin } from "../src/astro/include-hmr.ts";
import { blumeIntegration } from "../src/astro/integration.ts";
import {
  advanceHtmlCommentState,
  buildIncludeGraph,
  expandIncludes,
  expandIncludeTarget,
  hasIncludeStatements,
  matchIncludeStatement,
  parseIncludeLine,
  parseIncludeStatement,
  withDefinitions,
} from "../src/core/includes.ts";
import { validateLinks } from "../src/core/links.ts";
import { scanProject } from "../src/core/project-graph.ts";
import {
  extractHeadings,
  linkDefinitions,
  normalizeEntry,
} from "../src/core/sources/normalize.ts";
import { readExpandedEntryText } from "../src/core/sources/read.ts";
import type { ContentSource } from "../src/core/sources/types.ts";
import type { PageRecord } from "../src/core/types.ts";
import { includePlugin } from "../src/markdown/include.ts";
import {
  blumeMarkdownProcessor,
  blumeMdxProcessor,
} from "../src/markdown/index.ts";
import type { MdastNode } from "../src/markdown/mdast.ts";
import { buildSearchDocuments } from "../src/search/documents.ts";

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const fixture = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "blume-includes-"));
  dirs.push(root);
  await Promise.all(
    Object.entries(files).map(async ([rel, content]) => {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    })
  );

  return root;
};

describe("hasIncludeStatements", () => {
  it("pre-filters on the opening tag", () => {
    expect(hasIncludeStatements("<include>./x.md</include>")).toBe(true);
    expect(hasIncludeStatements("plain text")).toBe(false);
  });
});

describe("parseIncludeStatement", () => {
  it("parses a bare statement", () => {
    expect(parseIncludeStatement("<include>./a.mdx</include>")).toEqual({
      attributes: {},
      target: "./a.mdx",
    });
  });

  it("parses lang and meta in either quote style", () => {
    expect(
      parseIncludeStatement(
        `<include lang="ts" meta='title="x.ts"'>./x.ts</include>`
      )
    ).toEqual({
      attributes: { lang: "ts", meta: 'title="x.ts"' },
      target: "./x.ts",
    });
  });

  it("reads other valued attributes as props, and ignores bare ones", () => {
    expect(
      parseIncludeStatement(
        "<include cwd other=\"1\" plan='Pro'>./a.md</include>"
      )
    ).toEqual({
      attributes: { props: { other: "1", plan: "Pro" } },
      target: "./a.md",
    });
  });

  it("trims whitespace around the target and close tag", () => {
    expect(parseIncludeStatement("<include> ./a.md </include >")).toEqual({
      attributes: {},
      target: "./a.md",
    });
  });

  it("rejects prose, inline usage, and empty targets", () => {
    expect(parseIncludeStatement("use <include> to embed")).toBeNull();
    expect(parseIncludeStatement("<include></include>")).toBeNull();
    expect(parseIncludeStatement("plain line")).toBeNull();
  });

  it("rejects an unclosed statement with a long space run in linear time", () => {
    // The target's ends are pinned to non-space characters so the trailing
    // run is consumed by one `\s*` alone — a lazy target overlapping it
    // backtracked quadratically here (CodeQL js/polynomial-redos), taking
    // seconds at this length; the suite would hang rather than pass.
    expect(
      parseIncludeStatement(`<include>!${" ".repeat(100_000)}`)
    ).toBeNull();
  });
});

describe("matchIncludeStatement", () => {
  it("reads a one-line statement, and nothing that isn't one", () => {
    expect(
      matchIncludeStatement(["<include>./a.md</include>"], 0, "md")
    ).toMatchObject({ end: 0, kind: "statement" });
    expect(matchIncludeStatement(["Prose."], 0, "md")).toEqual({
      kind: "none",
    });
    expect(matchIncludeStatement(["<includes>"], 0, "md")).toEqual({
      kind: "none",
    });
  });

  it("reads a statement wrapped by a formatter", () => {
    const lines = [
      "<include",
      '  lang="ts"',
      "  meta='title=\"a.ts\"'",
      ">",
      "  ./a.ts",
      "</include>",
    ];

    expect(matchIncludeStatement(lines, 0, "mdx")).toEqual({
      end: 5,
      kind: "statement",
      statement: {
        attributes: { lang: "ts", meta: 'title="a.ts"' },
        target: "./a.ts",
      },
    });
  });

  it("calls an unclosed, broken-up, or unreadable statement malformed", () => {
    expect(matchIncludeStatement(["<include>", "./a.md"], 0, "md")).toEqual({
      kind: "malformed",
    });
    expect(
      matchIncludeStatement(["<include>", "", "./a.md", "</include>"], 0, "md")
    ).toEqual({ kind: "malformed" });
    expect(
      matchIncludeStatement(
        ["<include Lang=x>", "./a.md", "</include>"],
        0,
        "md"
      )
    ).toEqual({ kind: "malformed" });

    const long = [
      "<include>",
      ...Array.from({ length: 10 }, () => "x"),
      "</include>",
    ];

    expect(matchIncludeStatement(long, 0, "md")).toEqual({ kind: "malformed" });
  });

  it("treats a .md line indented like code as code, never a statement", () => {
    expect(
      matchIncludeStatement(["    <include>./a.md</include>"], 0, "md")
    ).toEqual({ kind: "none" });
    expect(
      matchIncludeStatement(["    <include>./a.md</include>"], 0, "mdx")
    ).toMatchObject({ kind: "statement" });
  });
});

describe("expandIncludes — wrapped and malformed statements", () => {
  it("splices a wrapped statement whole", async () => {
    const root = await fixture({ "code.ts": "const a = 1;\n", "p.mdx": "u" });

    const body = [
      "Intro.",
      "",
      '<include lang="ts" meta=\'title="code.ts"\'>',
      "  ./code.ts",
      "</include>",
      "After.",
    ].join("\n");

    const result = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "p.mdx"),
    });

    expect(result.errors).toEqual([]);
    expect(result.text).toContain('```ts title="code.ts"');
    expect(result.text).toContain("const a = 1;");
    expect(result.text).not.toContain("<include");
    expect(result.text).not.toContain("./code.ts");
    expect(result.text).toContain("After.");
  });

  it("keeps every line of a wrapped statement whose target fails", async () => {
    const root = await fixture({ "p.md": "u" });

    const result = await expandIncludes(
      "<include>\n  ./gone.md\n</include>\n",
      {
        contentRoot: root,
        sourcePath: join(root, "p.md"),
      }
    );

    expect(result.errors[0]).toMatchObject({
      code: "BLUME_INCLUDE_NOT_FOUND",
      line: 1,
    });
    expect(result.text).toBe("<include>\n  ./gone.md\n</include>\n");
  });

  it("warns on a statement it can't read, at the line that opens it", async () => {
    const root = await fixture({ "p.md": "u" });

    const result = await expandIncludes("Intro.\n\n<include>\n./a.md\n", {
      contentRoot: root,
      sourcePath: join(root, "p.md"),
    });

    expect(result.errors).toEqual([
      expect.objectContaining({
        code: "BLUME_INCLUDE_MALFORMED",
        file: join(root, "p.md"),
        line: 3,
        severity: "warning",
      }),
    ]);
    expect(result.text).toContain("<include>");
  });

  it("says props are read when an unquoted attribute breaks a statement", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "{{plan}}\n" });

    const result = await expandIncludes(
      "<include plan=Pro>./s.md</include>\n",
      {
        contentRoot: root,
        sourcePath: join(root, "p.md"),
      }
    );

    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_MALFORMED");
    // Include props exist, so "only lang and meta are read" would mislead.
    expect(result.errors[0]?.suggestion).toContain(
      "any other is a prop the included file reads as {{name}}"
    );
  });

  it("leaves a code include's {{name}} alone: props reach .md and .mdx only", async () => {
    const root = await fixture({
      "p.md": "u",
      "plan.ts": 'export const plan = "{{plan}}";\n',
    });

    const result = await expandIncludes(
      '<include plan="Pro">./plan.ts</include>\n',
      { contentRoot: root, sourcePath: join(root, "p.md") }
    );

    expect(result.errors).toEqual([]);
    expect(result.text).toContain('export const plan = "{{plan}}";');
  });

  it("leaves a wrapped statement folded into a setext heading alone", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const result = await expandIncludes(
      "<include>\n./s.md\n</include>\n===\n",
      {
        contentRoot: root,
        sourcePath: join(root, "p.md"),
      }
    );

    expect(result.errors).toEqual([]);
    expect(result.text).not.toContain("Spliced.");
  });
});

describe("expandIncludes", () => {
  it("splices a partial with its front matter stripped", async () => {
    const root = await fixture({
      "_snippets/shared.mdx": "---\ntitle: ignored\n---\n## Shared\n\nBody.\n",
      "page.mdx":
        "# Page\n\n<include>./_snippets/shared.mdx</include>\n\nAfter.\n",
    });

    const result = await expandIncludes(
      "# Page\n\n<include>./_snippets/shared.mdx</include>\n\nAfter.\n",
      { contentRoot: root, sourcePath: join(root, "page.mdx") }
    );

    expect(result.errors).toEqual([]);
    expect(result.text).toContain("## Shared");
    expect(result.text).not.toContain("title: ignored");
    expect(result.text).not.toContain("<include>");
    expect(result.includes).toEqual([join(root, "_snippets", "shared.mdx")]);
  });

  it("maps expanded lines back to their origin file and raw line", async () => {
    const root = await fixture({
      "_snippets/shared.mdx": "---\ntitle: t\n---\nShared line.\n",
      "page.mdx": "unused",
    });

    const body = "Intro.\n\n<include>./_snippets/shared.mdx</include>\n";

    const result = await expandIncludes(body, {
      contentRoot: root,
      lineOffset: 3,
      sourcePath: join(root, "page.mdx"),
    });

    const lines = result.text.split("\n");
    // The includer's own lines shift by the front matter offset.
    expect(result.origins[lines.indexOf("Intro.")]).toEqual({
      file: join(root, "page.mdx"),
      line: 4,
    });
    // The partial's line points at its own raw file line (after its FM).
    expect(result.origins[lines.indexOf("Shared line.")]).toEqual({
      file: join(root, "_snippets", "shared.mdx"),
      line: 4,
    });
  });

  it("pads blank lines only against non-blank neighbors", async () => {
    const root = await fixture({
      "page.md": "unused",
      "s.md": "spliced\n",
    });

    const padded = await expandIncludes(
      "before\n<include>./s.md</include>\nafter",
      { contentRoot: root, sourcePath: join(root, "page.md") }
    );

    expect(padded.text).toBe("before\n\nspliced\n\nafter");

    const unpadded = await expandIncludes(
      "before\n\n<include>./s.md</include>",
      { contentRoot: root, sourcePath: join(root, "page.md") }
    );

    expect(unpadded.text).toBe("before\n\nspliced");
  });

  it("leaves statements inside fenced code untouched", async () => {
    const root = await fixture({ "page.md": "unused" });
    const body = "```md\n<include>./x.md</include>\n```\n";

    const result = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(result.text).toBe(body);
    expect(result.errors).toEqual([]);
  });

  it("expands nested includes and records them all", async () => {
    const root = await fixture({
      "a.mdx": "A top.\n\n<include>./nested/b.mdx</include>\n",
      "nested/b.mdx": "B body.\n",
      "page.mdx": "unused",
    });

    const result = await expandIncludes("<include>./a.mdx</include>\n", {
      contentRoot: root,
      sourcePath: join(root, "page.mdx"),
    });

    expect(result.text).toContain("A top.");
    expect(result.text).toContain("B body.");
    expect(result.includes.toSorted()).toEqual([
      join(root, "a.mdx"),
      join(root, "nested", "b.mdx"),
    ]);
  });

  it("reports a cycle and keeps the closing statement verbatim", async () => {
    const root = await fixture({
      "a.mdx": "<include>./b.mdx</include>\n",
      "b.mdx": "<include>./a.mdx</include>\n",
      "page.mdx": "unused",
    });

    const result = await expandIncludes("<include>./a.mdx</include>\n", {
      contentRoot: root,
      sourcePath: join(root, "page.mdx"),
    });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_CYCLE");
    expect(result.errors[0]?.file).toBe(join(root, "b.mdx"));
    expect(result.text).toContain("<include>./a.mdx</include>");
  });

  it("reports a missing target at the statement's raw line", async () => {
    const root = await fixture({ "page.mdx": "unused" });

    const result = await expandIncludes("x\n<include>./gone.mdx</include>\n", {
      contentRoot: root,
      lineOffset: 2,
      sourcePath: join(root, "page.mdx"),
    });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_NOT_FOUND");
    expect(result.errors[0]?.line).toBe(4);
    expect(result.text).toContain("<include>./gone.mdx</include>");
  });

  it("rejects targets that resolve outside the content root", async () => {
    const root = await fixture({ "docs/page.mdx": "unused" });

    const result = await expandIncludes("<include>../secret.md</include>\n", {
      contentRoot: join(root, "docs"),
      sourcePath: join(root, "docs", "page.mdx"),
    });

    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_OUTSIDE_ROOT");
  });

  it("resolves /-leading targets from the content root", async () => {
    const root = await fixture({
      "docs/deep/page.md": "unused",
      "shared/tip.md": "Root tip.\n",
    });

    const result = await expandIncludes("<include>/shared/tip.md</include>\n", {
      contentRoot: root,
      sourcePath: join(root, "docs", "deep", "page.md"),
    });

    expect(result.text).toContain("Root tip.");
  });

  it("skips containment when no content root is configured", async () => {
    const root = await fixture({
      "docs/page.md": "unused",
      "outside.md": "Outside body.\n",
    });

    const result = await expandIncludes("<include>../outside.md</include>\n", {
      sourcePath: join(root, "docs", "page.md"),
    });

    expect(result.text).toContain("Outside body.");
  });

  it("embeds a non-markdown target as a fenced code block", async () => {
    const root = await fixture({
      "example.ts": "const x = `a`;\n",
      "page.mdx": "unused",
    });

    const result = await expandIncludes(
      `<include meta='title="example.ts"'>./example.ts</include>\n`,
      { contentRoot: root, sourcePath: join(root, "page.mdx") }
    );

    expect(result.text).toContain(
      '```ts title="example.ts"\nconst x = `a`;\n```'
    );
  });

  it("extends the fence past the content's longest backtick run", async () => {
    const root = await fixture({
      "page.mdx": "unused",
      "sample.md": "````md\nnested\n````\n",
    });

    const result = await expandIncludes(
      '<include lang="md">./sample.md</include>\n',
      { contentRoot: root, sourcePath: join(root, "page.mdx") }
    );

    expect(result.text).toContain("`````md\n````md\nnested\n````\n`````");
  });

  it("falls back to a text fence for extension-less targets", async () => {
    const root = await fixture({ Procfile: "web: bun start\n", "p.md": "u" });

    const result = await expandIncludes("<include>./Procfile</include>\n", {
      contentRoot: root,
      sourcePath: join(root, "p.md"),
    });

    expect(result.text).toContain("```text\nweb: bun start\n```");
  });

  it("rebases a partial's relative images into the includer's directory", async () => {
    const root = await fixture({
      "_snippets/tip.mdx": [
        "![local](./diagram.png)",
        "![up](../assets/up.png)",
        "![abs](/public.png)",
        "![web](https://x.dev/i.png)",
        "`![code](./skip.png)`",
        "```",
        "![fenced](./skip.png)",
        "```",
        "",
      ].join("\n"),
      "page.mdx": "unused",
    });

    const result = await expandIncludes(
      "<include>./_snippets/tip.mdx</include>\n",
      { contentRoot: root, sourcePath: join(root, "page.mdx") }
    );

    expect(result.text).toContain("![local](./_snippets/diagram.png)");
    expect(result.text).toContain("![up](./assets/up.png)");
    expect(result.text).toContain("![abs](/public.png)");
    expect(result.text).toContain("![web](https://x.dev/i.png)");
    expect(result.text).toContain("`![code](./skip.png)`");
    expect(result.text).toContain("![fenced](./skip.png)");
  });

  it("rebases every destination form, writing each back in its own", async () => {
    const root = await fixture({
      "_snippets/tip.md": [
        "![angled](<img/a b.png>)",
        `![double](img/x.png "A \\"title\\"") ![single]( img/x.png 'T' )`,
        "![paren](img/x.png (T)) ![balanced](img/a(1).png)",
        String.raw`![escaped](img/a\(1.png) ![nested [alt]](<img/c.png>)`,
        "",
      ].join("\n"),
      "guides/page.mdx": "unused",
    });

    const result = await expandIncludes(
      "<include>../_snippets/tip.md</include>",
      { contentRoot: root, sourcePath: join(root, "guides/page.mdx") }
    );

    expect(result.text.split("\n")).toStrictEqual([
      "![angled](<../_snippets/img/a b.png>)",
      `![double](../_snippets/img/x.png "A \\"title\\"") ![single]( ../_snippets/img/x.png 'T' )`,
      "![paren](../_snippets/img/x.png (T)) ![balanced](../_snippets/img/a(1).png)",
      String.raw`![escaped](../_snippets/img/a\(1.png) ![nested [alt]](<../_snippets/img/c.png>)`,
    ]);

    // A path with a space can't be written bare, so it gains brackets.
    await mkdir(join(root, "my parts"));
    await writeFile(join(root, "my parts/p.md"), "![x](img/x.png)\n");

    const spaced = await expandIncludes("<include>../my parts/p.md</include>", {
      contentRoot: root,
      sourcePath: join(root, "guides/page.mdx"),
    });

    expect(spaced.text).toBe("![x](<../my parts/img/x.png>)");
  });

  it("rebases a partial's links and element URLs to files beside it", async () => {
    const root = await fixture({
      "_snippets/files.md": [
        "[Spec](./spec.pdf#page=2) and [a page](./other.md).",
        "[Missing](./nope.pdf) <img src='./pic.png'> <a href=\"spec.pdf\">x</a>",
        "",
        "[spec]: ./spec.pdf",
        "",
      ].join("\n"),
      "_snippets/pic.png": "png",
      "_snippets/spec.pdf": "pdf",
      "guides/page.md": "unused",
    });

    const result = await expandIncludes(
      "<include>../_snippets/files.md</include>",
      { contentRoot: root, sourcePath: join(root, "guides/page.md") }
    );

    expect(result.text.split("\n")).toStrictEqual([
      "[Spec](../_snippets/spec.pdf#page=2) and [a page](./other.md).",
      "[Missing](./nope.pdf) <img src='../_snippets/pic.png'> <a href=\"../_snippets/spec.pdf\">x</a>",
      "",
      "[spec]: ../_snippets/spec.pdf",
    ]);
  });

  it("leaves a partial's files in code and comments as written, read in the page's format", async () => {
    // The partial is read as the page is: in `.md`, indented code shows its
    // targets and a comment hides them; MDX has no indented code, and a
    // `.md` partial's HTML comments become the `.mdx` page's.
    const root = await fixture({
      "_snippets/code.md": [
        "A sample:",
        "",
        "    ![shown](./pic.png) [spec](./spec.pdf)",
        "",
        "<!-- ![hidden](./pic.png) -->",
        "",
      ].join("\n"),
      "_snippets/pic.png": "png",
      "_snippets/spec.pdf": "pdf",
      "guides/page.md": "unused",
      "guides/page.mdx": "unused",
    });

    const expand = async (page: string) => {
      const expanded = await expandIncludes(
        "<include>../_snippets/code.md</include>",
        { contentRoot: root, sourcePath: join(root, page) }
      );

      return expanded.text.split("\n");
    };

    expect(await expand("guides/page.md")).toStrictEqual([
      "A sample:",
      "",
      "    ![shown](./pic.png) [spec](./spec.pdf)",
      "",
      "<!-- ![hidden](./pic.png) -->",
    ]);
    expect(await expand("guides/page.mdx")).toStrictEqual([
      "A sample:",
      "",
      "    ![shown](../_snippets/pic.png) [spec](../_snippets/spec.pdf)",
      "",
      "{/* ![hidden](./pic.png) */}",
    ]);
  });

  it("writes a .md partial's HTML comments as MDX comments in an .mdx page", async () => {
    const partial = [
      "Before <!-- a note */ here --> after `<!-- shown -->`.",
      "<!--",
      "A block comment.",
      "-->",
      "```html",
      "<!-- fenced -->",
      "```",
      "",
    ].join("\n");

    const root = await fixture({
      "_p.md": partial,
      "_q.mdx": "<!-- an .mdx partial's is its own -->\n",
      "page.md": "unused",
      "page.mdx": "unused",
    });

    const expand = async (target: string, page: string) => {
      const expanded = await expandIncludes(`<include>${target}</include>`, {
        contentRoot: root,
        sourcePath: join(root, page),
      });

      return expanded.text;
    };

    const intoMdx = await expand("./_p.md", "page.mdx");
    expect(intoMdx.split("\n")).toStrictEqual([
      "Before {/* a note * / here */} after `<!-- shown -->`.",
      "{/*",
      "A block comment.",
      "*/}",
      "```html",
      "<!-- fenced -->",
      "```",
    ]);
    expect(await expand("./_p.md", "page.md")).toBe(partial.trimEnd());
    expect(await expand("./_q.mdx", "page.mdx")).toBe(
      "<!-- an .mdx partial's is its own -->"
    );
  });

  it("hides a .md partial's HTML comment on a rendered .mdx page", async () => {
    const root = await fixture({
      "_p.md": "Shown <!-- hidden --> text.\n\n<!--\nAlso hidden.\n-->\n",
      "page.mdx": "u",
    });

    const processor = blumeMdxProcessor({ contentRoot: root });

    if (!processor.createMdxRenderer) {
      throw new Error("The satteri processor has no MDX renderer.");
    }

    const renderer = await processor.createMdxRenderer({}, { optimize: false });

    const { code } = await renderer.process(
      "<include>./_p.md</include>\n",
      join(root, "page.mdx"),
      {}
    );

    expect(String(code)).toContain("Shown ");
    expect(String(code)).not.toContain("hidden");
  });

  it("resolves references across a page and its partials, as if inline", async () => {
    const root = await fixture({
      "_parts/defs.md": [
        "[pep 508]: https://peps.dev/508 'PEP'",
        "[spec]: ./spec.pdf",
        "[page def]: https://partial.dev",
        "",
      ].join("\n"),
      "_parts/spec.pdf": "pdf",
      "_parts/uses.md":
        "Partial uses [page def], [Other], and [mine].\n\n[mine]: https://mine.dev\n",
      "guides/page.md": "u",
      "guides/page.mdx": "u",
    });

    const page = [
      "Page uses [PEP 508], [the spec][spec], and [page def].",
      "",
      "<include>../_parts/uses.md</include>",
      "",
      "[page def]: https://page.dev",
      "[other]: https://other.dev",
      "",
      "<include>../_parts/defs.md</include>",
      "",
    ].join("\n");

    const contentRoot = root;
    const md = await blumeMarkdownProcessor({ contentRoot }).createRenderer({});

    const rendered = await md.render(page, {
      fileURL: pathToFileURL(join(root, "guides/page.md")),
    });

    const html = rendered.code;
    expect(html).toContain(
      '<a href="https://peps.dev/508" title="PEP">PEP 508</a>'
    );
    expect(html).toContain('<a href="../_parts/spec.pdf">the spec</a>');
    // The page's own definition wins, in the page and in its partials.
    expect(html).toContain("Page uses");
    expect(html).not.toContain("partial.dev");
    expect(html).toContain(
      '<a href="https://page.dev">page def</a>, <a href="https://other.dev">Other</a>, and <a href="https://mine.dev">mine</a>'
    );

    const processor = blumeMdxProcessor({ contentRoot });

    if (!processor.createMdxRenderer) {
      throw new Error("The satteri processor has no MDX renderer.");
    }

    const mdx = await processor.createMdxRenderer({}, { optimize: false });
    const { code } = await mdx.process(page, join(root, "guides/page.mdx"), {});
    expect(code).toContain('href: "https://peps.dev/508"');
    expect(code).toContain('href: "https://other.dev"');
  });

  it("appends only definitions a text lacks, and none into an open fence", () => {
    const definitions = linkDefinitions(
      [
        "> [Quoted]: /quoted 'Q'",
        "[^1]: A footnote.",
        "[dup]: /first",
        "[DUP]: /second",
        "`[code]: /code`",
        "```",
        "[fenced]: /fenced",
        "```",
        "[bare]:",
        "[text]: /url and then more words",
      ].join("\n")
    );

    expect(definitions).toStrictEqual([
      { key: "quoted", text: "[Quoted]: /quoted 'Q'" },
      { key: "dup", text: "[dup]: /first" },
    ]);
    expect(withDefinitions("Uses [quoted].\n\n[dup]: /mine", definitions)).toBe(
      "Uses [quoted].\n\n[dup]: /mine\n\n[Quoted]: /quoted 'Q'\n"
    );
    expect(withDefinitions("[quoted]: /x\n[dup]: /y", definitions)).toBe(
      "[quoted]: /x\n[dup]: /y"
    );
    expect(withDefinitions("```\nopen", definitions)).toBe("```\nopen");
  });

  it("trims blank edge lines off a splice", async () => {
    const root = await fixture({
      "gappy.md": "\n\nBody line.\n\n\n",
      "page.md": "unused",
    });

    const result = await expandIncludes("<include>./gappy.md</include>", {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(result.text).toBe("Body line.");
  });

  it("keeps image paths as written for a same-directory include", async () => {
    const root = await fixture({
      "page.md": "unused",
      "sib.md": "![pic](./pic.png)\n",
    });

    const result = await expandIncludes("<include>./sib.md</include>\n", {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(result.text).toContain("![pic](./pic.png)");
  });

  it("rejects a /-leading target that climbs above the content root", async () => {
    const root = await fixture({
      "docs/page.md": "unused",
      "outside.md": "Secret.\n",
    });

    const result = await expandIncludes("<include>/../outside.md</include>\n", {
      contentRoot: join(root, "docs"),
      sourcePath: join(root, "docs", "page.md"),
    });

    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_OUTSIDE_ROOT");
    expect(result.text).toContain("<include>/../outside.md</include>");
    expect(result.text).not.toContain("Secret.");
  });

  it("accepts an in-root directory whose name starts with two dots", async () => {
    const root = await fixture({
      "docs/..archive/x.md": "Archived.\n",
      "docs/page.md": "unused",
    });

    const result = await expandIncludes(
      "<include>./..archive/x.md</include>\n",
      {
        contentRoot: join(root, "docs"),
        sourcePath: join(root, "docs", "page.md"),
      }
    );

    expect(result.errors).toEqual([]);
    expect(result.text).toContain("Archived.");
  });

  it("skips statements inside a multi-line HTML comment in .md", async () => {
    const root = await fixture({ "page.md": "unused", "s.md": "Live.\n" });

    const body =
      "<!--\n<include>./s.md</include>\n-->\n\n<include>./s.md</include>\n";

    const result = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    // The commented statement stays verbatim; the live one after the close
    // still expands (comment state resumes correctly).
    expect(result.text).toContain("<!--\n<include>./s.md</include>\n-->");
    expect(result.text).toContain("Live.");
  });

  it("tracks several comment markers on one line", async () => {
    const root = await fixture({ "page.md": "unused", "s.md": "Live.\n" });

    const body =
      "<!-- a --><!--\n<include>./s.md</include>\n-->\n\n<include>./s.md</include>\n";

    const result = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(result.text).toContain("\n<include>./s.md</include>\n-->");
    expect(result.text).toContain("Live.");
  });

  it("skips statements inside a JSX comment in .mdx", async () => {
    const root = await fixture({ "page.mdx": "unused", "s.mdx": "Live.\n" });
    const body = "{/*\n<include>./s.mdx</include>\n*/}\n";

    const result = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.mdx"),
    });

    expect(result.text).toBe(body);

    // An HTML comment is not a comment in .mdx, so the same body under a
    // `.md` source is what turns the skip on — the delimiters are per-format.
    const mdResult = await expandIncludes(
      "{/*\n<include>./s.mdx</include>\n*/}\n",
      { contentRoot: root, sourcePath: join(root, "page.md") }
    );

    expect(mdResult.text).toContain("Live.");
  });

  it("skips an indented-code statement in .md but not in .mdx", async () => {
    const root = await fixture({
      "page.md": "unused",
      "page.mdx": "unused",
      "s.md": "Spliced.\n",
    });

    const body = "Example:\n\n    <include>./s.md</include>\n";

    const mdResult = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(mdResult.text).toBe(body);

    // MDX has no indented code blocks; the statement is still JSX flow there.
    const mdxResult = await expandIncludes(body, {
      contentRoot: root,
      sourcePath: join(root, "page.mdx"),
    });

    expect(mdxResult.text).toContain("Spliced.");
  });

  it("skips a .md statement a setext underline would fold into a heading", async () => {
    const root = await fixture({ "page.md": "unused", "s.md": "Spliced.\n" });
    const underlined = "<include>./s.md</include>\n---\n";

    const result = await expandIncludes(underlined, {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(result.text).toBe(underlined);

    // A blank line between them makes the `---` a thematic break again.
    const broken = await expandIncludes("<include>./s.md</include>\n\n---\n", {
      contentRoot: root,
      sourcePath: join(root, "page.md"),
    });

    expect(broken.text).toContain("Spliced.");
  });

  it("does not advance comment state on lines inside fenced code", async () => {
    const root = await fixture({ "page.md": "unused", "s.md": "Live.\n" });

    const result = await expandIncludes(
      "```html\n<!--\n```\n\n<include>./s.md</include>\n",
      { contentRoot: root, sourcePath: join(root, "page.md") }
    );

    expect(result.text).toContain("Live.");
  });
});

describe("parseIncludeLine", () => {
  it("parses an unindented statement and rejects code indentation", () => {
    expect(parseIncludeLine("  <include>./a.md</include>")).toEqual({
      attributes: {},
      target: "./a.md",
    });
    expect(parseIncludeLine("    <include>./a.md</include>")).toBeNull();
    expect(parseIncludeLine("\t<include>./a.md</include>")).toBeNull();
  });
});

describe("advanceHtmlCommentState", () => {
  it("toggles per marker, left to right", () => {
    expect(advanceHtmlCommentState("no markers", false)).toBe(false);
    expect(advanceHtmlCommentState("<!--", false)).toBe(true);
    expect(advanceHtmlCommentState("still inside", true)).toBe(true);
    expect(advanceHtmlCommentState("-->", true)).toBe(false);
    expect(advanceHtmlCommentState("<!-- x -->", false)).toBe(false);
  });
});

describe("buildIncludeGraph", () => {
  it("inverts page edges, deduping localized source paths", () => {
    expect(
      buildIncludeGraph([
        { includes: ["/p/_a.md"], sourcePath: "/p/one.md" },
        { includes: ["/p/_a.md"], sourcePath: "/p/one.md" },
        { includes: ["/p/_a.md", "/p/_b.md"], sourcePath: "/p/two.md" },
        { includes: ["/p/_a.md"] },
        { sourcePath: "/p/three.md" },
      ])
    ).toEqual({
      "/p/_a.md": ["/p/one.md", "/p/two.md"],
      "/p/_b.md": ["/p/two.md"],
    });
  });
});

describe("fence run-length awareness", () => {
  it("keeps a shorter inner run from closing a longer fence", () => {
    // The 4-backtick wrapper `codeBlockLines` emits: everything inside stays
    // fenced, so no phantom heading (or link/image mutation) escapes it.
    expect(
      extractHeadings("````md\n```\n# phantom\n```\n````\n# real")
    ).toEqual([{ depth: 1, slug: "real", text: "real" }]);
  });

  it("closes a fence on an equal or longer run of the same delimiter", () => {
    expect(extractHeadings("```\ncode\n`````\n# after")).toEqual([
      { depth: 1, slug: "after", text: "after" },
    ]);
  });
});

describe("expandIncludeTarget", () => {
  it("returns the spliced text for a resolvable statement", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const result = await expandIncludeTarget(
      { attributes: {}, target: "./s.md" },
      { contentRoot: root, sourcePath: join(root, "p.md") }
    );

    expect(result).toEqual({ errors: [], text: "Spliced." });
  });

  it("returns the error for an unresolvable statement", async () => {
    const root = await fixture({ "p.md": "u" });

    const result = await expandIncludeTarget(
      { attributes: {}, target: "./gone.md" },
      { contentRoot: root, sourcePath: join(root, "p.md") }
    );

    expect("error" in result && result.error.code).toBe(
      "BLUME_INCLUDE_NOT_FOUND"
    );
  });

  it("errors on a /-leading target with no content root", async () => {
    const root = await fixture({ "p.md": "u" });

    const result = await expandIncludeTarget(
      { attributes: {}, target: "/s.md" },
      { sourcePath: join(root, "p.md") }
    );

    expect("error" in result && result.error.code).toBe(
      "BLUME_INCLUDE_OUTSIDE_ROOT"
    );
  });

  it("splices the outer partial and reports a broken nested include", async () => {
    const root = await fixture({
      "outer.md": "Outer.\n\n<include>./gone.md</include>\n",
      "p.md": "u",
    });

    const result = await expandIncludeTarget(
      { attributes: {}, target: "./outer.md" },
      { contentRoot: root, sourcePath: join(root, "p.md") }
    );

    if ("error" in result) {
      throw new Error("expected a splice");
    }

    expect(result.text).toContain("Outer.");
    expect(result.text).toContain("<include>./gone.md</include>");
    expect(result.errors[0]?.code).toBe("BLUME_INCLUDE_NOT_FOUND");
  });
});

/** A fake visitor context capturing replacements and reports. */
const fakeCtx = (options: {
  fileURL?: URL;
  source?: string;
  text?: string;
}) => {
  const replaced: { raw: string }[] = [];
  const reports: string[] = [];

  return {
    ctx: {
      fileURL: options.fileURL,
      replaceNode: (_node: MdastNode, replacement: { raw: string }) => {
        replaced.push(replacement);
      },
      report: (report: { message: string }) => {
        reports.push(report.message);
      },
      source: options.source ?? "",
      sourceFormat: "mdx" as const,
      textContent: () => options.text ?? "",
    },
    replaced,
    reports,
  };
};

describe("includePlugin", () => {
  it("splices an mdx flow element with string attributes only", async () => {
    const root = await fixture({ "code.ts": "const a = 1;\n", "p.mdx": "u" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      text: " ./code.ts ",
    });

    const plugin = includePlugin({ contentRoot: root });
    await plugin.mdxJsxFlowElement(
      {
        attributes: [
          { name: "lang", type: "mdxJsxAttribute", value: "typescript" },
          { name: "meta", type: "mdxJsxAttribute", value: 'title="c"' },
          { name: "lang", type: "mdxJsxExpressionAttribute", value: "x" },
          { name: "cwd", type: "mdxJsxAttribute", value: null },
        ],
        name: "include",
        type: "mdxJsxFlowElement",
      },
      ctx
    );
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.raw).toContain('```typescript title="c"');
  });

  it("ignores other jsx elements", async () => {
    const { ctx, replaced } = fakeCtx({});
    const plugin = includePlugin();
    await plugin.mdxJsxFlowElement(
      { name: "Callout", type: "mdxJsxFlowElement" },
      ctx
    );
    expect(replaced).toEqual([]);
  });

  it("renders an error block for an empty target", async () => {
    const { ctx, replaced, reports } = fakeCtx({
      fileURL: pathToFileURL("/tmp/p.mdx"),
      text: "",
    });

    await includePlugin().mdxJsxFlowElement(
      { name: "include", type: "mdxJsxFlowElement" },
      ctx
    );
    expect(replaced[0]?.raw).toContain("**Include error:**");
    expect(reports).toHaveLength(1);
  });

  it("renders an error block when the compiler passes no file URL", async () => {
    const { ctx, replaced, reports } = fakeCtx({ text: "./x.md" });
    await includePlugin().mdxJsxFlowElement(
      { name: "include", type: "mdxJsxFlowElement" },
      ctx
    );
    expect(replaced[0]?.raw).toContain("can't resolve");
    expect(reports).toHaveLength(1);
  });

  it("renders an error block for a missing target", async () => {
    const root = await fixture({ "p.mdx": "u" });

    const { ctx, replaced, reports } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      text: "./gone.mdx",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      { name: "include", type: "mdxJsxFlowElement" },
      ctx
    );
    expect(replaced[0]?.raw).toContain("**Include error:**");
    expect(replaced[0]?.raw).toContain("was not found");
    expect(reports).toHaveLength(1);
  });

  it("splices the outer text and reports a nested error", async () => {
    const root = await fixture({
      "outer.md": "Outer.\n\n<include>./gone.md</include>\n",
      "p.mdx": "u",
    });

    const { ctx, replaced, reports } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      text: "./outer.md",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      { name: "include", type: "mdxJsxFlowElement" },
      ctx
    );
    expect(replaced[0]?.raw).toContain("Outer.");
    expect(reports).toHaveLength(1);
  });

  it("splices statement lines inside a block html node", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
    });

    await includePlugin({ contentRoot: root }).html(
      {
        type: "html",
        value: "<div>\n<include>./s.md</include>\n</div>",
      },
      ctx
    );
    expect(replaced[0]?.raw).toBe("<div>\nSpliced.\n</div>");
  });

  it("skips html nodes without statements", async () => {
    const { ctx, replaced } = fakeCtx({});
    const plugin = includePlugin();
    await plugin.html({ type: "html", value: "<div>plain</div>" }, ctx);
    // An opening-tag fragment alone is not a statement either.
    await plugin.html({ type: "html", value: "<include>" }, ctx);
    expect(replaced).toEqual([]);
  });

  it("splices a paragraph-parsed statement via source positions", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });
    const source = "before\n\n<include>./s.md</include>\n\nafter\n";
    const offset = source.indexOf("<include");

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
      source,
    });

    await includePlugin({ contentRoot: root }).paragraph(
      {
        position: {
          end: { offset: source.indexOf("</include>") + "</include>".length },
          start: { offset },
        },
        type: "paragraph",
      },
      ctx
    );
    expect(replaced[0]?.raw).toBe("Spliced.");
  });

  it("skips paragraphs without positions or statements", async () => {
    const { ctx, replaced } = fakeCtx({ source: "no statement here" });
    const plugin = includePlugin();
    await plugin.paragraph({ type: "paragraph" }, ctx);
    await plugin.paragraph(
      {
        position: { end: { offset: 4 }, start: { offset: 0 } },
        type: "paragraph",
      },
      ctx
    );
    expect(replaced).toEqual([]);
  });

  it("splices through the real markdown pipeline", async () => {
    const root = await fixture({
      "_snippets/shared.md": "## Spliced heading\n",
      "page.md": "u",
    });

    const processor = blumeMarkdownProcessor({ contentRoot: root });
    const renderer = await processor.createRenderer({});

    const result = await renderer.render(
      "# Page\n\n<include>./_snippets/shared.md</include>\n",
      { fileURL: pathToFileURL(join(root, "page.md")) }
    );

    expect(result.code).toContain("Spliced heading");
    expect(result.code).not.toContain("<include>");
  });

  it("keeps a blockquoted statement verbatim — the scanner never sees it", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });
    const source = "> <include>./s.md</include>\n";
    // The paragraph inside the blockquote starts after the `> ` marker; the
    // widened full-line slice restores the marker, so no statement matches.
    const start = source.indexOf("<include");

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
      source,
    });

    await includePlugin({ contentRoot: root }).paragraph(
      {
        position: {
          end: { offset: source.indexOf("</include>") + "</include>".length },
          start: { offset: start },
        },
        type: "paragraph",
      },
      ctx
    );
    expect(replaced).toEqual([]);
  });

  it("keeps a list-item statement verbatim through the real pipeline", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced body.\n" });
    const processor = blumeMarkdownProcessor({ contentRoot: root });
    const renderer = await processor.createRenderer({});

    const result = await renderer.render(
      "- <include>./s.md</include>\n\n> <include>./s.md</include>\n",
      { fileURL: pathToFileURL(join(root, "p.md")) }
    );

    expect(result.code).not.toContain("Spliced body.");
  });

  it("keeps a comment-interior statement verbatim in a block html node", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
    });

    const plugin = includePlugin({ contentRoot: root });
    // Entirely commented out: nothing matches, nothing is replaced.
    await plugin.html(
      { type: "html", value: "<!--\n<include>./s.md</include>\n-->" },
      ctx
    );
    expect(replaced).toEqual([]);
    // A live statement line beside a commented one: only the live one splices.
    await plugin.html(
      {
        type: "html",
        value:
          "<div>\n<include>./s.md</include>\n</div>\n<!--\n<include>./s.md</include>\n-->",
      },
      ctx
    );
    expect(replaced[0]?.raw).toBe(
      "<div>\nSpliced.\n</div>\n<!--\n<include>./s.md</include>\n-->"
    );
  });

  it("keeps an indented-code statement verbatim in .md visitors", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
    });

    await includePlugin({ contentRoot: root }).html(
      { type: "html", value: "<div>\n    <include>./s.md</include>\n</div>" },
      ctx
    );
    expect(replaced).toEqual([]);
  });

  it("rejects a wrapped .mdx element the scanner can't read as one statement", async () => {
    // A blank line inside: JSX still parses one element, but the string-level
    // surfaces wouldn't splice it, so it must not render spliced either.
    const root = await fixture({ "s.mdx": "Spliced.\n" });

    const { ctx, replaced, reports } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      source: "<include>\n\n./s.mdx\n</include>",
      text: "./s.mdx",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      {
        name: "include",
        position: { end: { line: 4 }, start: { line: 1 } },
        type: "mdxJsxFlowElement",
      },
      ctx
    );
    expect(replaced[0]?.raw).toContain("line of its own");
    expect(reports).toHaveLength(1);
  });

  it("splices a wrapped .mdx element the scanner reads as one statement", async () => {
    const root = await fixture({ "code.ts": "const a = 1;\n" });

    const { ctx, replaced, reports } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      source: `Intro.\n\n<include lang="ts" meta='title="code.ts"'>\n  ./code.ts\n</include>\n`,
      text: "./code.ts",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      {
        name: "include",
        position: { end: { line: 5 }, start: { line: 3 } },
        type: "mdxJsxFlowElement",
      },
      ctx
    );
    expect(reports).toEqual([]);
    expect(replaced[0]?.raw).toContain('```ts title="code.ts"');
    expect(replaced[0]?.raw).toContain("const a = 1;");
  });

  it("splices a wrapped statement in a .md html block", async () => {
    const root = await fixture({ "p.md": "u", "s.md": "Spliced.\n" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.md")),
    });

    await includePlugin({ contentRoot: root }).html(
      {
        type: "html",
        value: '<include\n  meta="x"\n>\n  ./s.md\n</include>\nAfter.',
      },
      ctx
    );
    expect(replaced[0]?.raw).toBe("Spliced.\nAfter.");
  });

  it("splices a single-line statement whose position is present", async () => {
    const root = await fixture({ "p.mdx": "u", "s.mdx": "Spliced.\n" });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      text: "./s.mdx",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      {
        name: "include",
        position: { end: { line: 2 }, start: { line: 2 } },
        type: "mdxJsxFlowElement",
      },
      ctx
    );
    expect(replaced[0]?.raw).toBe("Spliced.");
  });
});

/**
 * Register (or, with no argument, withdraw) a content-layer refresh through
 * the integration's `astro:server:setup`, as Astro's dev server would.
 */
const registerRefresh = (refreshContent?: () => Promise<void>) =>
  // SAFETY: the hook only touches the middleware stack and the refresh
  // handle, both provided by the fixture.
  blumeIntegration({ pages: [] }).hooks["astro:server:setup"]?.({
    refreshContent,
    server: { environments: {}, middlewares: { stack: [] } },
  } as never);

/**
 * A fake Vite dev server capturing invalidations and websocket sends. Each
 * entry of `modulesByEnvironment` is one environment's module graph, keyed by
 * file; a bare `modulesByFile` is the `ssr` environment's.
 */
const fakeServer = (
  modulesByFile: Record<string, unknown[]>,
  modulesByEnvironment?: Record<string, Record<string, unknown[]>>
) => {
  const invalidated: unknown[] = [];
  const sent: { type: string }[] = [];

  const environments: Record<
    string,
    {
      moduleGraph: {
        getModulesByFile: (file: string) => Set<unknown> | undefined;
        invalidateModule: (mod: never) => void;
      };
    }
  > = {};

  for (const [name, graph] of Object.entries(
    modulesByEnvironment ?? { ssr: modulesByFile }
  )) {
    environments[name] = {
      moduleGraph: {
        getModulesByFile: (file: string) =>
          graph[file] ? new Set(graph[file]) : undefined,
        invalidateModule: (mod: never) => {
          invalidated.push(mod);
        },
      },
    };
  }

  return {
    invalidated,
    sent,
    server: {
      config: { root: "/" },
      environments,
      ws: {
        send: (payload: { type: "full-reload" }) => {
          sent.push(payload);
        },
      },
    },
  };
};

describe("includeHmrPlugin", () => {
  it("invalidates every including page and full-reloads", async () => {
    const root = await fixture({ "p.md": "u" });
    const graphPath = join(root, "includes.json");
    const partial = join(root, "docs", "_s.md");
    const pageA = join(root, "docs", "a.md");
    const pageB = join(root, "docs", "b.md");
    await writeFile(graphPath, JSON.stringify({ [partial]: [pageA, pageB] }));
    const modA = { id: "a" };
    const { server, invalidated, sent } = fakeServer({ [pageA]: [modA] });

    const result = await includeHmrPlugin(graphPath).handleHotUpdate({
      file: partial,
      server,
    });

    expect(result).toEqual([]);
    expect(invalidated).toEqual([modA]);
    expect(sent).toEqual([{ type: "full-reload" }]);
  });

  it("invalidates the including pages in every environment's graph", async () => {
    // With @astrojs/cloudflare the content pages render in the `prerender`
    // environment, which Vite's legacy `server.moduleGraph` (client + ssr)
    // never reaches: a partial edit kept serving the page's stale module.
    const root = await fixture({ "p.md": "u" });
    const graphPath = join(root, "includes.json");
    const partial = join(root, "docs", "_s.md");
    const page = join(root, "docs", "a.mdx");
    await writeFile(graphPath, JSON.stringify({ [partial]: [page] }));
    const ssrPage = { id: "ssr:a" };
    const prerenderPage = { id: "prerender:a" };

    const { server, invalidated, sent } = fakeServer(
      {},
      {
        client: {},
        prerender: { [page]: [prerenderPage] },
        ssr: { [page]: [ssrPage] },
      }
    );

    await includeHmrPlugin(graphPath).handleHotUpdate({
      file: partial,
      server,
    });
    expect(invalidated).toEqual([prerenderPage, ssrPage]);
    expect(sent).toEqual([{ type: "full-reload" }]);
  });

  it("defers to Vite for files with no includers", async () => {
    const root = await fixture({ "p.md": "u" });
    const graphPath = join(root, "includes.json");
    await writeFile(graphPath, JSON.stringify({ "/x": [] }));
    const { server, sent } = fakeServer({});
    const plugin = includeHmrPlugin(graphPath);
    expect(
      await plugin.handleHotUpdate({ file: "/not-a-partial", server })
    ).toBeUndefined();
    expect(
      await plugin.handleHotUpdate({ file: "/x", server })
    ).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("defers when the graph file does not exist yet", async () => {
    const { server } = fakeServer({});

    const result = await includeHmrPlugin(
      "/nowhere/includes.json"
    ).handleHotUpdate({ file: "/any", server });

    expect(result).toBeUndefined();
  });

  it("re-syncs the content layer before reloading so .md includers re-render", async () => {
    // Plain `.md` pages have no Vite module to invalidate: their HTML sits in
    // the content store, so the plugin asks Astro to re-run the loaders (the
    // include-aware digest then forces the fresh render).
    const root = await fixture({ "docs/a.md": "# A\n" });
    const graphPath = join(root, "includes.json");
    const partial = join(root, "docs", "_s.md");
    const pageA = join(root, "docs", "a.md");
    await writeFile(graphPath, JSON.stringify({ [partial]: [pageA] }));
    const { server, sent } = fakeServer({});
    const order: string[] = [];
    registerRefresh(() => {
      order.push("refresh");

      return Promise.resolve();
    });

    try {
      await includeHmrPlugin(graphPath).handleHotUpdate({
        file: partial,
        server: {
          ...server,
          ws: {
            send: (payload: { type: "full-reload" }) => {
              order.push(payload.type);
              sent.push(payload);
            },
          },
        },
      });
    } finally {
      // The registry lives on globalThis; leave no refresh behind.
      registerRefresh();
    }

    expect(order).toEqual(["refresh", "full-reload"]);
  });
});

describe("normalizeEntry with an expansion", () => {
  it("remaps link origins and passes unmapped lines through", () => {
    const { pages } = normalizeEntry(
      {
        body: { format: "md", text: "# X\n" },
        data: {},
        expanded: {
          includes: ["/abs/_snippets/s.md"],
          // One origin only: the second link's line has no mapping and must
          // pass through unchanged.
          origins: [{ file: "/abs/page.md", line: 5 }],
          text: "[a](/x)\n[b](/y)",
        },
        ref: "page.md",
        sourcePath: "/abs/page.md",
      },
      { defaultType: "doc", source: { name: "s", staged: false } }
    );

    const [page] = pages;
    expect(page?.includes).toEqual(["/abs/_snippets/s.md"]);
    expect(page?.links).toEqual([
      { column: 5, line: 5, target: "/x" },
      { column: 5, line: 2, target: "/y" },
    ]);
  });

  it("reports a partial's {#id} marker against the partial when the page is .mdx", () => {
    const { diagnostics } = normalizeEntry(
      {
        body: { format: "mdx", text: "# X\n" },
        data: {},
        expanded: {
          includes: ["/abs/_partials/model.md"],
          // Line 1 came from the partial, line 2 from the page itself, and
          // line 3 has no mapping and passes through as a page line.
          origins: [
            { file: "/abs/_partials/model.md", line: 3 },
            { file: "/abs/page.mdx", line: 9 },
          ],
          text: "## A {#a}\n## B {#b}\n## C {#c}",
        },
        ref: "page.mdx",
        sourcePath: "/abs/page.mdx",
      },
      { defaultType: "doc", source: { name: "s", staged: false } }
    );

    expect(
      diagnostics.map(({ file, line, message }) => ({ file, line, message }))
    ).toStrictEqual([
      {
        file: "/abs/_partials/model.md",
        line: 3,
        message:
          "`{#a}` is a JSX expression once this partial is included in /abs/page.mdx (.mdx), so that page fails to compile.",
      },
      {
        file: "/abs/page.mdx",
        line: 9,
        message:
          "`{#b}` is a JSX expression in .mdx, so this page fails to compile.",
      },
      {
        file: "/abs/page.mdx",
        line: 3,
        message:
          "`{#c}` is a JSX expression in .mdx, so this page fails to compile.",
      },
    ]);
  });
});

/** A content source stub for the expansion-gate tests. */
const gateSource = (overrides: Partial<ContentSource>): ContentSource => ({
  load: () => Promise.reject(new Error("unused")),
  name: "cms",
  staged: false,
  ...overrides,
});

describe("readExpandedEntryText gates", () => {
  it("mirrors the scan's expansion gate for staged and root-less sources", async () => {
    const root = await fixture({ "s.md": "Spliced.\n" });
    const raw = "<include>./s.md</include>\n";
    await writeFile(join(root, "page.md"), raw);

    // SAFETY: readExpandedEntryText touches only sourcePath and source.name.
    const record = {
      source: { name: "cms", ref: "page" },
      sourcePath: join(root, "page.md"),
    } as PageRecord;

    // No matching source, a staged source, and a root-less source all pass
    // the raw text through — the scan expanded none of them, so expanding
    // here would splice text nothing validated.
    expect(await readExpandedEntryText({ sources: [] }, record)).toBe(raw);
    expect(
      await readExpandedEntryText(
        { sources: [gateSource({ contentRoot: root, staged: true })] },
        record
      )
    ).toBe(raw);
    expect(
      await readExpandedEntryText({ sources: [gateSource({})] }, record)
    ).toBe(raw);
    // The filesystem shape still expands.
    expect(
      await readExpandedEntryText(
        { sources: [gateSource({ contentRoot: root })] },
        record
      )
    ).toContain("Spliced.");
  });
});

const page = (title: string, body: string): string =>
  `---\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

describe("includes through the project scan", () => {
  it("splices partial content into headings, links, search, and mirrors", async () => {
    const root = await fixture({
      "docs/_snippets/setup.mdx":
        "## Setup steps\n\nShared [broken](/nope) body text.\n",
      "docs/guide.mdx": page(
        "Guide",
        "<include>./_snippets/setup.mdx</include>"
      ),
      "docs/index.md": page("Home", "Body."),
    });

    const project = await scanProject(root, { mode: "build" });
    expect(
      project.diagnostics.filter((d) => d.code.startsWith("BLUME_INCLUDE"))
    ).toEqual([]);

    const guide = project.graph.pages.find((p) => p.route === "/guide");
    // The partial never becomes a page of its own (underscore exclude).
    expect(project.graph.pages.some((p) => p.id.includes("_snippets"))).toBe(
      false
    );
    // Its headings merge into the including page (TOC + anchor index).
    expect(guide?.headings.some((h) => h.slug === "setup-steps")).toBe(true);
    // The include edge is recorded for dev-server invalidation.
    expect(guide?.includes).toEqual([
      join(root, "docs", "_snippets", "setup.mdx"),
    ]);

    // A broken link inside the partial reports against the partial file.
    const diagnostics = await validateLinks(project.graph, {
      checkExternal: false,
      publicDir: null,
      redirects: [],
    });

    const broken = diagnostics.find((d) => d.code === "BLUME_BROKEN_LINK");
    expect(broken?.file).toBe(join(root, "docs", "_snippets", "setup.mdx"));
    expect(broken?.line).toBe(3);

    // Search indexes the spliced content under the including page.
    const documents = await buildSearchDocuments(project, {
      includeWhenDisabled: true,
    });

    const doc = documents.find((d) => d.route === "/guide");
    expect(doc?.content).toContain("Shared");
    expect(doc?.content).toContain("body text");

    // The raw-markdown mirrors serve the expanded document.
    const rawMarkdown = await buildRawMarkdown(project);
    expect(rawMarkdown["/guide"]?.mdx).toContain("## Setup steps");
    expect(rawMarkdown["/guide"]?.mdx).not.toContain("<include>");

    // readExpandedEntryText passes include-free pages through verbatim.
    const home = project.graph.pages.find((p) => p.route === "/");

    if (!home) {
      throw new Error("expected a home page");
    }

    expect(await readExpandedEntryText(project, home)).toContain("Body.");
  });

  it("surfaces a missing include as a scan diagnostic", async () => {
    const root = await fixture({
      "docs/index.md": page("Home", "<include>./_snippets/gone.mdx</include>"),
    });

    const project = await scanProject(root, { mode: "build" });

    const missing = project.diagnostics.find(
      (d) => d.code === "BLUME_INCLUDE_NOT_FOUND"
    );

    expect(missing?.severity).toBe("error");
    expect(missing?.file).toBe(join(root, "docs", "index.md"));
  });
});

describe("include props", () => {
  it("fill the included file's {{name}}, nested includes too", async () => {
    const root = await fixture({
      "_inner.mdx": "Inner sees {{feature}}.\n",
      "_note.mdx":
        "Upgrade to {{plan}} for {{feature}} and {{other}}.\n\n<include>./_inner.mdx</include>\n",
      "page.mdx": '<include plan="Pro" feature="SSO">./_note.mdx</include>\n',
    });

    const expanded = await expandIncludes(
      '<include plan="Pro" feature="SSO">./_note.mdx</include>\n',
      { contentRoot: root, sourcePath: join(root, "page.mdx") }
    );

    expect(expanded.text).toContain("Upgrade to Pro for SSO and {{other}}.");
    expect(expanded.text).toContain("Inner sees SSO.");
  });

  it("come from an MDX element's string attributes when rendering", async () => {
    const root = await fixture({
      "_note.mdx": "Upgrade to {{plan}}.\n",
      "p.mdx": "",
    });

    const { ctx, replaced } = fakeCtx({
      fileURL: pathToFileURL(join(root, "p.mdx")),
      text: "./_note.mdx",
    });

    await includePlugin({ contentRoot: root }).mdxJsxFlowElement(
      {
        attributes: [
          { name: "plan", type: "mdxJsxAttribute", value: "Pro" },
          { name: "cwd", type: "mdxJsxExpressionAttribute", value: "x" },
        ],
        name: "include",
        type: "mdxJsxFlowElement",
      },
      ctx
    );
    expect(replaced[0]?.raw).toContain("Upgrade to Pro.");
  });
});
