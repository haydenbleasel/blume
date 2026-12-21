import { unescape } from "html-escaper";

import type { SearchFn } from "../layout/search/types.ts";
import {
  isRootRelative,
  joinBase,
  mountBase,
  prefixBase,
} from "./base-path.ts";

/**
 * WebMCP (W3C Web Machine Learning CG): in-page tools an agentic browser can
 * call, registered on the page's model context. Blume exposes the same
 * read-only surface its hosted MCP server has — search, page Markdown, the
 * docs index — plus the site's agent skills and same-origin navigation, so
 * an agent driving the browser needs no separate connection.
 * The module is inert everywhere else: registration is attempted only when
 * the page exposes a model context.
 */

/** MCP-style tool result: text content, with `isError` on failures. */
export interface WebMcpResult {
  content: { text: string; type: "text" }[];
  isError?: boolean;
}

/** A JSON value as a WebMCP agent may supply it in a tool call. */
export type WebMcpJsonValue =
  | boolean
  | number
  | string
  | null
  | WebMcpJsonValue[]
  | { [key: string]: WebMcpJsonValue };

/**
 * Tool arguments exactly as the calling agent supplied them. WebMCP doesn't
 * guarantee schema validation, so each tool checks its own fields at runtime.
 */
export interface WebMcpToolArgs {
  name?: WebMcpJsonValue;
  query?: WebMcpJsonValue;
  route?: WebMcpJsonValue;
}

/** The JSON Schema subset these string-argument tools declare. */
export interface WebMcpInputSchema {
  properties: Record<string, { description: string; type: "string" }>;
  required?: string[];
  type: "object";
}

export interface WebMcpTool {
  annotations: { openWorldHint: boolean; readOnlyHint: boolean };
  description: string;
  execute: (input: WebMcpToolArgs) => Promise<WebMcpResult>;
  inputSchema: WebMcpInputSchema;
  name: string;
}

/**
 * Any tool a page puts on its model context: Blume's own (a
 * {@link WebMcpTool}), or one that joins them, like UI SDK's `snapshot`,
 * `act` and `query`, whose input schemas take more than strings. The
 * browser may pass a signal that aborts when the agent stops the call.
 */
export interface ModelContextTool {
  annotations: Readonly<Record<string, boolean>>;
  description: string;
  execute: (
    input: Record<string, WebMcpJsonValue>,
    options?: { signal?: AbortSignal }
  ) => Promise<WebMcpResult>;
  inputSchema: object;
  name: string;
}

/** What the editor's draft takes with a tool: a signal whose abort removes it. */
export interface RegisterToolOptions {
  signal: AbortSignal;
}

/**
 * The registration surface, in either of the shapes the moving spec has
 * shipped: Chrome's early preview exposes `navigator.modelContext` with
 * `provideContext({ tools })`, while the editor's draft registers tools
 * individually via `registerTool`, and removes one when the signal it was
 * given aborts. Some builds remove one by name, with `unregisterTool`.
 */
export interface ModelContext {
  provideContext?: (context: { tools: readonly ModelContextTool[] }) => void;
  // A build may answer either with a promise, which can reject; `void` lets
  // the callers settle whatever comes back.
  registerTool?: (
    tool: ModelContextTool,
    options?: RegisterToolOptions
  ) => void;
  unregisterTool?: (name: string) => void;
}

const text = (value: string, isError = false): WebMcpResult => {
  const result: WebMcpResult = { content: [{ text: value, type: "text" }] };

  if (isError) {
    result.isError = true;
  }

  return result;
};

/** Validates an agent-supplied tool argument before it is used as a string. */
const isString = (value: WebMcpJsonValue | undefined): value is string =>
  typeof value === "string";

/** Detects which registration surface a model context actually implements. */
const isCallable = <T extends (...args: never[]) => void>(
  value: T | undefined
): value is T => typeof value === "function";

/** A JSON object as an agent or the skills index may supply it. */
const isJsonObject = (
  value: WebMcpJsonValue | undefined
): value is { [key: string]: WebMcpJsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One entry of the Agent Skills discovery index (`index.json`). */
interface SkillsIndexEntry {
  description: string;
  /** `sha256:{hex}` of the artifact, when the index publishes one. */
  digest: string | undefined;
  name: string;
  type: "archive" | "skill-md";
  /** The artifact, resolved against the index; always on the index's origin. */
  url: URL;
}

/**
 * An index entry the tool can hand over, or null to skip it: a string `name`,
 * a `type` the discovery RFC defines, and a `url` that resolves (against the
 * index, as the RFC specifies) to this site. Every listed skill is readable,
 * and the tool never fetches off-site.
 */
const toSkillEntry = (
  value: WebMcpJsonValue,
  index: URL
): SkillsIndexEntry | null => {
  if (!isJsonObject(value)) {
    return null;
  }

  const { description, digest, name, type, url } = value;

  if (
    !(isString(name) && isString(url)) ||
    (type !== "archive" && type !== "skill-md")
  ) {
    return null;
  }

  const resolved = URL.parse(url, index);

  if (resolved?.origin !== index.origin) {
    return null;
  }

  return {
    description: isString(description) ? description : "",
    digest: isString(digest) ? digest : undefined,
    name,
    type,
    url: resolved,
  };
};

const TAG = /<[^>]*>?/gu;

/**
 * Search-hit HTML as the plain text an agent reads: the `<mark>`
 * highlighting (and any other markup) dropped, then the entities the
 * highlighter escaped decoded (`&lt;T&gt; &amp;` → `<T> &`). The closing `>`
 * is optional so every `<` starts a strip: a dangling `<script` fragment
 * can't survive the way it would if a full `<...>` pair were required. The
 * input is HTML, where a literal `<` is `&lt;`, so consuming from every raw
 * `<` loses nothing legitimate. Stripping repeats to a fixed point so the
 * no-fragment guarantee is explicit rather than an artifact of the regex
 * shape; decoding comes last, so a decoded `<` is text, never a tag.
 */
const plain = (html: string): string => {
  let stripped = html;
  let previous: string;

  do {
    previous = stripped;
    stripped = stripped.replaceAll(TAG, "");
  } while (stripped !== previous);

  return unescape(stripped);
};

export interface WebMcpToolOptions {
  /** The deployment base (`deployBase()`). */
  base: string;
  /** Injectable for tests; defaults to the page's `fetch`. */
  fetchFn?: typeof fetch;
  /** Lazy provider-specific search loader (`blume:search-client`). */
  loadSearch: () => Promise<SearchFn>;
  /** Whether the site publishes llms.txt (gates the list tool). */
  llms: boolean;
  /**
   * Opens a URL in the reader's tab. The page passes the client router's
   * `navigate`; defaults to `location.assign` (and is injectable for tests).
   */
  navigate?: (url: string) => void;
  /**
   * The page's origin, which skill artifacts must share. Injectable for
   * tests; defaults to `location.origin`.
   */
  origin?: string;
  /** Whether site search is configured (gates the search tool). */
  search: boolean;
  /** Whether the site serves a skills discovery index (gates `read_skill`). */
  skills: boolean;
}

/** Build the tool set. Pure — registration is the caller's business. */
export const buildWebMcpTools = (options: WebMcpToolOptions): WebMcpTool[] => {
  const fetchFn = options.fetchFn ?? fetch;
  const readOnly = { openWorldHint: false, readOnlyHint: true };
  const tools: WebMcpTool[] = [];

  if (options.search) {
    // One search instance per page; a transient load failure retries on the
    // next call rather than latching broken.
    let searchFn: SearchFn | null = null;
    tools.push({
      annotations: readOnly,
      description:
        "Full-text search across this documentation site. Returns matching pages with their title, URL, and a short excerpt.",
      async execute(input) {
        const query = isString(input.query) ? input.query : "";

        if (!query.trim()) {
          return text("Provide a non-empty `query` string.", true);
        }

        try {
          searchFn ??= await options.loadSearch();
          const { hits } = await searchFn(query);

          if (hits.length === 0) {
            return text(`No results for "${query}".`);
          }

          return text(
            hits
              .map(
                (hit) =>
                  `${plain(hit.title)} — ${mountBase(options.base, hit.url)}\n${plain(hit.excerpt)}`
              )
              .join("\n\n")
          );
        } catch {
          searchFn = null;

          return text("Search is unavailable right now.", true);
        }
      },
      inputSchema: {
        properties: {
          query: { description: "The search query.", type: "string" },
        },
        required: ["query"],
        type: "object",
      },
      name: "search_docs",
    });
  }

  tools.push({
    annotations: readOnly,
    description:
      "Fetch a page of this site as plain Markdown. Pass the page's root-relative route, e.g. `/quickstart`.",
    async execute(input) {
      const route = isString(input.route) ? input.route : "";

      if (!isRootRelative(route)) {
        return text("Pass a root-relative route, e.g. `/quickstart`.", true);
      }

      const trimmed = route.length > 1 ? route.replace(/\/+$/u, "") : route;
      const target = trimmed === "/" ? "/index" : trimmed;

      // The agent may hand back a served URL `search_docs` returned, base
      // included, so a path already under the base keeps it (`prefixBase`).
      const response = await fetchFn(
        `${prefixBase(options.base, target)}.md`
      ).catch(() => null);

      if (!response?.ok) {
        return text(`No Markdown found for ${route}.`, true);
      }

      return text(await response.text());
    },
    inputSchema: {
      properties: {
        route: {
          description: "Root-relative page route, e.g. `/quickstart`.",
          type: "string",
        },
      },
      required: ["route"],
      type: "object",
    },
    name: "get_page",
  });

  if (options.llms) {
    tools.push({
      annotations: readOnly,
      description:
        "List this site's pages: the llms.txt index of every page with its URL and summary, organized by section.",
      async execute() {
        const response = await fetchFn(
          joinBase(options.base, "llms.txt")
        ).catch(() => null);

        if (!response?.ok) {
          return text("The page index (llms.txt) is unavailable.", true);
        }

        return text(await response.text());
      },
      inputSchema: { properties: {}, type: "object" },
      name: "list_pages",
    });
  }

  if (options.skills) {
    const index = new URL(
      joinBase(options.base, ".well-known/agent-skills/index.json"),
      options.origin ?? window.location.origin
    );

    /** The published skills, or null when the index is missing or malformed. */
    const fetchSkills = async (): Promise<SkillsIndexEntry[] | null> => {
      try {
        const response = await fetchFn(index.pathname);

        if (!response.ok) {
          return null;
        }

        // SAFETY: parsed JSON is always a WebMcpJsonValue; its shape is
        // checked field by field below.
        const body = (await response.json()) as WebMcpJsonValue;
        const skills = isJsonObject(body) ? body.skills : undefined;

        return Array.isArray(skills)
          ? skills.flatMap((entry) => toSkillEntry(entry, index) ?? [])
          : null;
      } catch {
        return null;
      }
    };

    // One index fetch per page; a failed one retries on the next call rather
    // than latching "no skills".
    let skillsIndex: Promise<SkillsIndexEntry[] | null> | null = null;

    const loadSkills = async (): Promise<SkillsIndexEntry[]> => {
      skillsIndex ??= fetchSkills();
      const skills = await skillsIndex;

      if (skills === null) {
        skillsIndex = null;
      }

      return skills ?? [];
    };

    tools.push({
      annotations: readOnly,
      description:
        "Read one of this site's agent skills as Markdown. Omit `name` to list the available skills with their descriptions.",
      async execute(input) {
        const skills = await loadSkills();

        if (skills.length === 0) {
          return text("This site publishes no agent skills.", true);
        }

        const name = isString(input.name) ? input.name.trim() : "";

        if (!name) {
          return text(
            skills
              .map((skill) =>
                skill.description
                  ? `${skill.name} — ${skill.description}`
                  : skill.name
              )
              .join("\n")
          );
        }

        const skill = skills.find((entry) => entry.name === name);

        if (!skill) {
          return text(
            `No skill named "${name}". Available: ${skills.map((entry) => entry.name).join(", ")}.`,
            true
          );
        }

        if (skill.type === "archive") {
          // Skills with supporting files ship as a .tar.gz the agent must
          // download and unpack; there's no single Markdown file to return.
          const digest = skill.digest ? ` Its digest is ${skill.digest}.` : "";

          return text(
            `"${name}" is an archive skill: download ${skill.url.href} and unpack it.${digest}`
          );
        }

        const response = await fetchFn(
          `${skill.url.pathname}${skill.url.search}`
        ).catch(() => null);

        if (!response?.ok) {
          return text(`The "${name}" skill is unavailable.`, true);
        }

        return text(await response.text());
      },
      inputSchema: {
        properties: {
          name: {
            description: "The skill's name. Omit to list available skills.",
            type: "string",
          },
        },
        type: "object",
      },
      name: "read_skill",
    });
  }

  const navigate =
    options.navigate ?? ((url: string) => window.location.assign(url));

  tools.push({
    // Not read-only: it moves the user's tab, though never off-site.
    annotations: { openWorldHint: false, readOnlyHint: false },
    description:
      "Open a page of this site in the current browser tab. Pass the page's path as `search_docs` returns it, e.g. `/quickstart`, optionally with a `#heading` fragment.",
    execute(input) {
      const route = isString(input.route) ? input.route : "";

      if (!isRootRelative(route)) {
        return Promise.resolve(
          text("Pass a root-relative route, e.g. `/quickstart`.", true)
        );
      }

      // Like `get_page`, a path already under the base (the served URL
      // `search_docs` returns) keeps it.
      const url = prefixBase(options.base, route);
      // Navigate once the result is handed back, so the host receives it
      // before the page starts to unload.
      setTimeout(() => navigate(url), 0);

      return Promise.resolve(text(`Navigating to ${url}.`));
    },
    inputSchema: {
      properties: {
        route: {
          description:
            "The page's path as `search_docs` returns it, e.g. `/quickstart`.",
          type: "string",
        },
      },
      required: ["route"],
      type: "object",
    },
    name: "navigate_page",
  });

  return tools;
};

/** Where the page exposes its model context. */
export type ModelContextSource = "document" | "navigator";

/** How tools go onto a context: all at once, or one at a time. */
export type ModelContextMethod = "provideContext" | "registerTool";

/** A page's model context, with the shape Blume registers its tools through. */
export interface ResolvedModelContext {
  context: ModelContext;
  /** `provideContext` when the context has it, else `registerTool`. */
  method: ModelContextMethod;
  source: ModelContextSource;
}

/** A global that may carry a model context. */
export interface ModelContextHolder {
  modelContext?: ModelContext | null;
}

/** The globals a model context can hang off. */
export interface ModelContextHost {
  document?: ModelContextHolder;
  navigator?: ModelContextHolder;
}

/** The page's own globals; outside a browser, `document` is undefined. */
const pageHost = (): ModelContextHost => ({
  // SAFETY: lib.dom doesn't declare WebMCP yet. `modelContext` is only read,
  // and each method is checked to be callable before it's used.
  document: globalThis.document as (Document & ModelContextHolder) | undefined,
  // SAFETY: as for `document`; only `modelContext` is read.
  navigator: globalThis.navigator as Navigator & ModelContextHolder,
});

/**
 * The page's model context and the shape Blume registers through, or null
 * when there's nothing to register on, as in every browser without WebMCP.
 * The spec is in flux: Chrome's early preview hangs the context off
 * `navigator`, while the editor's draft, which UI SDK's `registerTools`
 * follows, hangs it off `document`. `navigator` wins when both exist, and a
 * context there with neither method gets no registration rather than a
 * fallback to `document`, exactly as Blume has always resolved it.
 */
export const resolveModelContext = (
  host: ModelContextHost = pageHost()
): ResolvedModelContext | null => {
  const fromNavigator = host.navigator?.modelContext;
  const context = fromNavigator ?? host.document?.modelContext;

  if (!context) {
    return null;
  }

  const source = context === fromNavigator ? "navigator" : "document";

  if (isCallable(context.provideContext)) {
    return { context, method: "provideContext", source };
  }

  if (isCallable(context.registerTool)) {
    return { context, method: "registerTool", source };
  }

  return null;
};

/** What Blume registered on the page, and through which shape. */
export interface WebMcpRegistration extends ResolvedModelContext {
  tools: readonly WebMcpTool[];
}

/**
 * Blume's registration on this page, recorded so other tools can join it
 * without clobbering it. UI SDK's `registerTools`, for one, adds `snapshot`,
 * `act` and `query` one at a time through `document.modelContext.registerTool`.
 * `provideContext` replaces every tool on its context, so where Blume used it
 * on that same context, other tools have to be registered after Blume's.
 * Where Blume used `provideContext` on a context without `registerTool`, other
 * tools can join only by providing Blume's `tools` along with their own.
 *
 * Blume keeps `provideContext` first rather than registering tool by tool
 * when a context has both: that would change what it does in Chrome's preview.
 * Recording the shape is the smallest change that lets a later registration
 * choose.
 */
let registration: WebMcpRegistration | null = null;

/** Blume's registration on this page, or null before (or without) one. */
export const webMcpRegistration = (): WebMcpRegistration | null => registration;

/**
 * Forgets Blume's registration and the listeners still waiting for one, so a
 * test can start from a page with neither. The page never calls it.
 */
export const resetWebMcpRegistration = (): void => {
  registration = null;
  waiting.clear();
};

/**
 * Register the tools on the resolved model context (see
 * {@link resolveModelContext}), and record which shape they went through.
 * Returns whether they were registered: false without a context, in every
 * browser that doesn't implement WebMCP, which is the common, silent case.
 */
export const registerWebMcpTools = (
  tools: WebMcpTool[],
  resolved?: ResolvedModelContext | null
): boolean => {
  if (!resolved) {
    return false;
  }

  const { context, method } = resolved;

  if (method === "provideContext") {
    context.provideContext?.({ tools });
  } else {
    for (const tool of tools) {
      context.registerTool?.(tool);
    }
  }

  const registered: WebMcpRegistration = { ...resolved, tools };
  registration = registered;

  for (const listener of waiting) {
    listener(registered);
  }

  waiting.clear();

  return true;
};

/** Listeners for Blume's registration, waiting until it happens. */
const waiting = new Set<(registered: WebMcpRegistration) => void>();

/**
 * Calls `listener` with Blume's registration: now, when it's already done, or
 * once it is. Tools that join Blume's (see {@link joinWebMcpTools}) wait for
 * it, since a page's scripts don't run in an order they can rely on. Without
 * a model context, or with `agents.webmcp` off, it never calls.
 */
export const onWebMcpRegistration = (
  listener: (registered: WebMcpRegistration) => void
): void => {
  if (registration) {
    listener(registration);
  } else {
    waiting.add(listener);
  }
};

/**
 * Runs a registration call that a build may reject: synchronously, or with a
 * rejected promise, as one does for a name that's already taken. Either way
 * the other tools still register, and nothing goes unhandled.
 */
const settle = (call: () => void): void => {
  try {
    Promise.resolve(call()).catch(() => null);
  } catch {
    // A tool the context refuses stays off it; the others don't depend on it.
  }
};

/**
 * Adds `tools` next to Blume's on the context Blume registered through, and
 * returns what takes them off again, leaving Blume's in place. Where Blume
 * used `provideContext`, which replaces every tool on its context, they join
 * by providing Blume's tools with them, and leave by providing Blume's alone.
 * Where it used `registerTool`, each registers with a signal whose abort
 * removes it, and `unregisterTool` removes it by name in builds that have
 * that instead.
 */
export const joinWebMcpTools = (
  joined: WebMcpRegistration,
  tools: readonly ModelContextTool[]
): (() => void) => {
  const { context, method } = joined;

  if (method === "provideContext") {
    context.provideContext?.({ tools: [...joined.tools, ...tools] });

    return () => context.provideContext?.({ tools: joined.tools });
  }

  // Each tool gets a signal of its own, and only the ones the context accepted
  // are kept: a refused name belongs to whichever script the context already
  // gave it to, so leaving must not abort or remove it.
  const accepted: { controller: AbortController; name: string }[] = [];
  let leaving = false;

  const accept = (name: string, controller: AbortController): void => {
    if (leaving) {
      // Accepted after the page left, while the registration was pending:
      // take it straight back off.
      controller.abort();
      settle(() => context.unregisterTool?.(name));
    } else {
      accepted.push({ controller, name });
    }
  };

  for (const tool of tools) {
    const controller = new AbortController();
    let outcome: unknown;

    try {
      outcome = context.registerTool?.(tool, { signal: controller.signal });
    } catch {
      // Refused synchronously, as a duplicate is in some builds.
      continue;
    }

    if (outcome instanceof Promise) {
      outcome.then(() => accept(tool.name, controller)).catch(() => null);
    } else if (context.registerTool) {
      accept(tool.name, controller);
    }
  }

  return () => {
    leaving = true;

    for (const { controller, name } of accepted) {
      controller.abort();
      settle(() => context.unregisterTool?.(name));
    }

    accepted.length = 0;
  };
};
