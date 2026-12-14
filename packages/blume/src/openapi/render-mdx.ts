import type { Heading, List, Nodes, Paragraph, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString as mdastToString } from "mdast-util-to-string";
import stringWidth from "string-width";

import { apiNamePhrase } from "../core/api-name.ts";
import { EN_UI } from "../core/i18n-ui.ts";
import type { UIStrings } from "../core/i18n-ui.ts";
import { unsafeLinkSpans } from "../core/safe-links.ts";
import { columnsPrefix } from "../core/text-width.ts";
import type { GraphqlMember } from "./graphql.ts";
import { isGraphqlOperationKind } from "./graphql.ts";
import type { ApiOperationRef, ApiSpecData } from "./model.ts";
import type { ReferenceSource } from "./references.ts";
import { asSentence, closeSentence, endsInLeadIn } from "./sentence.ts";
import { operationSignature } from "./signature.ts";

/**
 * Lower a parsed spec into MDX for the staged content source. Each operation and
 * the spec overview become a thin MDX page: the frontmatter carries the
 * searchable `title` (so operations flow into Blume's search, OG, and llms.txt),
 * the operation/overview **description is emitted as markdown in the body** so it
 * renders parsed (links, formatting) and is indexed, and the structured UI is
 * deferred to a Blume-owned component (`<Operation>` / `<ApiOverview>`). The
 * catch-all renders the frontmatter title as the page `<h1>`, so the components
 * omit their own top heading.
 */

// Neutralize the few characters MDX treats specially (`{` expressions, `<`
// JSX) so an arbitrary spec description can be embedded in the body verbatim
// without breaking compilation. They render as their literal selves. `>` is
// deliberately not escaped: it isn't MDX-special on its own, and escaping it
// turns a `> Note:` blockquote into literal "&gt; Note:" text.
const MDX_UNSAFE = /[<{}]/gu;

const ENTITIES = new Map([
  ["<", "&lt;"],
  ["{", "&#123;"],
  ["}", "&#125;"],
]);

// MDX also parses lines starting with `import`/`export` as ESM ("import the
// SDK…" is common spec prose). Entity-escape the keyword's first letter so the
// construct can't match; it still renders as the literal word.
const MDX_ESM_KEYWORD = /^(?<keyword>import|export)\b/gmu;

const escapeProse = (text: string): string =>
  text
    .replaceAll(MDX_UNSAFE, (char) => ENTITIES.get(char) ?? char)
    .replaceAll(
      MDX_ESM_KEYWORD,
      (keyword) => `&#${keyword.codePointAt(0)};${keyword.slice(1)}`
    );

/**
 * The source offset ranges of code constructs — inline spans and fences —
 * that MDX treats as literal (entities are NOT decoded inside them, so
 * escaping there would render `/pets/&#123;petId&#125;` verbatim). The ranges
 * come from a CommonMark parse rather than fence-emulating regexes: the
 * parser is the authority on equal-length backtick pairing, longer tilde
 * closers, unclosed fences running to EOF, and fences nested in blockquotes —
 * each of which the replaced regexes had to re-derive (two with a recorded
 * bug history in this file).
 *
 * One CommonMark construct is deliberately *not* masked: indented code. MDX
 * disables indented code blocks, so a 4-space-indented sample is a paragraph
 * whose braces genuinely need escaping; fence-or-backtick is told apart from
 * indentation by the construct's first character.
 */
const codeSpans = (text: string, tree: Root): [number, number][] => {
  const spans: [number, number][] = [];

  const collect = (node: Nodes): void => {
    if (node.type === "inlineCode" || node.type === "code") {
      // fromMarkdown always stamps positions; -1 is an unreachable guard.
      const start = node.position?.start.offset ?? -1;
      const end = node.position?.end.offset ?? -1;
      const head = text.slice(Math.max(start, 0), Math.max(end, 0)).trimStart();

      if (
        start >= 0 &&
        (node.type === "inlineCode" ||
          head.startsWith("`") ||
          head.startsWith("~"))
      ) {
        spans.push([start, end]);
      }

      return;
    }

    if ("children" in node) {
      for (const child of node.children) {
        collect(child);
      }
    }
  };

  collect(tree);

  return spans;
};

/** Stands in for `<` when locating code spans (see `mdxSafe`). */
const HTML_MASK = "";

/**
 * Escape MDX-special syntax in prose while leaving code verbatim. A spec is
 * someone else's content, so a link whose destination isn't a web, mail, or
 * relative address (`javascript:`, `data:`) is reduced to its label rather
 * than rendered clickable on the docs site (see `core/safe-links.ts`).
 */
const mdxSafe = (text: string): string => {
  const tree = fromMarkdown(text);
  const unsafe = unsafeLinkSpans(tree);

  const insideUnsafe = (offset: number): boolean =>
    unsafe.some((span) => offset >= span.start && offset < span.end);

  // Code spans come from a parse with every `<` masked. The emitted MDX
  // escapes each `<` outside code to `&lt;`, so no line of it is an HTML
  // block — but CommonMark reads `<div>` as one and never looks for the code
  // spans inside it, which would leave their braces to be escaped and shown
  // as a literal `&#123;`. The mask is one code unit, so offsets line up.
  const masked = text.replaceAll("<", HTML_MASK);

  const segments = [
    ...codeSpans(masked, fromMarkdown(masked))
      .filter(([start]) => !insideUnsafe(start))
      .map(([start, end]) => ({ end, start, text: text.slice(start, end) })),
    ...unsafe,
  ].toSorted((a, b) => a.start - b.start);

  let out = "";
  let cursor = 0;

  for (const segment of segments) {
    out += escapeProse(text.slice(cursor, segment.start));
    out += segment.text;
    cursor = segment.end;
  }

  return out + escapeProse(text.slice(cursor));
};

// A fence opener: up to three columns of indentation, then a run of three or
// more backticks or tildes.
const FENCE_OPEN = /^ {0,3}(?<fence>`{3,}|~{3,})/u;

/**
 * Close a fenced code block the text leaves open. An unclosed fence runs to
 * the end of the document, so the component appended after a description
 * would render as code, and the page would lose its parameters, responses,
 * and playground. Only the last top-level block can run that far — a fence in
 * a quote or list closes with its container — and it's read from the same
 * `<`-masked parse as `mdxSafe`, since the emitted MDX has no HTML blocks to
 * hide a fence in.
 */
const closeOpenFence = (text: string): string => {
  const last = fromMarkdown(text.replaceAll("<", HTML_MASK)).children.at(-1);

  if (last?.type !== "code") {
    return text;
  }

  // fromMarkdown always stamps positions; 0 is an unreachable guard.
  const block = text.slice(last.position?.start.offset ?? 0);
  const fence = FENCE_OPEN.exec(block)?.groups?.fence;

  // No fence: indented code, which MDX reads as a paragraph.
  if (!fence) {
    return text;
  }

  const lines = block.split("\n");

  const closer = new RegExp(
    `^ {0,3}${fence[0]}{${fence.length},}[ \\t\\r]*$`,
    "u"
  );

  return lines.length > 1 && closer.test(lines.at(-1) ?? "")
    ? text
    : `${text}\n${fence}`;
};

/** The deepest heading Markdown can write. */
const MAX_HEADING_DEPTH = 6;

/** A line break inside a heading's text, with any quote or list indentation. */
const HEADING_BREAK = /[ \t]*\r?\n[\s>]*/gu;

/** Every heading in a Markdown tree, in document order. */
const headingsOf = (node: Nodes): Heading[] => {
  if (node.type === "heading") {
    return [node];
  }

  return "children" in node ? node.children.flatMap(headingsOf) : [];
};

/**
 * Spec prose with every heading `by` levels deeper, written as an ATX
 * heading (`#` × depth, capped at 6). A spec's `info.description` is often a
 * whole document under `# Introduction` and `# Authentication` headings, so
 * on a page whose title is already its `<h1>` it would add more: the
 * overview's description and an operation's sit under the title (`#` becomes
 * `##`), and a tag's under its `##` section (`#` becomes `###`). Headings are
 * found in the same `<`-masked parse as `mdxSafe`'s, since the emitted MDX
 * has no HTML blocks to hide one in; a setext heading's lines join into one.
 */
const demoteHeadings = (text: string, by: number): string => {
  let out = "";
  let cursor = 0;

  for (const heading of headingsOf(
    fromMarkdown(text.replaceAll("<", HTML_MASK))
  )) {
    // fromMarkdown always stamps positions; 0 is an unreachable guard.
    const start = heading.position?.start.offset ?? 0;
    const from = heading.children[0]?.position?.start.offset ?? start;
    const to = heading.children.at(-1)?.position?.end.offset ?? from;
    const depth = Math.min(heading.depth + by, MAX_HEADING_DEPTH);
    out += `${text.slice(cursor, start)}${"#".repeat(depth)} ${text
      .slice(from, to)
      .replaceAll(HEADING_BREAK, " ")}`.trimEnd();
    cursor = heading.position?.end.offset ?? start;
  }

  return out + text.slice(cursor);
};

/**
 * Spec prose as MDX that is safe to follow with a component, its headings
 * demoted `by` levels under the page's own (see {@link demoteHeadings}).
 */
const descriptionMdx = (text: string, by: number): string =>
  mdxSafe(closeOpenFence(demoteHeadings(text.trim(), by)));

/**
 * Frontmatter emitted for one operation or overview page. Boolean flags are
 * assigned only when set, so absent keys stay absent in the staged MDX.
 */
export interface RenderedPageData {
  ai?: { exclude: boolean };
  deprecated?: boolean;
  search?: { exclude?: boolean; tags?: string[] };
  seo: { description: string; noindex?: boolean };
  sidebar: { badge?: string; label: string };
  title: string;
  type?: string;
}

/** Frontmatter + body for one operation or overview page. */
export interface RenderedPage {
  data: RenderedPageData;
  body: string;
}

// Meta descriptions. A page that sets none falls back to the site-wide default,
// so a spec's pages would otherwise all ship one identical description — what
// search engines treat as duplicate content. These go in `seo.description`, not
// `description`: the prose already renders in the body, and a `description`
// frontmatter field would print it a second time as the page subtitle.
const META_DESCRIPTION_MAX = 160;
const WHITESPACE = /\s+/gu;
const TRAILING_WORD = /\s+\S*$/u;

// A list item's own closing mark, dropped where the items join into one line.
const ITEM_END = /[.;。；]$/u;

/** Markdown as single-line plain text. */
const flatten = (node: Nodes): string =>
  mdastToString(node).replaceAll(WHITESPACE, " ").trim();

/** The innermost last node of `node`: the one its text ends in. */
const lastLeaf = (node: Nodes): Nodes => {
  const last = "children" in node ? node.children.at(-1) : undefined;

  return last ? lastLeaf(last) : node;
};

/**
 * Whether a paragraph ends in a lead-in colon. Only a colon in the prose
 * counts: one closing inline code (`tenant:`) is part of the literal.
 */
const leadsIn = (paragraph: Paragraph): boolean => {
  const leaf = lastLeaf(paragraph);

  return leaf.type === "text" && endsInLeadIn(leaf.value);
};

/** A list as one line: each item's first paragraph, joined by semicolons. */
const listProse = (list: List): string =>
  list.children
    .map((item) => {
      const paragraph = item.children.find(
        (child) => child.type === "paragraph"
      );

      if (!paragraph) {
        return "";
      }

      const text = flatten(paragraph);

      // A closing mark in inline code (`SELECT 1;`) is part of the literal.
      if (lastLeaf(paragraph).type !== "text") {
        return text;
      }

      // A nested list's lead-in ("Modes:") closes like any other.
      return (leadsIn(paragraph) ? asSentence(text) : text).replace(
        ITEM_END,
        ""
      );
    })
    .filter(Boolean)
    .join("; ");

/**
 * Flatten markdown prose to its first paragraph as single-line plain text,
 * via a real parse (`mdast-util-to-string`). The regex strip this replaces
 * was lossy on literal prose — `snake_case` → `snakecase`, `C#` → `C` — and
 * these strings ship as `seo.description` meta tags. A description with no
 * paragraph (say, only a heading or list) falls back to its first block.
 *
 * A first paragraph that leads in to a list ("Supports two modes:") is cut
 * from what it introduces, so the list's items follow it on the same line. A
 * lead-in to anything else, such as a code block, is closed as a sentence.
 */
const plainProse = (markdown: string): string => {
  const { children } = fromMarkdown(markdown);
  const index = children.findIndex((node) => node.type === "paragraph");
  const paragraph = children[index];

  if (paragraph?.type !== "paragraph") {
    return children[0] ? flatten(children[0]) : "";
  }

  const text = flatten(paragraph);

  if (!leadsIn(paragraph)) {
    return text;
  }

  const next = children[index + 1];
  const items = next?.type === "list" ? listProse(next) : "";

  return items ? `${text} ${items}` : asSentence(text);
};

/** Cap `text` at `max` display columns, cutting on a word boundary. */
const clip = (text: string, max: number): string => {
  if (max <= 0) {
    return "";
  }

  if (stringWidth(text) <= max) {
    return text;
  }

  const head = columnsPrefix(text, max - 1);
  const onWordBoundary = head.replace(TRAILING_WORD, "");

  // One very long token — an endpoint path has no spaces — would be dropped
  // whole, leaving a stub. Hard-cut it instead of losing it.
  return `${stringWidth(onWordBoundary) >= max / 2 ? onWordBoundary : head}…`;
};

const apiName = (spec: ApiSpecData): string => spec.title || spec.label;

/** The spec's name as "the ___" in generated prose (see `apiNamePhrase`). */
const apiPhrase = (spec: ApiSpecData): string => apiNamePhrase(apiName(spec));

/** Human phrase for each GraphQL page kind, for meta descriptions. */
const GRAPHQL_MEMBER_PHRASES = {
  enum: "enum type",
  input: "input object type",
  interface: "interface type",
  mutation: "mutation",
  object: "object type",
  query: "query",
  scalar: "scalar type",
  subscription: "subscription",
  union: "union type",
} satisfies Record<GraphqlMember, string>;

/**
 * The spec's own prose for the operation, followed by the endpoint it documents
 * — so every operation page carries a distinct, self-describing meta
 * description even when the spec's summaries are terse. With the suffix
 * switched off (`seoDescriptionSuffix: false`, for sites whose prose isn't
 * English) the description is the prose alone, or the page `title` — a
 * language-neutral `GET /pets`, channel, or field name — when the operation
 * has no prose at all, so no page ships an empty description.
 */
const operationDescription = (
  spec: ApiSpecData,
  operation: ApiOperationRef,
  options: { suffix: boolean; title: string }
): string => {
  if (!options.suffix) {
    return clip(
      plainProse(operation.description || operation.summary) || options.title,
      META_DESCRIPTION_MAX
    );
  }

  // AsyncAPI operations act on a channel, not an HTTP endpoint; GraphQL pages
  // document a root field or a named type.
  let subject: string;

  if (spec.kind === "asyncapi") {
    subject = `${operation.method} operation on ${operation.path}`;
  } else if (spec.kind === "graphql") {
    // SAFETY: the GraphQL extractor only ever assigns member kinds as the
    // method (see `extractGraphqlOperations`).
    subject = `${operation.path} ${GRAPHQL_MEMBER_PHRASES[operation.method as GraphqlMember]}`;
  } else {
    // A webhook is a request the API sends, named rather than pathed.
    subject = `${operation.method.toUpperCase()} ${operation.path} ${operation.webhook ? "webhook" : "endpoint"}`;
  }

  const suffix = `Reference for the ${subject} in the ${apiPhrase(spec)}.`;

  // Room for the joining space and the period `closeSentence` may add, so a
  // title-like summary ("Get a flag") ends before the suffix begins.
  const prose = clip(
    plainProse(operation.description || operation.summary),
    META_DESCRIPTION_MAX - stringWidth(suffix) - 2
  );

  // `plainProse` has already closed a lead-in colon, so one still at the end
  // is a literal (`tenant:`) and keeps its period after it.
  return clip(
    [closeSentence(prose), suffix].filter(Boolean).join(" "),
    META_DESCRIPTION_MAX
  );
};

/** Prepend a markdown description (if any) above a component invocation. */
const withDescription = (description: string, component: string): string =>
  description.trim()
    ? `${descriptionMdx(description, 1)}\n\n${component}`
    : component;

export const operationMdx = (
  spec: ApiSpecData,
  operation: ApiOperationRef,
  reference?: Pick<
    ReferenceSource,
    "includeInLlms" | "includeInSearch" | "noindex" | "seoDescriptionSuffix"
  >
): RenderedPage => {
  const method = operation.method.toUpperCase();
  const graphql = spec.kind === "graphql";

  // A GraphQL page IS its field/type — `query pets` would double the badge the
  // page already renders; the other kinds title an endpoint or channel action.
  const fallbackTitle = graphql
    ? operation.path
    : operationSignature(spec, operation);

  const title = operation.summary || fallbackTitle;

  // Skip the body description when it only repeats the summary (the `<h1>`) —
  // common in specs that set summary and description to the same string.
  const description =
    operation.description.trim() === operation.summary.trim()
      ? ""
      : operation.description;

  const flags: Pick<RenderedPageData, "ai" | "deprecated"> = {};

  if (reference?.includeInLlms === false) {
    flags.ai = { exclude: true };
  }

  if (operation.deprecated) {
    flags.deprecated = true;
  }

  const searchFlags: Pick<
    NonNullable<RenderedPageData["search"]>,
    "exclude"
  > = {};

  if (reference?.includeInSearch === false) {
    searchFlags.exclude = true;
  }

  const seo: RenderedPageData["seo"] = {
    description: operationDescription(spec, operation, {
      suffix: reference?.seoDescriptionSuffix !== false,
      title,
    }),
  };

  if (reference?.noindex) {
    seo.noindex = true;
  }

  // An operation without a summary is labeled as its page is titled, by its
  // method and path: the path alone repeats for `GET /pets` and `POST /pets`.
  const sidebar: RenderedPageData["sidebar"] = { label: title };

  // GraphQL operation kinds badge like HTTP methods, but a type page's kind
  // already heads its sidebar group ("Objects", "Enums", …) — an `OBJECT`
  // badge on every row would only repeat it, so type pages get none. The
  // uppercased method is likewise an internal token on GraphQL pages, so
  // their search tags carry only the group name.
  if (!graphql || isGraphqlOperationKind(operation.method)) {
    sidebar.badge = method;
  }

  const tags = graphql ? [operation.tag] : [operation.tag, method];

  if (operation.webhook) {
    tags.push("Webhook");
  }

  return {
    body: withDescription(
      description,
      `<Operation source="${spec.slug}" id="${operation.key}" />`
    ),
    data: {
      ...flags,
      search: { ...searchFlags, tags },
      seo,
      sidebar,
      title,
      // Signals the two-column API layout (request panel instead of the TOC).
      type: "openapi-operation",
    },
  };
};

export const overviewMdx = (
  spec: ApiSpecData,
  reference?: Pick<
    ReferenceSource,
    "includeInLlms" | "includeInSearch" | "noindex"
  >,
  /** The site's word for the page's sidebar label (the default locale's). */
  strings: Pick<UIStrings["reference"], "overview"> = EN_UI.reference
): RenderedPage => {
  // Tag sections: declared tags in spec order, then any tag an operation
  // references that isn't declared under `tags`. The section headings are
  // emitted as real markdown `##` (not markup inside a component) so the
  // markdown pipeline gives them ids, permalink anchors, and table-of-contents
  // entries; only the operation-link list defers to a component.
  const operations = Object.values(spec.operations);
  // Dedupe by slug: two declared tags that slugify identically (`Store` and
  // `store`) must render one section, not the same operation list twice.
  const sections: typeof spec.tags = [];
  const known = new Set<string>();

  for (const tag of spec.tags) {
    if (!known.has(tag.slug)) {
      known.add(tag.slug);
      sections.push(tag);
    }
  }

  for (const operation of operations) {
    if (!known.has(operation.tagSlug)) {
      known.add(operation.tagSlug);
      sections.push({
        description: "",
        name: operation.tag,
        slug: operation.tagSlug,
      });
    }
  }

  const tagSections: string[] = [];

  for (const tag of sections) {
    if (!operations.some((operation) => operation.tagSlug === tag.slug)) {
      continue;
    }

    const description = tag.description.trim()
      ? [descriptionMdx(tag.description, 2)]
      : [];

    tagSections.push(
      [
        `## ${mdxSafe(tag.name)}`,
        ...description,
        `<ApiTagOperations source="${spec.slug}" tag="${tag.slug}" />`,
      ].join("\n\n")
    );
  }

  const flags: Pick<RenderedPageData, "ai" | "search"> = {};

  if (reference?.includeInLlms === false) {
    flags.ai = { exclude: true };
  }

  if (reference?.includeInSearch === false) {
    flags.search = { exclude: true };
  }

  const seo: RenderedPageData["seo"] = {
    description:
      clip(plainProse(spec.description), META_DESCRIPTION_MAX) ||
      `${apiPhrase(spec)} reference.`,
  };

  if (reference?.noindex) {
    seo.noindex = true;
  }

  return {
    body: [
      withDescription(
        spec.description,
        `<ApiOverview source="${spec.slug}" />`
      ),
      ...tagSections,
    ].join("\n\n"),
    data: {
      ...flags,
      seo,
      sidebar: { label: strings.overview },
      title: apiName(spec),
    },
  };
};
