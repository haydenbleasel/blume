import type { CaptchaSettings } from "../captcha/schema.ts";
import type { EndpointAuth } from "../components/content/api-page.ts";
import type { SearchAdapterKind } from "../search/adapters/registry.ts";
import type { StructuredDataIdentity } from "../seo/jsonld.ts";
import type { FontHead } from "../theme/fonts.ts";
import type { BlogCover, BlogPost, BlogTagCount } from "./blog.ts";
import type { UIStrings } from "./i18n-ui.ts";
import type { LocalizableLabel, ResolvedConfig } from "./schema.ts";
import type { Navigation, RouteAlternate, VersionAlternate } from "./types.ts";

/**
 * The shape of the `blume:data` virtual module — the resolved, serializable
 * snapshot of a site that custom `.astro` pages read with
 * `import data from "blume:data"`. `buildRuntimeData` (`astro/generate.ts`)
 * produces exactly this object and annotates it with {@link BlumeData}, so the
 * documented type and the emitted JSON stay in lockstep.
 */

/** Resolved site logo: an inlined SVG, or light/dark image URLs. */
export interface BlumeLogo {
  svg?: string;
  light?: string;
  dark?: string;
  dimensions?: {
    dark?: { height: number; width: number };
    light?: { height: number; width: number };
  };
  alt: string;
  href: string;
  /** Wordmark text beside the mark; `undefined` falls back to the site title. */
  text?: string;
}

/** A favicon or apple-touch-icon: a link href plus an optional MIME type. */
export interface BlumeFavicon {
  href: string;
  type?: string;
  /**
   * Dark-scheme variant: the `-dark` sibling of the resolved icon file (e.g.
   * `icon.svg` → `icon-dark.svg`), or the bundled default pair. When set, the
   * layout emits an unconditional light link plus both icons behind
   * `media="(prefers-color-scheme: …)"` so a dark mark doesn't vanish against
   * dark browser chrome.
   */
  dark?: { href: string; type?: string };
}

/**
 * Announcement banner, normalized from its config (string shorthand or
 * object). `content` and the link's `text` may be per-locale maps, resolved
 * when the banner renders (see `core/localizable.ts`).
 */
export interface BlumeBanner {
  content: LocalizableLabel;
  link?: { href: string; text: LocalizableLabel };
  dismissible: boolean;
  /** Dismissal key: the configured id, else the content itself. */
  key: string;
}

/** A generated syndication feed surfaced in the UI. */
export interface BlumeFeed {
  href: string;
  title: string;
}

/** One configured locale, as exposed to the runtime. */
export interface BlumeDataLocale {
  code: string;
  dir: "ltr" | "rtl";
  label: string;
}

/** Resolved i18n settings; `null` when the site is single-locale. */
export interface BlumeDataI18n {
  defaultLocale: string;
  /** Locale whose content renders for a missing translation; `null` disables it. */
  fallbackLocale: string | null;
  hideDefaultLocalePrefix: boolean;
  locales: BlumeDataLocale[];
  /** Send visitors from the default home page to their browser's language. */
  routeByBrowserLanguage: boolean;
}

/** A single content route, with the metadata custom pages can read. */
export interface BlumeRoute {
  /** Locales this logical page is translated into (excludes fallbacks). */
  alternates: RouteAlternate[];
  /** Astro collection the entry renders through (`"docs"` | `"staged"`). */
  collection: string;
  /** The page's content type: its `type`, else `content.defaultType`. */
  contentType: string;
  /**
   * Meta description as the page head renders it (`seo.description` over the
   * front matter `description`), or `null` when the page declares neither.
   */
  description: string | null;
  draft: boolean;
  /** "Edit this page" URL, or `null` when no repo/source provides one. */
  editUrl: string | null;
  /** Astro collection entry id (for `getEntry`/`getCollection`); matches `id`. */
  entryId: string;
  /** True when this route renders fallback content for a missing translation. */
  fallback: boolean;
  hidden: boolean;
  /**
   * The translations the page head links as hreflang alternates: the
   * indexable ones, so a `noindex` or hidden translation is left out (see
   * `hreflangAlternates`).
   */
  hreflang: RouteAlternate[];
  id: string;
  /** Whether the page is part of the search index. */
  indexable: boolean;
  /** ISO "last updated" date when the feature is on, else `null`. */
  lastModified: string | null;
  /** Resolved locale code (the default locale when not under i18n). */
  locale: string;
  /**
   * True when the page's source publishes one language only (GitHub
   * Releases), so the page renders without a language switcher.
   */
  monolingual: boolean;
  path: string;
  /**
   * The git commit that added the page's source, as an ISO date, when
   * `seo.datePublished` is `"git"` and front matter carries no date; else
   * `null`.
   */
  published: string | null;
  title: string;
  /** Resolved docs version (`""` for the current docs). */
  version: string;
  /**
   * Versions this logical page exists in within this route's locale — the
   * current version first, then archived versions in configured order. Empty
   * when versioning is off.
   */
  versionAlternates: VersionAlternate[];
}

/** Site-wide settings derived from `blume.config` — the `config` field of {@link BlumeData}. */
export interface BlumeDataConfig {
  /** Analytics adapter descriptors, in configured order; empty when none. */
  analytics: ResolvedConfig["analytics"];
  /** Apple touch icon, or `null` when none is configured/detected. */
  appleIcon: BlumeFavicon | null;
  /** The assistant's empty-state suggestions, or `null` when the assistant is off. */
  assistant: {
    /** The bot check's public settings, or `null` without one. */
    captcha: CaptchaSettings | null;
    disclosure?: NonNullable<ResolvedConfig["ai"]["assistant"]>["disclosure"];
    endpoint: string | null;
    suggestions: NonNullable<ResolvedConfig["ai"]["assistant"]>["suggestions"];
    /** The Contact support link (`ai.assistant.support`), or `null`. */
    support: string | null;
  } | null;
  /**
   * Defaults for hand-written endpoint pages (`api` frontmatter): the server a
   * path joins, the default auth, and the playground, its `proxy` resolved to
   * the URL sends go through (the built-in route under `basePath`) or `false`.
   */
  api: {
    auth?: EndpointAuth;
    playground: { enabled: boolean; proxy: string | false };
    server?: string;
  };
  banner: BlumeBanner | null;
  /** Site-wide route mount point, normalized to `""` or `/seg` (see config). */
  basePath: string;
  /** `markdown.code.theme`: light/dark Shiki themes for code surfaces. */
  codeThemes: ResolvedConfig["markdown"]["code"]["theme"];
  /** `markdown.code.wrap`: wrap long code lines instead of scrolling. */
  codeWrap: boolean;
  /**
   * The consent adapter's descriptor, or `null` without one. When set, the
   * layouts hold analytics until the reader allows it.
   */
  consent: ResolvedConfig["consent"];
  /** `dateFormat`: `Intl.DateTimeFormat` options for the date stamps. */
  dateFormat: ResolvedConfig["dateFormat"];
  description: string | undefined;
  /**
   * Which agent-discovery resources exist for every layout to advertise in its
   * page's `<head>` (`agents.agentReadability`, `agents.llmsTxt.enabled`) via
   * the shared `DiscoveryLinks.astro` partial — the HTML counterpart of the
   * homepage-only HTTP `Link` header, for agents that enter on a deep page
   * (see `ai/link-headers.ts`). `sitemap` (`seo.sitemap` with a
   * `deployment.site`, the condition under which one is emitted) feeds the
   * 404 page's recovery links rather than the head.
   */
  discovery: {
    agentReadability: boolean;
    /** Whether the AI Catalog / ARD manifest is published (`agents.catalog`). */
    aiCatalog: boolean;
    /** Whether the JSON docs API and its `/openapi.json` are published. */
    api: boolean;
    llmsTxt: boolean;
    sitemap: boolean;
  };
  favicon: BlumeFavicon;
  /** Whether pages end with the "Was this page helpful?" rating. */
  feedback: boolean;
  /** Whether the rating asks for a written comment after it (`feedback.comments`). */
  feedbackComments: boolean;
  /** `footer`: the copyright line, links, and social profile icons, or `null` when unset. */
  footer: ResolvedConfig["footer"] | null;
  /**
   * Repo coordinates for content components that address the API or build
   * their own repo links (`<GithubInfo>`, the OG card's footer slug), carrying
   * `host`/`api` so an Enterprise instance is reachable; `null` when `github`
   * is unset. The plain repository URL stays on `repoUrl`.
   */
  github: { api: string; host: string; owner: string; repo: string } | null;
  i18n: BlumeDataI18n | null;
  /**
   * Site identity for JSON-LD (`seo.organization`, `seo.software`), read by
   * the layouts straight from the snapshot so custom pages get it without
   * threading a prop; `null` when neither is configured.
   */
  identity: StructuredDataIdentity | null;
  /** `markdown.imageZoom`: click-to-zoom content images. */
  imageZoom: boolean;
  logo: BlumeLogo | null;
  /**
   * Hosted MCP server, or `null` when MCP is off, with the clients its
   * "Connect to MCP" page action lists (`agents.mcp.clients`), in order.
   */
  mcp: {
    clients: ResolvedConfig["agents"]["mcp"]["clients"];
    name: string;
    route: string;
  } | null;
  /** `seo.metatags`: the site's own tags for every page's head, or `null`. */
  metatags: Record<string, string> | null;
  /**
   * "Listen to this page": `generated` when a `narration.provider` makes
   * `blume build` write audio clips the player should look for, else the
   * player reads with browser voices. `null` when narration is off.
   */
  narration: { generated: boolean } | null;
  /**
   * Open Graph image generation. Card fonts are baked into the generated OG
   * endpoint (they can carry absolute build-machine paths) and deliberately
   * kept out of this snapshot, which pages serialize into HTML.
   */
  og: {
    image?: string | Record<string, string>;
    /**
     * Site-wide card subtitle: `seo.og.description` (`false` omits it) over
     * the site description. A page with its own description shows that
     * instead; this is the fallback for pages without one.
     */
    description?: string;
    enabled: boolean;
    /** Inlined SVG brand mark; `false` renders the card without any mark. */
    logo?: string | false;
    palette?: ResolvedConfig["seo"]["og"]["palette"];
    /**
     * Footer site text: `seo.og.site` if set (`false` hides it), otherwise
     * the deployment site's host plus `deployment.base` (`docs.acme.com`,
     * `user.github.io/repo`) — so a subpath deploy's card names the actual
     * site rather than the platform's shared apex host.
     */
    site?: string;
  };
  /**
   * "Open in chat" page-action providers (`ai.openInChat`), in display order;
   * empty hides the action.
   */
  openInChat: ResolvedConfig["ai"]["openInChat"];
  /** Repository URL for header/edit links, or `null`. */
  repoUrl: string | null;
  search: {
    /** `search.analytics`: whether the dialog's events carry each query's text. */
    analytics: { queries: boolean };
    enabled: boolean;
    /** Resolved empty-state links; empty when unset (Search falls back to sidebar). */
    popular: { icon?: string; label: string; route: string }[];
    /** The configured adapter's kind (`none` when search is disabled). */
    provider: SearchAdapterKind;
  };
  /** Deployment site URL, or `null` when none is configured/detected. */
  site: string | null;
  jsonLd: ResolvedConfig["seo"]["jsonLd"];
  structuredData: boolean;
  theme: ResolvedConfig["theme"];
  title: string;
  /** Table-of-contents settings: whether to show it and the heading range. */
  toc: ResolvedConfig["toc"];
  /** Docs versioning config; `null` when the site is unversioned. */
  versions: NonNullable<ResolvedConfig["versions"]> | null;
  /**
   * WebMCP in-page tools (`agents.webmcp`), plus whether llms.txt exists for the
   * list tool to fetch (`agents.llmsTxt.enabled`) and whether a skills index
   * is served for `read_skill`.
   */
  webmcp: { enabled: boolean; llms: boolean; skills: boolean };
  /** X (Twitter) attribution: the site's account, and a default creator. */
  x: { creator?: string; handle?: string };
}

/**
 * The `discovery` flags the head partial (`components/layout/DiscoveryLinks.astro`)
 * advertises — every layout's `discovery` prop is typed from here so a renamed
 * or added flag surfaces in the shells at typecheck instead of drifting.
 */
export type DiscoveryHeadLinks = Pick<
  BlumeDataConfig["discovery"],
  "agentReadability" | "aiCatalog" | "llmsTxt"
>;

/**
 * The compact snapshot the layout serializes into the page for React island
 * hooks (`blume/hooks`). Islands hydrate independently, so this is read from a
 * `<script type="application/json" id="blume-client-data">` tag rather than
 * React context.
 */
export interface BlumeClientData {
  config: BlumeDataConfig;
  navigation: Navigation;
  page: { route: string; title: string };
}

/** A blog post as the page data carries it: its cover's local file left out. */
export type BlumeBlogPost = Omit<BlogPost, "cover"> & {
  cover: Omit<BlogCover, "file"> | null;
};

/** The `blume:data` module a Blume site's custom pages import. */
export interface BlumeData {
  /**
   * The blog: its posts, newest first, every locale and version — what the
   * `/blog` index, the tag pages, and each post's byline and footer read —
   * and the tags of the posts the index lists, each with a page at
   * `/blog/tags/<slug>` (a tag whose route a redirect answers is left out).
   * Empty without `type: blog` pages.
   */
  blog: { posts: BlumeBlogPost[]; tags: BlogTagCount[] };
  /**
   * When the generated changelog index last changed (ISO 8601): its newest
   * indexable entry's date (see `ai/changelog-markdown.ts`). Null with no
   * dated entry.
   */
  changelogModified: string | null;
  config: BlumeDataConfig;
  feeds: BlumeFeed[];
  /** Configured fonts for the head: CSS variable + preload weights per family. */
  fontCssVars: FontHead[];
  /** Sidebar + tab tree for the default locale. */
  navigation: Navigation;
  /** Per-locale navigation trees, keyed by locale code (empty without i18n). */
  navigationByLocale: Record<string, Navigation>;
  /**
   * Per-archived-version navigation trees, keyed by version id and then locale
   * code (`""` on a single-locale site). Empty when versioning is off.
   */
  navigationByVersion: Record<string, Record<string, Navigation>>;
  routes: BlumeRoute[];
  /**
   * The sidebar's width on a dated type's pages, where its config sets one
   * (`blog.sidebar.width`, `changelog.sidebar.width`).
   */
  sidebarWidths: Partial<Record<"blog" | "changelog", string>>;
  /** Resolved UI strings for the default locale. */
  ui: UIStrings;
  /** Per-locale UI strings, keyed by locale code (empty without i18n). */
  uiByLocale: Record<string, UIStrings>;
}
