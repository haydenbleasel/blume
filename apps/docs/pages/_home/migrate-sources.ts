import { hostLogos } from "./host-logos.ts";

// The migration sources `blume migrate` handles: each brand's mark, name, and
// what the agent does for it. Shared by the homepage's Migrate picker and the
// /compare pages.

/**
 * The one-liner that migrates a site from `source`: the CLI names the source
 * and opens Codex on the `blume-migrate` skill bundled in the package
 * (`--claude` for Claude Code, shown beside the command).
 */
export const migrateCommand = (source: string): string =>
  `npx blume migrate ${source} --codex`;

export const logos = {
  docsify: { src: "/logos/docsify.svg" },
  docus: { src: "/logos/docus.svg", lightBackground: true },
  docusaurus: { src: "/logos/docusaurus.svg" },
  fern: { src: "/logos/fern.png" },
  fumadocs: { src: "/logos/fumadocs.png" },
  gitbook: { src: "/logos/gitbook.svg", dark: "/logos/gitbook-dark.svg" },
  "github-wiki": hostLogos.github,
  jekyll: { src: "/logos/jekyll.png" },
  mdbook: { src: "/logos/mdbook.svg" },
  mintlify: { src: "/logos/mintlify.png" },
  mkdocs: { src: "/logos/mkdocs.png" },
  nextra: { src: "/logos/nextra.svg" },
  readme: { src: "/logos/readme.svg", lightBackground: true },
  redocly: { src: "/logos/redocly.ico", lightBackground: true },
  starlight: { src: "/logos/starlight.svg" },
  vitepress: { src: "/logos/vitepress.svg" },
  vuepress: { src: "/logos/vuepress.png" },
};

export const sources = [
  {
    body: "The agent translates docs.json to blume.config.ts, reshapes config-driven navigation into folders and tabs, rewrites callouts to directives, inlines snippets, and maps Font Awesome icons to their Lucide equivalents.",
    id: "mintlify",
    logo: logos.mintlify,
    name: "Mintlify",
  },
  {
    body: "The agent moves your content/docs tree into place, turns every meta.json into a typed meta.ts, and rewrites Cards, Accordions, and Tabs to Blume's components — includes, frontmatter, and folder order intact.",
    id: "fumadocs",
    logo: logos.fumadocs,
    name: "Fumadocs",
  },
  {
    body: "The agent maps docusaurus.config and sidebars.js onto Blume, keeps your admonitions as directives, converts Tabs and _category_.json, and reports the swizzled-theme chrome it can't carry over.",
    id: "docusaurus",
    logo: logos.docusaurus,
    name: "Docusaurus",
  },
  {
    body: "The agent reads your starlight() config and src/content/docs collection, turns asides into directives, renames CardGrid, LinkCard, and TabItem, and maps the Starlight icon set to Lucide.",
    id: "starlight",
    logo: logos.starlight,
    name: "Starlight",
  },
  {
    body: "The agent brings your Nextra pages across as Blume MDX and turns every _meta file into a typed meta.ts — navigation order and frontmatter intact, callouts converted to directives.",
    id: "nextra",
    logo: logos.nextra,
    name: "Nextra",
  },
  {
    body: "The agent moves every page to the URL SUMMARY.md gave it, converts hints, tabs, steppers, and content refs to directives and components, turns reusable content into includes, and pins GitBook's heading anchors so old deep links still land.",
    id: "gitbook",
    logo: logos.gitbook,
    name: "GitBook",
  },
  {
    body: "The agent runs a codemod that turns admonitions, content tabs, and snippets into directives, tabs, and includes, rebuilds the mkdocs.yml nav as folders without changing a URL, and pins old heading anchors.",
    guide: "migrate-from-mkdocs-material",
    id: "mkdocs",
    logo: logos.mkdocs,
    name: "MkDocs",
  },
  {
    body: "The agent runs a bundled codemod that keeps every page at its flat ReadMe URL, turns callouts, code tabs, and ReadMe's components into Blume's, and generates your API reference from the OpenAPI files you sync, redirecting every old endpoint URL.",
    id: "readme",
    logo: logos.readme,
    name: "ReadMe",
  },
  {
    body: "The agent maps .vitepress/config onto Blume, runs a codemod that turns containers, code groups, and snippet imports into directives, CodeGroup, and includes, rebuilds sidebar groups as folders without changing a URL, redirects every .html page, and pins old heading anchors.",
    id: "vitepress",
    logo: logos.vitepress,
    name: "VitePress",
  },
  {
    body: "The agent rebuilds docs.yml navigation as folders that keep every page URL, converts callouts, code groups, and cards, exports a Fern Definition to OpenAPI with a redirect for every endpoint, and leaves SDK generation in fern/ untouched.",
    id: "fern",
    logo: logos.fern,
    name: "Fern",
  },
  {
    body: "The agent converts Markdoc tags to directives and components, rebuilds sidebars.yaml as folders and tabs, gives each OpenAPI file a native reference, and generates a redirect for every old operation URL, leaving your lint config in redocly.yaml.",
    id: "redocly",
    logo: logos.redocly,
    name: "Redocly",
  },
  {
    body: "The agent maps .vuepress/config onto Blume, renames README indexes, converts containers, badges, and code groups in every language, rebuilds sidebars as folders without changing a URL, redirects every .html page, and pins old heading anchors.",
    id: "vuepress",
    logo: logos.vuepress,
    name: "VuePress",
  },
  {
    body: "The agent runs a codemod that turns !> callouts, docsify-tabs, and ':include' links into directives, Tabs, and includes, rebuilds _sidebar.md as folders, and adds a small script so every old #/ link and ?id= anchor still lands on its page and heading.",
    id: "docsify",
    logo: logos.docsify,
    name: "Docsify",
  },
  {
    body: "The agent maps app.config and nuxt.config onto Blume, runs a codemod that turns MDC callouts, cards, steps, tabs, and code groups into directives and Blume components, writes each .navigation.yml as a meta.ts, keeps every URL, and keeps the assistant and MCP server on server output.",
    id: "docus",
    logo: logos.docus,
    name: "Docus",
  },
  {
    body: "The agent rebuilds SUMMARY.md as folders that keep each chapter's path, redirects every old .html URL, turns {{#include}} anchors into excerpts generated from your code on every build, strips hidden Rust lines, converts admonish blocks to directives, and pins old heading anchors.",
    id: "mdbook",
    logo: logos.mdbook,
    name: "mdBook",
  },
  {
    body: "The agent runs a codemod that turns Kramdown callouts, Liquid includes, and Just the Docs front matter into directives, includes, and folders, rebuilds the old sidebar without changing a URL, and pins old heading anchors.",
    id: "jekyll",
    logo: logos.jekyll,
    name: "Jekyll",
  },
  {
    body: "The agent runs a codemod that gives every wiki page a clean URL, turns [[wiki links]], alerts, and the wiki's own images into Blume links, callouts, and files, rebuilds _Sidebar.md as folders, and prepares a link stub for every old wiki page, since GitHub can't redirect them.",
    id: "github-wiki",
    logo: logos["github-wiki"],
    name: "GitHub Wiki",
  },
];

export type MigrateSource = (typeof sources)[number];

/** A migration source by id, for pages built around one tool. */
export const sourceById = (id: string): MigrateSource => {
  const source = sources.find((candidate) => candidate.id === id);

  if (!source) {
    throw new Error(`Unknown migration source: ${id}`);
  }

  return source;
};
