import type { AstroIntegration } from "astro";
import type { z } from "zod";

import type { AskRetrievalOptions } from "../ai/ask-context.ts";
import type {
  AssistantAdapter,
  AssistantGatewayAdapter,
  AssistantOpenAIAdapter,
} from "../ai/ask.ts";
import type { ComponentMarkdown } from "../ai/component-markdown.ts";
import type { AnalyticsAdapter } from "../analytics/schema.ts";
import type { CaptchaAdapter } from "../captcha/schema.ts";
import type { ConsentAdapter } from "../consent/schema.ts";
import type { DeploymentInput } from "../deploy/adapters/registry.ts";
import type { CodeTheme } from "../markdown/themes.ts";
import type { RateLimitAdapter } from "../ratelimit/schema.ts";
import type { PlaygroundOptions } from "../reference/options.ts";
import type { ReferenceAdapter } from "../reference/schema.ts";
import type { AnySearchAdapter } from "../search/adapters/registry.ts";
import type { SourceAdapterInput } from "../sources/registry.ts";
import type { FontSlug } from "../theme/fonts.ts";
import type { FooterSocial } from "./footer.ts";
import type {
  blumeConfigSchema,
  McpClient,
  McpCustomClient,
  OpenInChatProvider,
  SidebarDisplay,
  SidebarItemConfig,
} from "./schema.ts";
import type { StandardSchema } from "./standard-schema.ts";

/**
 * The public, hand-documented authoring type for `blume.config.ts`.
 *
 * This interface mirrors the input side of {@link blumeConfigSchema} — the Zod
 * schema is still the single source of validation truth, but the schema's
 * inferred type carries no doc comments, so this parallel interface exists
 * purely to give editors rich per-field hover text and autocomplete. A
 * compile-time guard at the bottom of this file fails `tsc` if the two ever
 * drift, so keep them in sync.
 *
 * @see {@link defineConfig} — the helper you actually call.
 */

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/**
 * A literal union that still accepts any other string, so known values
 * autocomplete without rejecting custom ones (matches the schema's `string`).
 */
type LiteralUnion<T extends string> = T | (string & Record<never, never>);

/**
 * A per-color-mode value: a single string applies to both light and dark; the
 * object form sets each mode independently (either key may be omitted to
 * override just one mode).
 */
export type PerModeValue = string | { dark?: string; light?: string };

// ---------------------------------------------------------------------------
// Brand: logo & banner
// ---------------------------------------------------------------------------

/** The logo mark: a single image path/URL, or per-mode variants with alt text. */
export type LogoImage =
  | string
  | {
      /** Alt text for the mark. */
      alt?: string;
      /** Image shown in dark mode. */
      dark?: string;
      /** Image shown in light mode. */
      light?: string;
    };

/**
 * Site logo. A bare string is the image shorthand. The object form splits the
 * brand into an optional `image` mark and an optional wordmark `text`, so a site
 * can show an image-only logo, a text-only logo, or both.
 */
export type LogoConfig =
  | string
  | {
      /** Overrides the brand link target. Defaults to `/`. */
      href?: string;
      /** The logo mark. Omit for a text-only brand. */
      image?: LogoImage;
      /**
       * Wordmark text beside the mark. Omit to fall back to the site `title`;
       * set to `""` to render the mark alone.
       */
      text?: string;
    };

/**
 * Site-wide announcement banner shown above the header. A bare string is the
 * banner text; the object form adds an optional call-to-action link and
 * dismiss behavior.
 */
export type BannerConfig =
  | string
  | {
      /** The banner message, or a map of locale code to message. */
      content: LocalizableLabel;
      /** Show a dismiss button; the choice is remembered per visitor. */
      dismissible?: boolean;
      /**
       * Stable key for remembering dismissal; defaults to the content (the
       * default locale's, for a per-locale map).
       */
      id?: string;
      /** An optional call-to-action link. */
      link?: {
        /** Link target (internal route or external URL). */
        href: string;
        /** Link text, or a map of locale code to text. */
        text: LocalizableLabel;
      };
    };

/** Defaults for hand-written endpoint pages, the ones with `api` frontmatter. */
export interface ApiConfig {
  /** How requests authenticate, unless a page sets `authMethod`. Defaults to none. */
  auth?: {
    method: "bearer" | "basic" | "key" | "none";
    /** The header an API key goes in. Defaults to `x-api-key`. */
    name?: string;
  };
  /**
   * The Try it panel: `false` hides it, and `{ proxy }` sends requests through
   * a CORS proxy, a URL or `true` for the built-in `/_api-proxy` route (server
   * output only). Defaults to `true`, sending directly.
   */
  playground?: PlaygroundOptions;
  /** The base URL an `api` path joins, like `https://api.acme.com/v1`. */
  server?: string;
}

/** A link in the footer's row. */
export interface FooterLink {
  /** Link target (internal route or external URL). An external href opens in a new tab. */
  href: string;
  /** Link text, or a map of locale code to text. */
  label: LocalizableLabel;
}

/**
 * The site footer, below the content on every page: a row of links on one
 * side, social profile icons on the other, and a copyright line centered
 * between them.
 */
export interface FooterConfig {
  /**
   * A line of plain text centered between the links and the icons, like
   * `© 2026 Acme, Inc.`, or a map of locale code to text.
   */
  copyright?: LocalizableLabel;
  /** Links in one row, left to right. */
  links?: FooterLink[];
  /**
   * Social profiles, platform to URL, shown as icons in the order written:
   * `{ github: "https://github.com/acme", x: "https://x.com/acme" }`.
   */
  socials?: Partial<Record<FooterSocial, string>>;
}

/**
 * The generated `/changelog` index's heading and description. Each is a
 * string, or a map of locale code to text; the index renders in the default
 * locale. Unset, they're the `changelog` UI strings (`Changelog` in English),
 * which `i18n.ui` translates.
 */
export interface ChangelogConfig {
  /** The index's description, below its heading and in its meta description. */
  description?: LocalizableLabel;
  /** The index's heading, page title, and OG card title. */
  title?: LocalizableLabel;
}

/**
 * Where content lives and how it's discovered. `root`/`include`/`exclude` are
 * zero-config shorthand for a single `filesystem()` source; set `sources` to
 * compose adapters instead, and move those fields into its `filesystem()`
 * entry — the two forms can't be combined.
 */
export interface ContentConfig {
  /** Default page `type` for content that sets none. Defaults to `doc`. */
  defaultType?: string;
  /** Glob patterns to ignore, on top of `["**\/_*", "**\/.*"]`; a `!pattern` entry stops ignoring that pattern, a default included. Shorthand; not allowed beside `sources`. */
  exclude?: string[];
  /** Glob patterns to include. Defaults to `["**\/*.{md,mdx}"]`. Shorthand; not allowed beside `sources`. */
  include?: string[];
  /** Directory of standalone `pages` (outside the docs tree). Defaults to `pages`. */
  pages?: string;
  /** Content root directory, relative to the project root. Defaults to `docs`. Shorthand; not allowed beside `sources`. */
  root?: string;
  /**
   * Content source adapters from `blume/sources`, read in order:
   * `filesystem({ root })`, `mdxRemote({ github })`, `githubReleases({ owner,
   * repo })`, `sanity({ projectId, dataset, query })`, `notion({ database })`,
   * `contentful({ space, contentType })`, `payload({ url, collection })`,
   * `strapi({ url, contentType })`, `obsidian({ vault })`, or `custom(source)`
   * for any `ContentSource`
   * implementation. When set it replaces the implicit filesystem source, so
   * list a `filesystem()` entry for local docs.
   */
  sources?: SourceAdapterInput[];
  /**
   * Per-type content definitions, keyed by the frontmatter `type` they apply
   * to (including `defaultType`, for pages that set none):
   *
   * ```ts
   * import { z } from "zod";
   *
   * content: {
   *   types: {
   *     rfc: {
   *       frontmatter: {
   *         domain: z.string(),
   *         status: z.enum(["draft", "enforced"]),
   *       },
   *     },
   *   },
   * },
   * ```
   */
  types?: Record<string, ContentTypeConfig>;
}

/**
 * A per-type content definition: configuration that applies only to pages
 * whose resolved frontmatter `type` matches the map key.
 */
export interface ContentTypeConfig {
  /**
   * Custom frontmatter keys whose values become filterable facets for pages
   * of this type. Faceted values ride along on search documents
   * (`blume-search.json` and the MCP index), and the MCP `search_docs` and
   * `list_pages` tools accept a `filters` input matching against them:
   *
   * ```ts
   * content: {
   *   types: {
   *     rfc: {
   *       facets: ["domain", "status"],
   *       frontmatter: { domain: z.string(), status: z.string() },
   *     },
   *   },
   * },
   * ```
   *
   * Each name must be a custom key declared for the type — in its
   * `frontmatter` map or the site-wide `frontmatter.extend`. String values
   * facet as-is; numbers and booleans are stringified; anything else
   * (objects, arrays, transformed dates) does not facet.
   */
  facets?: string[];
  /**
   * Custom frontmatter keys for pages of this type, layered on top of the
   * site-wide `frontmatter.extend` (a key can be declared in one or the
   * other, not both). Schemas follow the same rules as `extend`: any
   * Standard Schema library works, every declared key is validated on every
   * page of the type — absent ones included — so a required schema enforces
   * the key type-wide (mark it `.optional()` to validate only when present),
   * and validated values land on the page record's `custom` field. Built-in
   * frontmatter fields cannot be redeclared.
   */
  frontmatter?: Record<string, StandardSchema>;
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

/**
 * A label, optionally per locale (header tabs and links, the banner, the
 * footer): a plain string, or a map of locale
 * code to label (`{ en: "Docs", ja: "ドキュメント" }`). The active locale's
 * entry wins, then the default locale's, then the map's first entry.
 */
export type LocalizableLabel = string | Record<string, string>;

/** A single item inside a header tab's dropdown. */
export interface NavTabItem {
  /** Secondary line under the label. */
  description?: string;
  /** Lucide icon name shown beside the label. */
  icon?: string;
  /** Item label, optionally per locale. */
  label: LocalizableLabel;
  /** Route the item links to. */
  path: string;
  /** Short tag/pill (e.g. `New`, `Beta`). */
  tag?: string;
}

/** A top-level tab in the header, optionally opening a dropdown of items. */
export interface NavTab {
  /**
   * Where the tab links to, when that differs from `path`. `path` scopes the
   * sidebar section and matches the active tab; without `href`, a section whose
   * `path` isn't itself a page falls back to the section's first page, or keeps
   * `path` when the section has no linkable page at all. Set this to send
   * readers somewhere else — e.g. a generated `/changelog` index, or a custom
   * `.astro` landing page, neither of which is part of the content tree.
   */
  href?: string;
  /** Lucide icon name shown beside the label. */
  icon?: string;
  /** Dropdown items; omit for a plain link tab. */
  items?: NavTabItem[];
  /** Tab label, optionally per locale. */
  label: LocalizableLabel;
  /** Route the tab links to. */
  path: string;
}

/** A single option in a header selector (version, language, product, …). */
export interface NavSelectorItem {
  /** Secondary line under the label. */
  description?: string;
  /** Lucide icon name shown beside the label. */
  icon?: string;
  /** Option label. */
  label: string;
  /** Route the option links to. */
  path: string;
  /** Short tag/pill. */
  tag?: string;
}

/**
 * A header dropdown for switching context — versions, languages, products, or a
 * generic dropdown. `kind` drives the icon and a11y labeling.
 */
/** Context-partition selector kinds (a versioned/localized/multi-product site). */
type NavSelectorContextKind = "product" | "version";

/** What a header selector switches between. */
type NavSelectorKind = "dropdown" | "language" | NavSelectorContextKind;

export interface NavSelector {
  /** The options shown in the dropdown. */
  items?: NavSelectorItem[];
  /** What the selector switches between. */
  kind: NavSelectorKind;
  /** Selector label / current value. */
  label: string;
}

/**
 * A pinned link rendered above the sidebar sections — a blog, changelog, or
 * contact page that stays reachable regardless of the active tab. `href` may be
 * an internal route or an external URL.
 */
export interface FeaturedLink {
  /** Link target. */
  href: string;
  /** Lucide icon name shown beside the label. */
  icon?: string;
  /** Link label, or a map of locale code to label. */
  label: LocalizableLabel;
}

/**
 * The sidebar. Omit `items` to generate the sidebar from the content tree;
 * provide `items` for a fully explicit sidebar. `display` sets how every group
 * renders by default (an individual group may override it). A bare array is
 * shorthand for `{ items }`.
 */
export type SidebarConfig =
  | SidebarItemConfig[]
  | {
      /**
       * Default group rendering: `flat` (header + list), `group` (collapsible
       * disclosure), or `page` (drill-in sub-panel). Defaults to `flat`.
       */
      display?: SidebarDisplay;
      /** Explicit sidebar nodes; omit to auto-generate from content. */
      items?: SidebarItemConfig[];
    };

/** A plain header link, or the header's single call to action. */
export interface HeaderAction {
  /** Link target. An external href opens in a new tab. */
  href: string;
  /** Link label, or a map of locale code to label. */
  label: LocalizableLabel;
}

/** Header, sidebar, tabs, and switcher configuration. */
export interface NavigationConfig {
  /** Plain links in the header, left of the icon buttons. */
  actions?: HeaderAction[];
  /** The single primary call to action in the header, as a filled button. */
  cta?: HeaderAction;
  /** Pinned links shown above the generated sidebar sections. */
  featured?: FeaturedLink[];
  /**
   * The GitHub link in the footer. `true` derives it from `github` (the
   * default), `false` hides it, and an absolute URL points it anywhere on
   * GitHub — an organization, say, when the docs repo itself is private.
   */
  repo?: boolean | string;
  /** Context switchers shown in the header (versions, languages, …). */
  selectors?: NavSelector[];
  /** Sidebar behavior and (optionally) an explicit sidebar tree. */
  sidebar?: SidebarConfig;
  /** Top-level tabs shown in the header. */
  tabs?: NavTab[];
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

/** Fallback stack category for a custom font. */
export type FontFallback = "sans" | "serif" | "mono";

/**
 * Any family from a zero-config Astro font provider, by name. Self-hosted and
 * optimized like the curated slugs.
 */
export interface RemoteFontInput {
  /** Fallback stack. Defaults to `mono` for the mono role, `sans` otherwise. */
  fallback?: FontFallback;
  /** Family name as the provider lists it, e.g. `"Noto Sans JP"`. */
  name: string;
  /** Which provider serves the family. Defaults to `google`. */
  provider?: "google" | "fontsource" | "bunny" | "fontshare";
  /**
   * Character subsets to load (`"latin"`, `"vietnamese"`, `"cyrillic"`, …).
   * Defaults to `latin` plus whatever the configured locales need.
   */
  subsets?: string[];
  /** Weights (or variable ranges like `"100..900"`) to load. Defaults to `[400, 500, 600, 700]`. */
  weights?: (number | string)[];
}

/** One local `@font-face`: a file plus optional weight/style (else inferred). */
export interface LocalFontVariantInput {
  /** Font file path, relative to the project root. */
  src: string;
  /** Face style; inferred from the file when omitted. */
  style?: "normal" | "italic" | "oblique";
  /** Face weight (a number or `"100..900"` range); inferred when omitted. */
  weight?: number | string;
}

/** A self-hosted family loaded from font files in the project. */
export interface LocalFontInput {
  /** Fallback stack. Defaults to `mono` for the mono role, `sans` otherwise. */
  fallback?: FontFallback;
  /** Family name used in CSS and the OG card. */
  name: string;
  /** The faces to declare (at least one). */
  variants: LocalFontVariantInput[];
}

/** A role's font: curated slug, remote-provider family, or local files. */
export type FontInput =
  | LiteralUnion<FontSlug>
  | RemoteFontInput
  | LocalFontInput;

/** The three type roles: a curated slug, any provider family, or local files. */
export interface FontsConfig {
  /** Body / prose font. Defaults to `inter`. */
  body?: FontInput;
  /** Display / heading font. Defaults to `inter` (shared with the body). */
  display?: FontInput;
  /** Monospace / code font. Defaults to `ibm-plex-mono`. */
  mono?: FontInput;
}

/** Colors, fonts, radius, and color-mode behavior. */
/** Corner radius scale (`none`/`sm` tighter, `md`/`lg` rounder). */
type RadiusScaleTight = "none" | "sm";

type RadiusScaleRound = "md" | "lg";

type RadiusScale = RadiusScaleTight | RadiusScaleRound;

export interface ThemeConfig {
  /**
   * Accent color. A palette name (`blue`, `purple`, `green`, …) or any CSS
   * color applies to both modes; the object form sets each mode. Defaults to
   * `blue`.
   */
  accent?: string | { dark: string; light: string };
  /** Optional distinct color for call-to-action surfaces. */
  action?: string;
  /** Page background color, per mode. */
  background?: PerModeValue;
  /** Page background image (CSS `background-image` value), per mode. */
  backgroundImage?: PerModeValue;
  /** Font selection for body, display, and mono roles. */
  fonts?: FontsConfig;
  /** Initial color mode. Defaults to `system`. */
  mode?: "system" | "light" | "dark";
  /** Corner radius scale. Defaults to `md`. */
  radius?: RadiusScale;
  /**
   * Show the header's light/dark toggle. Defaults to `true`. `false` hides it
   * and ignores any choice a reader saved earlier, so every page renders in
   * `mode` (`system` follows the reader's OS setting).
   */
  toggle?: boolean;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** A curated link for the search dialog empty state. */
export interface SearchPopularLink {
  /** Internal route or external URL. */
  href: string;
  /**
   * Icon shown beside the label — a built-in name, image path/URL, or inline
   * SVG (same as nav icons). Defaults to the file glyph.
   */
  icon?: string;
  /** Link label shown in the dialog. */
  label: string;
}

/**
 * The search backend: an adapter from `blume/search` — `orama()` (the
 * default), `flexsearch()`, `pagefind()`, `algolia({…})`, `oramaCloud({…})`,
 * `typesense({…})`, `mixedbread({…})` — or `false` to disable search. Each
 * adapter is a plain descriptor carrying its own options, runtime dependency,
 * and required secrets; hosted adapters take public credentials only and read
 * their admin keys from the environment.
 */
export type SearchProviderConfig = AnySearchAdapter | false;

/** The object form of `search`: the adapter plus adapter-independent settings. */
export interface SearchOptions {
  /** What search reports to the configured analytics providers. */
  analytics?: {
    /**
     * Send each query's text with the `search` and `search_select` events.
     * Defaults to `true`. `false` sends the query's length (`queryChars`)
     * instead, and the text rides only the `blume:track` DOM event, for a
     * site to forward on its own terms.
     */
    queries?: boolean;
  };
  /** Indexing behavior. */
  indexing?: {
    /**
     * Index fenced code (body and title) in the source-built search indexes —
     * the client index, hosted syncs, and the MCP `search_docs` index.
     * Defaults to `false`; Pagefind and Mixedbread index code regardless.
     */
    includeCodeBlocks?: boolean;
    /** Include pages marked `hidden` in the search index. Defaults to `false`. */
    includeHiddenPages?: boolean;
  };
  /**
   * Curated links for the Cmd+K empty state. When omitted or empty, the first
   * sidebar pages are shown instead.
   */
  popular?: SearchPopularLink[];
  /** Which adapter powers search. Defaults to `orama()`. */
  provider?: SearchProviderConfig;
}

/**
 * Search configuration. Pass an adapter directly (`search: algolia({…})`, or
 * `false`) as shorthand for the object form, which also carries `popular`
 * links and `indexing` and `analytics` settings.
 */
export type SearchConfig = SearchProviderConfig | SearchOptions;

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

/** An empty-state prompt shown before the first question to the assistant. */
export interface AssistantSuggestion {
  /** Lucide icon name shown beside the suggestion. */
  icon?: string;
  /** The clickable suggestion text. */
  label: string;
}

/** How much retrieved documentation each question to the assistant carries. */
export interface AssistantRetrievalConfig {
  /**
   * Total injected documentation characters, across all excerpts. Defaults to
   * `10000`. The single biggest lever on time-to-first-token — the model reads
   * every injected character before it emits a token.
   */
  contextBudget?: number;
  /**
   * Characters kept per excerpt. Defaults to `2000`. Raise it when one long
   * page holds the whole answer (a table the excerpt cuts in half); the
   * `contextBudget` still caps the total.
   */
  excerptChars?: number;
  /**
   * Documents retrieved per question. Defaults to `6`. The page the reader is
   * viewing is injected on top of the retrieved ones, so an answer can cite up
   * to one page more than this.
   */
  maxResults?: number;
}

/** A plain-text notice beside the assistant composer, with an optional policy link. */
export interface AssistantDisclosure {
  text: string;
  link?: { label: string; href: string };
}

/** The chat assistant. */
export interface AssistantConfig {
  /**
   * A bot check from `blume/captcha` — `turnstile({ siteKey })` or
   * `hcaptcha({ siteKey })`. The panel sends a token with each question and
   * the generated route verifies it (with `TURNSTILE_SECRET_KEY` or
   * `HCAPTCHA_SECRET_KEY`) before the model runs.
   */
  captcha?: CaptchaAdapter;
  /**
   * Origins allowed to call the generated endpoint from another site — a
   * marketing page that embeds an ask box, for example — or `"*"` to allow
   * every origin. The route answers preflight requests and names a listed
   * origin on every response, errors included; every other origin stays
   * subject to the browser's same-origin rule. Callers must send the body as
   * JSON with a `content-type: application/json` header, or Astro's cross-site
   * request check rejects the `POST` before the route runs. Only the generated
   * route reads this; an external `endpoint` handles its own CORS and can't be
   * combined with it.
   */
  cors?: string[];
  /** Shown above the input before and after asking. Localize with
   * `i18n.ui.<locale>.assistant.disclosureText` and `disclosureLinkLabel`. */
  disclosure?: AssistantDisclosure;
  /** Turn the assistant on. Defaults to `false`. */
  enabled?: boolean;
  /**
   * Existing assistant endpoint to call instead of generating one. This keeps a
   * Blume site static while an API backend owns retrieval, model access, rate
   * limiting, and streaming. Accepts an absolute URL or root-relative path.
   */
  endpoint?: string;
  /**
   * Extra system-prompt text appended to the built-in instructions — use it
   * for identity, language, or tone. The built-in grounding behavior (answer
   * from the retrieved excerpts, cite pages as Markdown links) is preserved.
   */
  instructions?: string;
  /**
   * Which backend answers: the descriptor an adapter factory returns —
   * `openai({ model, baseUrl })`, `anthropic({ model })`,
   * `gemini({ model })`, `grok({ model })`, `gateway({ model })`,
   * `openrouter({ model, reasoning })`, `llmgateway({ model })`, or
   * `inkeep({ model })`, all exported from `blume/ai`. Each adapter owns its model, key env var, reasoning
   * mapping, and `providerOptions` passthrough. Defaults to
   * `gateway({ model: "openai/gpt-5.5" })`.
   */
  provider?: AssistantAdapter;
  /**
   * How much documentation each question carries into the model's prompt.
   * Lower values cut time-to-first-token — which dominates on a self-hosted
   * backend — at the cost of recall. Defaults keep the built-in behavior.
   */
  retrieval?: AssistantRetrievalConfig;
  /**
   * A Contact support link in the panel once there's a conversation: a
   * `mailto:` address starts an email with the conversation as its body; a
   * URL or root-relative path gets the conversation's `thread` id, which the
   * assistant's analytics events carry too.
   */
  support?: string;
  /** Starter prompts shown before the first question. */
  suggestions?: AssistantSuggestion[];
  /**
   * Let the model search the docs and read whole pages itself, over several
   * steps, instead of answering only from the excerpts retrieved up front.
   * Defaults to `true`, except for `openai()` with a `baseUrl`, whose model
   * may not support tool calling. `inkeep()` does its own retrieval and
   * ignores it.
   */
  tools?: boolean;
}

/** What the AI Catalog (ARD) manifest carries. */
export interface AiCatalogConfig {
  /** Emit `/.well-known/ai-catalog.json` and `/.well-known/ard.json`. Defaults to `true`. */
  enabled?: boolean;
  /**
   * Representative queries per entry, keyed by the entry's `<namespace>:<name>`
   * — its identifier minus the `urn:air:<host>:` prefix (`mcp:docs`,
   * `skill:blume`, `api:docs`, `reference:<slug>`, `docs:llms-txt`). Each
   * list replaces the generated defaults for that entry: 2–5 short
   * natural-language questions the resource can answer, which agent
   * registries embed for semantic search.
   *
   * ```ts
   * agents: {
   *   catalog: {
   *     queries: {
   *       "mcp:acme": ["how do I install Acme", "search the Acme docs"],
   *     },
   *   },
   * }
   * ```
   */
  queries?: Record<string, string[]>;
}

/** What the `llms.txt`/`llms-full.txt` files include. */
export interface LlmsTxtConfig {
  /**
   * Markdown placed after the title and summary in `llms.txt`, before the
   * page sections — the llms.txt spec's "details" block. Use it to tell
   * agents when to reach for the product and how to call it (the install
   * command, the package name). The spec allows any Markdown there but
   * headings. Blank values are dropped.
   *
   * ```ts
   * agents: {
   *   llmsTxt: {
   *     details: "Use Acme when…",
   *   },
   * }
   * ```
   */
  details?: string;
  /** Emit `llms.txt` and `llms-full.txt`. Defaults to `true`. */
  enabled?: boolean;
  /**
   * Include the generated API reference pages (OpenAPI/AsyncAPI). Defaults to
   * `true`; set `false` to keep a placeholder or example spec's pages out of
   * the LLM-facing files.
   */
  openapi?: boolean;
}

/** Expose the docs as an MCP server for connecting agents. */
export interface McpConfig {
  /**
   * The clients the "Connect to MCP" page action installs the server into,
   * beside its "Copy server URL" row. Defaults to `true` (every built-in
   * client). Set `false` to list none, or list built-in keys and your own
   * clients, in order. A custom client's `command` is copied with `{name}`
   * (the server name as an id) and `{url}` (the server's URL) filled in; its
   * `label` localizes like a header link's, and `icon` defaults to `terminal`.
   *
   * ```ts
   * agents: {
   *   mcp: {
   *     enabled: true,
   *     clients: [
   *       "claude-code",
   *       {
   *         label: "Copy Copilot CLI command",
   *         command: "copilot mcp add --transport http {name} {url}",
   *         icon: "terminal",
   *       },
   *       "vscode",
   *     ],
   *   },
   * }
   * ```
   */
  clients?: boolean | (McpClient | McpCustomClient)[];
  /** Turn the MCP server on. Defaults to `false`. */
  enabled?: boolean;
  /** Optional system hint passed to connecting agents. */
  instructions?: string;
  /** Server name shown to clients; defaults to the site title. */
  name?: string;
  /** Route the server mounts at. Defaults to `/mcp`. */
  route?: string;
}

/** Model-facing features: the assistant and the "Open in chat" action. */
export interface AiConfig {
  /** The chat assistant. */
  assistant?: AssistantConfig;
  /**
   * The "Open in chat" page action, which opens the current page in an AI
   * assistant pre-filled with a prompt pointing at its raw Markdown.
   * Defaults to `true` (every provider). Set `false` to hide the action, or
   * list a subset of providers to show, in order.
   *
   * ```ts
   * ai: {
   *   openInChat: ["claude", "chatgpt", "cursor"],
   * }
   * ```
   */
  openInChat?: boolean | OpenInChatProvider[];
}

/** Web Bot Auth signature directory. Off until at least one key is listed. */
export interface WebBotAuthConfig {
  /** Public JWKs to publish (e.g. an Ed25519 key: `kty: "OKP"`, `crv: "Ed25519"`, `x: …`). */
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- mirrors the schema's `z.record(z.unknown())` (the drift guard requires it); JWK parameters are validated at parse time, not typed.
  keys?: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// i18n
// ---------------------------------------------------------------------------

/** A configured locale plus display metadata for the switcher. */
export interface LocaleConfigInput {
  /** Locale code, e.g. `en`, `fr`, `pt-BR`. */
  code: string;
  /** Text direction; drives `<html dir>`. Defaults to `ltr`. */
  dir?: "ltr" | "rtl";
  /** Human-readable name shown in the switcher. */
  label: string;
  /**
   * Freeform style guidance for `blume translate`, e.g. "Brazilian
   * Portuguese, informal você". Pins register and dialect from the first
   * translation and wins over an existing translation's style on reruns.
   */
  style?: string;
}

/**
 * Internationalization. Opt-in: when omitted, Blume is single-locale. The
 * default locale lives at the content root; other locales are top-level
 * directories named by `code` (the `dir` parser) or filename suffixes (`dot`).
 */
export interface I18nConfig {
  /** Locale rendered at the content root. Defaults to `en`. */
  defaultLocale?: string;
  /** Locale rendered for a missing translation; `null` disables fallback. */
  fallbackLocale?: string | null;
  /** Drop the URL prefix for the default locale (`/`, `/fr/…`). Defaults to `true`. */
  hideDefaultLocalePrefix?: boolean;
  /** Every locale the site ships (at least one). */
  locales: LocaleConfigInput[];
  /** `dir`: locale directories (`fr/page.mdx`). `dot`: filename suffix (`page.fr.mdx`). */
  parser?: "dir" | "dot";
  /**
   * Send a visitor who lands on the default language's home page to the home
   * page in their browser's preferred language, until they pick a language
   * with the switcher. Defaults to `false`.
   */
  routeByBrowserLanguage?: boolean;
  /**
   * Per-locale UI string overrides, e.g.
   * `{ fr: { search: { button: "Rechercher" } } }`.
   */
  ui?: Record<string, Record<string, Record<string, string>>>;
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

/** A frozen documentation snapshot: a directory under the content root. */
export interface ArchivedVersionInput {
  /**
   * The "you're viewing an old version" notice: `true` (default) for the
   * built-in message, a string for custom copy, `false` to hide it.
   */
  banner?: boolean | string;
  /**
   * Where this version's pages point their canonical URL. `latest` (default)
   * targets the same page in the current docs when it still exists (self
   * otherwise); `self` keeps every page authoritative.
   */
  canonical?: "latest" | "self";
  /**
   * Directory name under the content root, and the URL segment. Must start
   * with a letter (e.g. `v1.0`).
   */
  id: string;
  /** Switcher label; defaults to the id. */
  label?: string;
  /** Emit `noindex` on every page of this version. Defaults to `false`. */
  noindex?: boolean;
}

/**
 * Docs versioning. Opt-in: the latest docs live at the content root with
 * unprefixed URLs, and each archived version is a frozen snapshot directory
 * (`content/docs/<id>/`) cut with `blume version <id>`. Archived means frozen:
 * snapshots carry their own translations and are never retranslated.
 */
export interface VersionsConfig {
  /** Frozen snapshots, newest first — this order is the switcher order. */
  archived?: ArchivedVersionInput[];
  /** Labels the unprefixed tree (the latest docs) in the switcher. */
  current: {
    /** Small tag rendered next to the label (e.g. `Latest`). */
    badge?: string;
    label: string;
  };
  switcher?: {
    /**
     * Where switching lands when the page has no equivalent in the target
     * version: `same-page` (default) goes to the equivalent when it exists
     * (version root otherwise); `root` always goes to the version root.
     */
    redirect?: "same-page" | "root";
  };
}

// ---------------------------------------------------------------------------
// Deployment & redirects
// ---------------------------------------------------------------------------

/**
 * Where and how the site deploys: a host adapter from `blume/deploy` —
 * `vercel()`, `netlify()`, `cloudflare()`, `node()`, each taking `{ output,
 * site, base }` plus the underlying `@astrojs/*` adapter's own options — for
 * a server build on that host, or the plain `{ site, base }` form for a
 * static build anywhere. `site` is detected from the platform env on Vercel,
 * Netlify, and Cloudflare Pages when unset.
 */
export type DeploymentConfig = DeploymentInput;

/**
 * One authorized remote image source, passed through to Astro's
 * `image.remotePatterns`. Hostnames accept `*.` (one level) and `**.` (any
 * depth) wildcards; pathnames accept `/dir/*` and `/dir/**` the same way.
 */
export interface ImageRemotePattern {
  /** Hostname pattern, e.g. `"**.example.com"`. */
  hostname?: string;
  /** Pathname pattern, e.g. `"/images/**"`. */
  pathname?: string;
  /** Port, e.g. `"8080"`. */
  port?: string;
  /** URL scheme, e.g. `"https"`. */
  protocol?: string;
}

/**
 * Image optimization. Local images referenced by relative path are optimized
 * automatically; remote images are only optimized when their host is
 * authorized here. Both fields map directly onto Astro's `image` config.
 */
export interface ImageConfig {
  /** Hosts whose remote images may be optimized, e.g. `["cdn.example.com"]`. */
  domains?: string[];
  /** Pattern-based host authorization, for wildcards `domains` can't express. */
  remotePatterns?: ImageRemotePattern[];
}

/** HTTP redirect status codes: permanent (301/308) and temporary (302/307). */
type RedirectStatusPermanent = 301 | 308;

type RedirectStatusTemporary = 302 | 307;

type RedirectStatus = RedirectStatusPermanent | RedirectStatusTemporary;

/** A URL redirect rule. */
export interface RedirectConfig {
  /**
   * Path to redirect from: an exact path, or a pattern. `:name` matches one
   * segment, `:name*` as the last segment the rest of the path
   * (`/beta/:slug*`), and `*` ending a segment the rest from there
   * (`/old/article-*`).
   */
  from: string;
  /** HTTP status. Defaults to `301`. */
  status?: RedirectStatus;
  /**
   * Path or URL to redirect to. Reads `from`'s captures as `/:name` (or `*`
   * for what `*` matched): `/v2/:slug*`.
   */
  to: string;
}

// ---------------------------------------------------------------------------
// SEO
// ---------------------------------------------------------------------------

/**
 * robots.txt `Content-Signal` preferences. `true` (default) declares the docs
 * open to search and agents; `false` opts out entirely; an object restricts
 * individual signals (unset signals stay allowed).
 */
export type ContentSignalsConfig =
  | boolean
  | {
      /** Allow grounding / RAG use at answer time (`ai-input`). Defaults to `true`. */
      aiInput?: boolean;
      /** Allow model training (`ai-train`). Defaults to `true`. */
      aiTrain?: boolean;
      /** Allow traditional and AI search indexing (`search`). Defaults to `true`. */
      search?: boolean;
    };

/** `agents.uiSdk`: the agent bridge for UI SDK components. */
export interface UiSdkAgentConfig {
  /**
   * What happens to a step on a control marked `data-agent-confirm`:
   * `"dialog"` (default) asks the reader in a Blume dialog, and the step
   * runs only when they choose Allow; `"deny"` refuses every such step, for a
   * site that wants agents to make no marked change. A step on an unmarked
   * control runs either way.
   */
  confirm?: "deny" | "dialog";
  /**
   * Register UI SDK's `snapshot`, `act` and `query` next to Blume's WebMCP
   * tools on pages that use a UI SDK tag. Needs UI SDK and `agents.webmcp`.
   * Defaults to `true`.
   */
  tools?: boolean;
}

/**
 * The machine-readable surface agents consume: the JSON API, `llms.txt`, the
 * MCP server, published skills, discovery manifests, and the robots.txt usage
 * policy. The reader-facing model features (the assistant, Open in chat) live under
 * `ai`.
 */
export interface AgentsConfig {
  /**
   * Emit `agent-readability.json`: a manifest indexing the agent-facing surface
   * (llms.txt, Markdown mirrors, MCP, feeds). Defaults to `true`.
   */
  agentReadability?: boolean;
  /**
   * The JSON docs API — the REST twin of the MCP tools. Serves the page index
   * (`/api/docs/pages.json`), each page as JSON (`/api/docs/pages/{route}.json`),
   * and the navigation tree (`/api/docs/navigation.json`) as prerendered
   * files, plus full-text search (`/api/docs/search?q=`) on server output,
   * all described by an OpenAPI document at `/openapi.json`. Errors are RFC
   * 9457 problem details. Defaults to `true`; set `false` to publish none of it.
   */
  api?: boolean;
  /**
   * The AI Catalog / ARD manifest (`/.well-known/ai-catalog.json`, mirrored
   * at `/.well-known/ard.json`): a domain-level index of the agent-facing
   * resources the site publishes — MCP server, agent skills, the JSON docs
   * API, API references, llms.txt — for agent registries. Needs a
   * `deployment.site`. Defaults to `true`; the object form overrides the
   * generated representative queries per entry.
   */
  catalog?: boolean | AiCatalogConfig;
  /** robots.txt `Content-Signal` usage declaration. Defaults to `true`. */
  contentSignals?: ContentSignalsConfig;
  /**
   * Emit `llms.txt` (an index of the docs for LLMs). Defaults to `true`.
   * The object form adds knobs for what the files include.
   */
  llmsTxt?: boolean | LlmsTxtConfig;
  /**
   * Markdown serializers for custom components in agent-facing output (the
   * `.md` mirror, `llms-full.txt`, MCP `get_page`), keyed by JSX name. Each
   * receives the component's statically-evaluated `props` (with the page's
   * `frontmatter` in scope, so `prop={frontmatter.status}` resolves), its
   * downleveled `children`, and the page's `frontmatter` data, and returns
   * replacement Markdown — or `null` to leave the JSX verbatim. A same-name
   * entry replaces a built-in serializer.
   *
   * These live in `blume.config.ts` (which is executed at build time), not in
   * `components.tsx` (which is only statically analyzed, never run).
   *
   * ```ts
   * agents: {
   *   markdownComponents: {
   *     Chart: ({ props }) => `![${props.title}](/charts/${props.slug}.png)`,
   *   },
   * }
   * ```
   */
  markdownComponents?: Record<string, ComponentMarkdown>;
  /** Expose the docs as an MCP server for agents. */
  mcp?: McpConfig;
  /**
   * Generate the site's own agent skill: a `SKILL.md` named after the site,
   * built from its navigation and page descriptions, served at `/skill.md`
   * and in the skills discovery index. Needs `deployment.site`. A skill in
   * `agents.skills` with the same name replaces it. Defaults to `true`.
   */
  skillMd?: boolean;
  /**
   * Publish Agent Skills for discovery: a directory (resolved against the
   * project root) whose subdirectories each hold a `SKILL.md`. Skills are
   * copied under `/.well-known/agent-skills/` — single-file skills verbatim,
   * skills with supporting resources as `.tar.gz` archives — and enumerated
   * in a discovery index with SHA-256 digests (Agent Skills Discovery RFC).
   *
   * ```ts
   * agents: {
   *   skills: "./skills",
   * }
   * ```
   */
  skills?: string;
  /**
   * Web Bot Auth: publish the org's HTTP Message Signature public keys at
   * `/.well-known/http-message-signatures-directory`, so sites receiving
   * requests from your agents can verify them. Public keys only — a key
   * containing private material (`d`, `p`, `q`, …) is rejected.
   */
  webBotAuth?: WebBotAuthConfig;
  /**
   * The agent bridge for UI SDK components: on a page that uses a UI SDK
   * tag, UI SDK's `snapshot`, `act` and `query` join Blume's WebMCP tools,
   * so an agentic browser can read and drive them. A step on a control
   * marked `data-agent-confirm` waits for the reader to allow it.
   *
   * ```ts
   * agents: {
   *   uiSdk: { confirm: "deny" },
   * }
   * ```
   */
  uiSdk?: UiSdkAgentConfig;
  /**
   * WebMCP: register in-page tools (search, page Markdown, the docs index,
   * agent skills, navigation) on the browser's model context, so agentic
   * browsers can drive the docs without a separate MCP connection. The
   * script is tiny and no-ops in browsers without the API. Defaults to
   * `true`; set `false` to opt out.
   */
  webmcp?: boolean;
}

/** RSS/Atom feed generation. */
export interface RssConfig {
  /** Generate feeds. Defaults to `true`. */
  enabled?: boolean;
  /** Max items per feed, newest first. Defaults to `50`. */
  limit?: number;
  /** Content types that each get a feed at `/<type>/rss.xml`. Defaults to blog + changelog. */
  types?: string[];
}

/** Colors used by generated Open Graph cards. Any CSS color — hex, `oklch(…)`, `rgb(…)`, named. */
export interface OgPaletteConfig {
  /** Fallback mark color. Defaults to the light theme accent. */
  accent?: string;
  /** Card background. */
  background?: string;
  /** Footer divider. */
  border?: string;
  /** Headline and `currentColor` logo color. */
  foreground?: string;
  /** Description and footer text. */
  muted?: string;
}

/** Per-page Open Graph image generation. */
export interface OgConfig {
  /**
   * Default social image for pages without their own `seo.image`, in place of
   * the generated card (which then defaults off): one path or URL, or one per
   * locale, like any localizable label.
   */
  image?: string | Record<string, string>;
  /**
   * Card subtitle. Defaults to the site description; a string overrides it,
   * `false` renders the card without one.
   */
  description?: string | false;
  /**
   * Generate an OG image per page. Defaults to on once a deployment `site`
   * URL is known and off otherwise (`og:image` must be absolute). An explicit
   * value always wins.
   */
  enabled?: boolean;
  /**
   * Fonts for the generated card, replacing the default stack: Takumi's
   * Latin-only built-in font plus a Noto fallback per script, which a card
   * fetches only when its text needs one. A bare string is a Google Fonts
   * family fetched at build; the name-only object form pins weights (`700`,
   * `[400, 700]`, or a `"100..900"` variable range) and styles; the `src`
   * form reads a local font file from the project instead. When omitted and
   * `theme.fonts` is explicitly configured, the theme's display and body
   * fonts are used automatically, ahead of the fallbacks — pass `[]` to opt
   * out of both.
   */
  fonts?: (
    | string
    | {
        name: string;
        style?: "normal" | "italic" | ("normal" | "italic")[];
        weight?: number | number[] | string;
      }
    | {
        /** Family name registered for the file's faces. */
        name: string;
        /** Font file path, relative to the project root. */
        src: string;
        style?: "normal" | "italic";
        weight?: number;
      }
  )[];
  /**
   * Local SVG used in the generated card instead of the site logo; `false`
   * renders the card without any brand mark.
   */
  logo?: string | false;
  /** Optional generated-card colors. */
  palette?: OgPaletteConfig;
  /**
   * Footer site text. Defaults to the deployment site's host plus
   * `deployment.base` (`docs.acme.com`, `user.github.io/repo`); a string
   * overrides it, `false` hides it.
   */
  site?: string | false;
  /**
   * Card headlines for custom `.astro` pages, keyed by route (`"/"`, `"/cli"`).
   * A custom page has no frontmatter to read, so its card is otherwise titled
   * by humanizing its last URL segment (`/cli` → "Cli"); an entry here wins.
   * Content pages always take their card headline from the page title.
   */
  titles?: Record<string, string>;
}

/** A schema.org `PostalAddress`; give whichever parts apply. */
export interface PostalAddressConfig {
  /** Country name or ISO 3166-1 alpha-2 code (`"US"`). */
  addressCountry?: string;
  /** City or locality. */
  addressLocality?: string;
  /** State, province, or region. */
  addressRegion?: string;
  postalCode?: string;
  streetAddress?: string;
}

/**
 * The organization behind the site, emitted in every page's JSON-LD as an
 * `Organization` node that the WebSite and article nodes cite as publisher.
 * Contact details become a `ContactPoint` and the address a `PostalAddress` —
 * the fields AI agents check to verify a business before recommending it.
 * Requires `deployment.site` (the node needs an absolute identifier).
 */
export interface OrganizationConfig {
  /** Postal address, emitted as a `PostalAddress` when any part is given. */
  address?: PostalAddressConfig;
  /** `ContactPoint.contactType` for the email/telephone. Defaults to `"customer support"`. */
  contactType?: string;
  /** Public contact email. */
  email?: string;
  /** Logo: an absolute URL or a root-relative path (`"/logo.svg"`). */
  logo?: string;
  /** Organization name. Defaults to the site title. */
  name?: string;
  /** Profile URLs that identify the organization (GitHub, X, LinkedIn, …). */
  sameAs?: string[];
  /** Public contact telephone number. */
  telephone?: string;
  /** Organization website. Defaults to the site origin. */
  url?: string;
}

/**
 * The product the site documents, emitted on the homepage as a
 * `SoftwareApplication` JSON-LD node — the identity type that tells agents
 * what the site is about. Requires `deployment.site`.
 */
export interface SoftwareConfig {
  /** schema.org application category. Defaults to `"DeveloperApplication"`. */
  applicationCategory?: string;
  /** Product description. Defaults to the site description. */
  description?: string;
  /** Where to download the product, e.g. its package registry page. */
  downloadUrl?: string;
  /** Where to install it from, e.g. its setup guide. */
  installUrl?: string;
  /** License URL or SPDX identifier (`"MIT"`). */
  license?: string;
  /** Product name. Defaults to the site title. */
  name?: string;
  /** Supported operating system(s), e.g. `"macOS, Linux, Windows"`. */
  operatingSystem?: string;
  /** Price, emitted as an `Offer`; `0` marks the software free. */
  price?: number | string;
  /** Currency of `price` (ISO 4217). Defaults to `"USD"`. */
  priceCurrency?: string;
  /** Package registry, repository, and profile URLs for the product. */
  sameAs?: string[];
  /** What it needs to run, e.g. `"Node.js 22+"`. */
  softwareRequirements?: string;
  /** The current release, e.g. `"8.3.0"`. */
  softwareVersion?: string;
}

/** Discoverability: OG images, feeds, sitemap, robots, and structured data. */
export interface SeoConfig {
  /**
   * Structured-data entities shared with a parent site (`example.com/docs`),
   * referenced by absolute `@id` instead of defined again.
   */
  jsonLd?: {
    /** The WebSite's `@id`, which every page names as `isPartOf`. */
    websiteId?: string;
    /** The Organization's `@id`; `organization` still adds its details. */
    organizationId?: string;
    /** Credited on pages without their own `authors`. */
    author?: { "@id": string };
    /** Every page's publisher, over the Organization. */
    publisher?: { "@id": string };
    /** Emit the WebSite node. Defaults to true unless `websiteId` is set. */
    website?: boolean;
  };
  /**
   * Date pages without a front matter `date` by the git commit that added
   * their source file, following exact renames. Defaults to `false`.
   */
  datePublished?: false | "git";

  /**
   * Meta tags written into every page's head, name to content: site
   * verification tokens, `theme-color`, an app banner, and anything else
   * Blume has no setting for. `og:*`, `fb:*`, and `article:*` tags render
   * with `property`, the rest with `name`. A tag Blume writes itself
   * (`description`, `robots`, `og:image`, `twitter:card`, …) is refused.
   *
   * ```ts
   * seo: {
   *   metatags: {
   *     "google-site-verification": "abc123",
   *     "theme-color": "#0b5fff",
   *   },
   * }
   * ```
   */
  metatags?: Record<string, string>;
  /** Per-page Open Graph image generation. */
  og?: OgConfig;
  /**
   * The organization behind the site, added to every page's JSON-LD as an
   * `Organization` node with contact point and address.
   *
   * ```ts
   * seo: {
   *   organization: {
   *     email: "hello@acme.com",
   *     logo: "/logo.svg",
   *     sameAs: ["https://github.com/acme", "https://x.com/acme"],
   *   },
   * }
   * ```
   */
  organization?: OrganizationConfig;
  /** Generate robots.txt (with a Sitemap reference when available). Defaults to `true`. */
  robots?: boolean;
  /** RSS/Atom feeds. */
  rss?: RssConfig;
  /** Generate sitemap.xml (requires `deployment.site`). Defaults to `true`. */
  sitemap?:
    | boolean
    | {
        /** List each page's translations as hreflang links. Defaults to `false`. */
        alternates?: boolean;
      };
  /**
   * The documented product, added to the homepage's JSON-LD as a
   * `SoftwareApplication` node. `true` takes every default (name and
   * description from the site); the object form fills in the rest.
   *
   * ```ts
   * seo: {
   *   software: { license: "MIT", operatingSystem: "Node.js 22+", price: 0 },
   * }
   * ```
   */
  software?: boolean | SoftwareConfig;
  /** Emit schema.org JSON-LD in each page's `<head>`. Defaults to `true`. */
  structuredData?: boolean;
  /**
   * X (Twitter) attribution for share cards. Handles may omit the `@`. The rest
   * of the X card is read from the `og:*` tags, so these accounts are the only
   * values X cannot infer.
   */
  x?: {
    /** Author account (`twitter:creator`); a page can override it via `seo.x.creator` frontmatter. */
    creator?: string;
    /** The site's own account (`twitter:site`), e.g. `@blume`. */
    handle?: string;
  };
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/** Source repository, powering "Edit this page" links and the header repo link. */
export interface GithubConfig {
  /**
   * REST API base, for a `<GithubInfo>` card against an Enterprise instance.
   * Derived from `host` when unset: `api.github.com` for github.com, an `api.`
   * subdomain for an Enterprise Cloud data-residency tenant, and `/api/v3` for
   * Enterprise Server. Must be an HTTP(S) URL, and is reduced to an origin plus
   * its path — the repository route is appended to it.
   */
  api?: string;
  /** Default branch. Defaults to `main`. */
  branch?: string;
  /** Path from the repo root to the project root (for monorepos). */
  dir?: string;
  /**
   * Origin of the GitHub instance the repo lives on. Defaults to
   * `https://github.com`; set it to an Enterprise host (for example
   * `https://github.acme.com` or `https://acme.ghe.com`) so the header link,
   * edit links, and the agent manifest point at that instance. Must be an
   * HTTP(S) URL, and is reduced to its origin — every repo URL is built by
   * appending to it.
   */
  host?: string;
  /** Repository owner (user or org). */
  owner: string;
  /** Repository name. */
  repo: string;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Code rendering options. */
export interface CodeConfig {
  /** Show a brand language icon in the code-block header. Defaults to `true`. */
  icons?: boolean;
  /**
   * Syntax-highlighting themes for every code surface — fenced blocks, inline
   * `` `code`{:lang} ``, `<CodeBlock>`, and `<Diff>` — as bundled Shiki theme
   * names or inline custom Shiki themes per color mode.
   */
  theme?: {
    /** Dark-mode theme name or custom theme. Defaults to `github-dark`. */
    dark?: CodeTheme;
    /** Light-mode theme name or custom theme. Defaults to `github-light`. */
    light?: CodeTheme;
  };
  /** Wrap long lines instead of scrolling horizontally. Defaults to `false`. */
  wrap?: boolean;
}

/** Markdown / MDX rendering behavior. */
export interface MarkdownConfig {
  /** Code rendering: language icons, syntax themes, line wrap. */
  code?: CodeConfig;
  /**
   * Open external links (`https://…`, `//host/…`) in a new tab, with an arrow
   * icon and a screen-reader hint, like Blume's header and sidebar links.
   * Defaults to `false`.
   */
  externalLinks?: boolean;
  /**
   * Wrap each `##`–`######` heading in a self-anchor link so readers can copy,
   * bookmark, or share a section permalink. Defaults to `true`.
   */
  headingAnchors?: boolean;
  /** Make content images click-to-zoom (lightbox). Defaults to `true`. */
  imageZoom?: boolean;
}

/**
 * UI SDK web components. UI SDK turns on by itself when the project installs
 * `@ui-sdk/web` or `@ui-sdk/react`, and each page loads only the entries for
 * the `ui-*` tags it uses; these fields are overrides.
 */
export interface UiSdkConfig {
  /**
   * `"auto"` (default) turns UI SDK on when `@ui-sdk/web` or `@ui-sdk/react`
   * is installed. `true` requires one of them (the build fails without
   * either); `false` turns it off even when installed.
   */
  enabled?: "auto" | boolean;
  /**
   * UI SDK's CSS on pages that use a tag: `"web"` (default) is its default
   * look, `"layer"` only declares its layer and the rules server-rendered
   * markup needs, for a site that styles the components itself, and `false`
   * loads none. Either way the layer sits below Tailwind and Blume's styles.
   */
  styles?: "layer" | "web" | false;
  /**
   * Map UI SDK's `--ui-*` tokens (background, foreground, muted, border,
   * ring, primary, radius, mono font) onto Blume's theme, so the components
   * follow the site's colors and dark mode. Defaults to `true`.
   */
  theme?: boolean;
}

/** React island behavior. */
export interface ReactConfig {
  /**
   * Auto-memoize React components/hooks with the React Compiler
   * (`oxc-transform-react`). On by default whenever React is enabled;
   * set to `false` to skip the compiler pass. Defaults to `true`.
   */
  compiler?: boolean;
}

// ---------------------------------------------------------------------------
// Misc top-level unions
// ---------------------------------------------------------------------------

/** `<Component />` example previews (the object form of `examples`). */
export interface ExamplesConfig {
  /**
   * A stylesheet, relative to the project root, injected into every preview
   * frame after Blume's default tokens. Previews render inside an isolated
   * iframe the docs styles never reach, so design tokens for the previewed
   * components — shadcn variables, `@theme` mappings, custom fonts — live
   * here. Tailwind is already provided in the frame; the file should hold
   * tokens and styles, not another `@import "tailwindcss"`.
   */
  css?: string;
  /**
   * Where example files live, relative to the project root. Defaults to
   * `examples`; may be a glob to target a registry that colocates component
   * sources with their examples (e.g. `registry/<pkg>/**\/examples/*`).
   */
  source?: string;
}

/**
 * Reader-facing "Export" page actions. A boolean toggles both formats; the
 * object form enables each individually. Defaults to `false`.
 */
export type ExportConfig =
  | boolean
  | {
      /** Offer EPUB export (client-side). Defaults to `false`. */
      epub?: boolean;
      /** Offer PDF export (via print). Defaults to `false`. */
      pdf?: boolean;
    };

/** Page feedback: the rating, and an optional written comment after it. */
export interface FeedbackConfig {
  /**
   * After the rating, offer a box to say more. The comment is sent as a
   * `feedback_comment` event through every analytics adapter with an event
   * API. Defaults to `false`.
   */
  comments?: boolean;
  /** Show the rating. Defaults to `true`. */
  enabled?: boolean;
}

/**
 * "Listen to this page". `true` reads pages aloud with the reader's browser
 * voices (no key, any host). The object form's `provider` generates neural
 * audio at build instead, one cached clip per sentence, and falls back to
 * browser voices where no clips exist. Defaults to `false`.
 */
export type NarrationConfig =
  | boolean
  | {
      /** Show the player. Defaults to `true` in the object form. */
      enabled?: boolean;
      /**
       * Generate audio at build with a speech model:
       * `gateway({ model: "openai/tts-1-hd", voice: "alloy" })` from
       * `blume/ai`, or `openai({ model, voice })` for OpenAI or, with a
       * `baseUrl`, any OpenAI-compatible speech endpoint. Without it, pages
       * are read with browser voices.
       */
      provider?: AssistantGatewayAdapter | AssistantOpenAIAdapter;
    };

/**
 * Opt-in custom frontmatter keys. Page frontmatter is strictly validated —
 * an unknown key fails the build so typos are caught — and `extend` carves
 * out project-specific keys from that rule, each validated by a schema you
 * supply.
 */
export interface FrontmatterConfig {
  /**
   * Extra frontmatter keys pages may carry, mapped to their validation
   * schemas — any library implementing Standard Schema works (Zod — the
   * version your project installs, 3.24+ or 4 — Valibot, ArkType):
   *
   * ```ts
   * import { z } from "zod";
   *
   * frontmatter: {
   *   extend: {
   *     owner: z.string(),
   *     reviewedAt: z.coerce.date().optional(),
   *   },
   * },
   * ```
   *
   * Every declared key is validated on every page — absent ones included —
   * so a required schema enforces the key site-wide; mark it `.optional()`
   * to validate only when present. Validated values are preserved on each
   * page record's `custom` field. Built-in frontmatter fields cannot be
   * redeclared. To scope a key to one content type instead, declare it under
   * `content.types.<type>.frontmatter`.
   */
  extend?: Record<string, StandardSchema>;
}

/**
 * "Last updated" timestamps. `false` (default) disables them; `"git"` derives
 * each date from the repository history; `"frontmatter"` reads only the page's
 * own field. A page's `lastModified` frontmatter always wins.
 */
export type LastModifiedConfig = false | "git" | "frontmatter";

/**
 * Date presentation for the "last updated" stamp and the changelog timeline —
 * a curated pass-through to `Intl.DateTimeFormat`, shared by both surfaces.
 * Defaults to `{ dateStyle: "long" }`. Dates render in UTC unless `timeZone` is
 * set. `dateStyle` is a preset and can't be combined with the component fields.
 */
export interface DateFormatConfig {
  /** Preset date length; mutually exclusive with the component fields below. */
  dateStyle?: "full" | "long" | "medium" | "short";
  /** Weekday representation. */
  weekday?: "long" | "short" | "narrow";
  /** Era representation (e.g. the Japanese imperial era). */
  era?: "long" | "short" | "narrow";
  /** Year representation. */
  year?: "numeric" | "2-digit";
  /** Month representation. */
  month?: "numeric" | "2-digit" | "long" | "short" | "narrow";
  /** Day representation. */
  day?: "numeric" | "2-digit";
  /** IANA time zone (e.g. `Asia/Tokyo`). Defaults to `UTC`. */
  timeZone?: string;
  /** Calendar system (e.g. `japanese`, `buddhist`). */
  calendar?: string;
  /** Numbering system (e.g. `latn`, `arab`). */
  numberingSystem?: string;
}

/**
 * On-page table of contents. `true`/`false` toggles it; the object form narrows
 * the heading range. Defaults to on, H2–H3.
 */
export type TocConfig =
  | boolean
  | {
      /** Deepest heading level to include (1–6). Defaults to `3`. */
      maxHeadingLevel?: number;
      /** Shallowest heading level to include (1–6). Defaults to `2`. */
      minHeadingLevel?: number;
    };

// ---------------------------------------------------------------------------
// The top-level config
// ---------------------------------------------------------------------------

/**
 * A Blume site's configuration — the object passed to {@link defineConfig} in
 * `blume.config.ts`. Every field is optional; an empty config renders the
 * Markdown/MDX under `docs/` with sensible defaults.
 */
export interface BlumeConfig {
  /** The machine-readable surface for agents: JSON API, `llms.txt`, MCP, skills, discovery. */
  agents?: AgentsConfig;
  /** Model-facing features: the assistant and the "Open in chat" action. */
  ai?: AiConfig;
  /** Defaults for hand-written endpoint pages (`api` frontmatter). */
  api?: ApiConfig;
  /**
   * Analytics adapters from `blume/analytics`, emitted into `<head>` of every
   * production page in this order: `[posthog({ key }), vercel(),
   * cloudflare({ token }), script({ src })]`. Unset or empty injects nothing.
   */
  analytics?: AnalyticsAdapter[];
  /** Site-wide announcement banner shown above the header. */
  banner?: BannerConfig;
  /**
   * Site-wide mount point prepended to every generated route (e.g. `/docs`) —
   * pages, links, redirects, sitemap, OG images, `llms.txt`, and the search
   * index — while staying invisible to the sidebar/nav tree (no wrapper group).
   * Distinct from a per-source `prefix` (which namespaces one source *and*
   * creates a group) and from `deployment.base` (Astro's host-subdirectory
   * base, for serving the whole site — root included — from a subpath). The two
   * compose: with both set, a page lands at `{deployment.base}/{basePath}/page`.
   */
  basePath?: string;
  /**
   * The generated `/changelog` index's title and description, each a string
   * or a per-locale map. Unset, they're the `changelog` UI strings.
   */
  changelog?: ChangelogConfig;
  /**
   * Ask readers before analytics runs, with an adapter from `blume/consent`:
   * `native()` for Blume's own banner, or a hosted consent manager
   * (`osano({ customerId, configId })`, `ethyca({ privacyCenter })`). Every
   * `analytics` adapter waits until the reader allows analytics. Unset runs
   * analytics as it loads.
   */
  consent?: ConsentAdapter;
  /** Where content lives and how it's discovered. */
  content?: ContentConfig;
  /**
   * Date presentation for the "last updated" stamp and the changelog timeline.
   * Pass-through `Intl.DateTimeFormat` options; defaults to `{ dateStyle: "long" }`.
   */
  dateFormat?: DateFormatConfig;
  /** Where and how the site deploys (site URL, adapter, output mode). */
  deployment?: DeploymentConfig;
  /** Default meta description, used where a page sets none. */
  description?: string;
  /**
   * `<Component path>` example previews. A string is shorthand for
   * `{ source }`: where examples live, relative to the project root (defaults
   * to `examples`; may be a glob to target a registry that colocates
   * component sources with their examples). The object form adds `css` — a
   * stylesheet injected into every preview frame (previews render in an
   * iframe the docs theme never reaches), for the previewed components'
   * design tokens, e.g. shadcn variables.
   */
  examples?: string | ExamplesConfig;
  /** Reader-facing PDF/EPUB export actions. Defaults to `false`. */
  export?: ExportConfig;
  /**
   * The "Was this page helpful?" rating at the foot of each page. On by
   * default; `false` hides it. `{ comments: true }` also asks for a written
   * comment after the rating, sent through your analytics adapters.
   */
  feedback?: boolean | FeedbackConfig;
  /**
   * The site footer: a copyright line, a row of links, and social profile
   * icons. Unset, the site has no footer.
   */
  footer?: FooterConfig;
  /** Opt-in custom frontmatter keys, validated by schemas you supply. */
  frontmatter?: FrontmatterConfig;
  /** Source repository (Edit-this-page links and the header repo link). */
  github?: GithubConfig;
  /** Internationalization (opt-in multi-locale). */
  i18n?: I18nConfig;
  /** Image optimization: remote-host authorization for the image service. */
  image?: ImageConfig;
  /** Astro integrations appended after Blume's built-ins, in declaration order. */
  integrations?: AstroIntegration[];
  /** "Last updated" timestamps: `"git"`, `"frontmatter"`, or `false` (default). */
  lastModified?: LastModifiedConfig;
  /** Publish Vite's raw browser dependency inventory as `third-party-licenses.json`. */
  licenseInventory?: boolean;
  /** Site logo / brand mark. */
  logo?: LogoConfig;
  /** Markdown / MDX rendering behavior. */
  markdown?: MarkdownConfig;
  /** "Listen to this page" narration. Defaults to `false`. */
  narration?: NarrationConfig;
  /** Header, sidebar, tabs, and switchers. */
  navigation?: NavigationConfig;
  /** Send `X-Powered-By: Blume` with responses. Defaults to `true`. */
  poweredBy?: boolean;
  /**
   * Limit how often one reader (by IP address) can call the server routes —
   * the assistant, hosted MCP, the API playground proxy, server-side search — with an
   * adapter from `blume/ratelimit`: `memory()` (the default, 30 requests per
   * 10 minutes), `upstash()`, `cloudflare()`, or `unkey()`. `false` turns it off.
   */
  rateLimit?: false | RateLimitAdapter;
  /** React island behavior (compiler auto-memoization). */
  react?: ReactConfig;
  /** URL redirect rules. */
  redirects?: RedirectConfig[];
  /**
   * API references: adapters from `blume/reference`, each rendering one or
   * more specs — `[openapi({ spec }), asyncapi({ spec }), graphql({ spec,
   * endpoint })]`. Unset or empty renders none.
   */
  reference?: ReferenceAdapter[];
  /** Search backend and credentials. */
  search?: SearchConfig;
  /** Discoverability: OG images, feeds, sitemap, robots, structured data. */
  seo?: SeoConfig;
  /** Colors, fonts, radius, and color-mode behavior. */
  theme?: ThemeConfig;
  /** Site title, shown in the header, `<title>`, and OG images. Defaults to `Documentation`. */
  title?: string;
  /** On-page table of contents. Defaults to on (H2–H3). */
  toc?: TocConfig;
  /** UI SDK web components: detected from the install; these are overrides. */
  uiSdk?: UiSdkConfig;
  /**
   * Content variables: `{{name}}` in a page reads the value, in prose, code,
   * and links alike. Names take letters, digits, `_`, and `-`; an undefined
   * name in prose fails the build. Defaults to none.
   */
  variables?: Record<string, string>;
  /** Docs versioning (opt-in frozen snapshots with a version switcher). */
  versions?: VersionsConfig;
}

// ---------------------------------------------------------------------------
// Drift guard
// ---------------------------------------------------------------------------

/**
 * Compile-time check that {@link BlumeConfig} stays structurally in sync with
 * the input side of {@link blumeConfigSchema}. If a schema field is added,
 * removed, renamed, retyped, or has its optionality changed, one of these
 * assertions stops compiling and this documented interface must be updated to
 * match. (Newly-added *nested optional* fields aren't caught by assignability
 * alone — the top-level key check below covers the common case; keep an eye on
 * nested additions.)
 */
type SchemaInput = z.input<typeof blumeConfigSchema>;

type AssertExtends<A extends B, B> = A;

// Every value accepted by `defineConfig` is a valid schema input.
type _ConfigIsValidInput = AssertExtends<BlumeConfig, SchemaInput>;

// Every value the schema accepts is expressible via the documented interface.
type _InputMatchesConfig = AssertExtends<SchemaInput, BlumeConfig>;

// Top-level key sets are identical (catches added/removed keys, even optional).
type _NoExtraOrMissingKeys = AssertExtends<
  | Exclude<keyof BlumeConfig, keyof SchemaInput>
  | Exclude<keyof SchemaInput, keyof BlumeConfig>,
  never
>;

// The retrieval shape lives in three places: this documented config interface,
// the schema, and the runtime `AskRetrievalOptions` that `createAskContext`
// reads (all-optional, so plain assignability is a weak-type check that a
// renamed field slips through — the value would be baked into the generated
// endpoint and silently ignored at request time). `Required` makes a rename in
// either copy a missing property, which stops compiling.
type _AskRetrievalMatchesRuntime = AssertExtends<
  Required<AssistantRetrievalConfig>,
  Required<AskRetrievalOptions>
>;

type _AskRuntimeMatchesRetrieval = AssertExtends<
  Required<AskRetrievalOptions>,
  Required<AssistantRetrievalConfig>
>;
