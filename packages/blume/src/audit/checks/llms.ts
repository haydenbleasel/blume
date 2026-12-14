import { normalizeBasePath, stripBasePath } from "../../core/base-path.ts";
import type { Diagnostic } from "../../core/types.ts";
import { finding } from "../catalog.ts";
import { pageSite } from "../locate.ts";
import { ERROR_ROUTES } from "../types.ts";
import type { AuditContext, CheckModule } from "../types.ts";
import { isServed, normalizePath, siteOrigin } from "../url.ts";

/** The object form of `agents.llmsTxt`. The schema always emits it, but hand-built
 * audit contexts (tests, partial configs) may still carry the raw boolean. */
const isLlmsToggleObject = (
  value: boolean | { enabled: boolean; openapi: boolean } | undefined
): value is { enabled: boolean; openapi: boolean } =>
  typeof value === "object" && value !== null;

/** The `agents.llmsTxt` config normalized to what the checks need. */
const llmsConfig = (context: AuditContext) => {
  const value = context.project.config.agents?.llmsTxt;

  if (isLlmsToggleObject(value)) {
    return { enabled: value.enabled, openapi: value.openapi };
  }

  return { enabled: value !== false, openapi: true };
};

/**
 * An llms.txt link target reduced to a site path, or null when it's off-site.
 * Entry URLs carry the deployment base; page URLs (from the file tree) don't.
 */
const entryPath = (
  url: string,
  origin: string | null,
  deployBase: string
): string | null => {
  if (/^https?:\/\//iu.test(url)) {
    try {
      const parsed = new URL(url);

      if (origin && parsed.origin !== origin) {
        return null;
      }

      return normalizePath(
        stripBasePath(deployBase, decodeURI(parsed.pathname))
      );
    } catch {
      return null;
    }
  }

  if (!url.startsWith("/")) {
    return null;
  }

  try {
    return normalizePath(stripBasePath(deployBase, decodeURI(url)));
  } catch {
    return normalizePath(stripBasePath(deployBase, url));
  }
};

/**
 * The `llms.txt` index, held to the sitemap's standard.
 *
 * SEO crawlers audit for Google and stop there. But Blume's promise is
 * AI-ready docs, and `llms.txt` is the sitemap of that surface: a stale entry
 * sends an agent to a page that is not there, and an unlisted page is
 * invisible to every tool that starts from the index.
 */
export const llmsChecks: CheckModule = {
  category: "ai",
  run(context) {
    const { enabled, openapi } = llmsConfig(context);

    if (!enabled) {
      return [];
    }

    const { llms } = context;

    if (!llms) {
      return [
        finding(
          "BLUME_AUDIT_LLMS_TXT_MISSING",
          { url: "/llms.txt" },
          "The build has no llms.txt."
        ),
      ];
    }

    const found: Diagnostic[] = [];
    const origin = siteOrigin(context.project.config.deployment.options.site);

    const deployBase = normalizeBasePath(
      context.project.config.deployment.options.base
    );

    const listed = new Set<string>();

    for (const entry of llms.entries) {
      const path = entryPath(entry.url, origin, deployBase);

      if (path === null) {
        // Off-site or unparseable targets aren't pages this build can vouch
        // for; external link health is the `--external` tier's job.
        continue;
      }

      listed.add(path);

      // A listed target may be a served asset rather than a page — Blume's own
      // llms.txt links the changelog RSS feed — or a route the server answers
      // rather than a file the build writes, like the MCP endpoint. `isServed`
      // vouches for all three, the same way it does for links and redirects.
      if (!isServed(context, path)) {
        found.push(
          finding(
            "BLUME_AUDIT_LLMS_TXT_STALE_ENTRY",
            { file: llms.file, line: entry.line, url: entry.url },
            `llms.txt lists ${path}, which the build does not serve.`
          )
        );
      }
    }

    // The reverse direction, mirroring INDEXABLE_PAGE_NOT_IN_SITEMAP: a page
    // that is built, indexable, and in the nav belongs in the index. Pages the
    // generator deliberately skips — hidden, drafts, `ai.exclude`, i18n
    // fallback copies, error routes, API reference when
    // `agents.llmsTxt.openapi` is off, custom pages with no manifest route —
    // are skipped here for the same reasons.
    for (const page of context.pages) {
      const { route } = page;

      if (
        !route ||
        route.hidden ||
        route.draft ||
        route.aiExclude ||
        route.fallback ||
        !page.indexable ||
        ERROR_ROUTES.has(page.url) ||
        (!openapi && route.source.name === "openapi") ||
        listed.has(normalizePath(page.url))
      ) {
        continue;
      }

      found.push(
        finding(
          "BLUME_AUDIT_LLMS_TXT_PAGE_MISSING",
          pageSite(context, page),
          `${page.url} is built and indexable but is not listed in llms.txt.`
        )
      );
    }

    return found;
  },
  tier: "static",
};
