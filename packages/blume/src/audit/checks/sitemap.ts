import { normalizeBasePath, stripBasePath } from "../../core/base-path.ts";
import type { Diagnostic } from "../../core/types.ts";
import { finding } from "../catalog.ts";
import { pageSite } from "../locate.ts";
import { redirectAt } from "../redirects.ts";
import type { AuditContext, CheckModule } from "../types.ts";
import { decodePath, normalizePath, siteOrigin } from "../url.ts";

const MAX_SITEMAP_BYTES = 50 * 1024 * 1024;
const MAX_SITEMAP_URLS = 50_000;

/**
 * Slack for future `<lastmod>` values. A date-only stamp written in a timezone
 * ahead of UTC parses as "tomorrow" from behind it; a day of grace keeps that
 * from being reported as a lie.
 */
const LASTMOD_SLACK_MS = 24 * 60 * 60 * 1000;

/** Error routes are never crawlable destinations, so they belong out of the sitemap. */
const ERROR_ROUTES = new Set(["/404", "/500"]);

/**
 * Site paths listed in the sitemap, normalized for comparison against page
 * URLs. `<loc>`s carry the deployment base and are `encodeURI`'d; page URLs
 * (from the file tree) carry neither, so both are undone here.
 */
const sitemapPaths = (
  context: AuditContext,
  deployBase: string
): Map<string, string> => {
  const paths = new Map<string, string>();

  for (const loc of context.sitemap?.urls ?? []) {
    try {
      paths.set(
        normalizePath(
          stripBasePath(deployBase, decodePath(new URL(loc).pathname))
        ),
        loc
      );
    } catch {
      // A malformed <loc> is reported by SITEMAP_INVALID, not here.
    }
  }

  return paths;
};

/**
 * The path of a canonical URL, or null when it isn't parseable
 * (CANONICAL_BAD_TARGET reports that). Canonicals are emitted as
 * `site + base + route`, so the deployment base is stripped to keep the result
 * comparable against base-less page URLs.
 */
const canonicalPath = (
  canonical: string,
  deployBase: string
): string | null => {
  try {
    return normalizePath(
      stripBasePath(deployBase, decodePath(new URL(canonical).pathname))
    );
  } catch {
    return null;
  }
};

/** Validate one `<loc>` against the build: does it exist, and is it indexable? */
const checkListedUrl = (
  context: AuditContext,
  loc: string,
  origin: string | null,
  file: string,
  deployBase: string
): Diagnostic[] => {
  let parsed: URL;

  try {
    parsed = new URL(loc);
  } catch {
    return [
      finding(
        "BLUME_AUDIT_SITEMAP_INVALID",
        { file, url: "/sitemap.xml" },
        `sitemap.xml lists "${loc}", which is not a valid absolute URL.`
      ),
    ];
  }

  if (origin && parsed.origin !== origin) {
    return [
      finding(
        "BLUME_AUDIT_SITEMAP_OUT_OF_SCOPE",
        { file, url: loc },
        `sitemap.xml lists ${loc}, which is on another origin.`
      ),
    ];
  }

  // `<loc>`s carry the deployment base and are `encodeURI`'d; page URLs (from
  // the file tree) are neither.
  const path = normalizePath(
    stripBasePath(deployBase, decodePath(parsed.pathname))
  );

  const page = context.byUrl.get(path);

  if (!page) {
    const redirect = redirectAt(context.redirects, path);

    return [
      finding(
        "BLUME_AUDIT_SITEMAP_BAD_URL",
        { file, url: loc },
        redirect
          ? `sitemap.xml lists ${path}, which redirects to ${redirect.to}.`
          : `sitemap.xml lists ${path}, which the build does not serve.`
      ),
    ];
  }

  const found: Diagnostic[] = [];

  if (!page.indexable) {
    found.push(
      finding(
        "BLUME_AUDIT_NOINDEX_IN_SITEMAP",
        pageSite(context, page, ["noindex"]),
        `${path} is in the sitemap but declares robots "${page.robots}".`
      )
    );
  }

  const canonical = page.canonical && canonicalPath(page.canonical, deployBase);

  if (canonical && canonical !== path) {
    found.push(
      finding(
        "BLUME_AUDIT_NON_CANONICAL_IN_SITEMAP",
        pageSite(context, page, ["seo", "canonical"]),
        `${path} is in the sitemap but canonicalizes to ${canonical}.`
      )
    );
  }

  return found;
};

/**
 * The other direction: a page that was built, is indexable, and should be
 * findable — but never made it into the sitemap. A page that names another
 * URL as its canonical (an archived-version page pointing at the latest docs)
 * and an i18n fallback copy are left out of the sitemap on purpose: it lists
 * canonical URLs only (see NON_CANONICAL_IN_SITEMAP).
 */
const unlistedPages = (
  context: AuditContext,
  listed: Map<string, string>,
  deployBase: string
): Diagnostic[] =>
  context.pages.flatMap((page) => {
    const canonical = page.canonical
      ? canonicalPath(page.canonical, deployBase)
      : null;

    if (
      !page.indexable ||
      page.route?.fallback ||
      (canonical && canonical !== normalizePath(page.url)) ||
      ERROR_ROUTES.has(page.url) ||
      listed.has(normalizePath(page.url))
    ) {
      return [];
    }

    return [
      finding(
        "BLUME_AUDIT_INDEXABLE_PAGE_NOT_IN_SITEMAP",
        pageSite(context, page),
        `${page.url} is built and indexable but is not listed in sitemap.xml.`
      ),
    ];
  });

/**
 * The sitemap, cross-checked against what was actually built.
 *
 * The highest-value check here is the one Ahrefs buries at info severity:
 * `INDEXABLE_PAGE_NOT_IN_SITEMAP`. A page that a stray `draft: true` or
 * `sidebar.hidden` quietly kept out of the sitemap is invisible to search, and
 * nothing else in the toolchain tells you.
 */
export const sitemapChecks: CheckModule = {
  category: "sitemap",
  run(context) {
    const { sitemap } = context;
    const { site } = context.project.config.deployment.options;

    // Without `deployment.site` Blume can't emit a sitemap at all (absolute URLs
    // are required), and that's a config choice, not a defect. Stay quiet.
    if (!(site && context.project.config.seo.sitemap)) {
      return [];
    }

    if (!sitemap) {
      return [
        finding(
          "BLUME_AUDIT_SITEMAP_INVALID",
          { url: "/sitemap.xml" },
          "The build has no sitemap.xml.",
          "Set `seo.sitemap: true` and `deployment.site` in blume.config.ts."
        ),
      ];
    }

    const found: Diagnostic[] = [];

    if (sitemap.error) {
      found.push(
        finding(
          "BLUME_AUDIT_SITEMAP_INVALID",
          { file: sitemap.file, url: "/sitemap.xml" },
          `sitemap.xml is not a valid urlset or sitemap index: ${sitemap.error}`
        )
      );

      return found;
    }

    // The limits are per file: a sitemap index splits a large site across
    // urlsets, each of which must fit on its own.
    const parts = sitemap.parts ?? [
      {
        bytes: sitemap.bytes,
        file: sitemap.file,
        url: "/sitemap.xml",
        urls: sitemap.urls.length,
      },
    ];

    for (const part of parts) {
      if (part.bytes > MAX_SITEMAP_BYTES || part.urls > MAX_SITEMAP_URLS) {
        found.push(
          finding(
            "BLUME_AUDIT_SITEMAP_TOO_LARGE",
            { file: part.file, url: part.url },
            `${part.url.slice(1)} holds ${part.urls} URLs in ${Math.round(part.bytes / 1024 / 1024)} MB.`
          )
        );
      }
    }

    // A `<lastmod>` that lies — malformed, or claiming the future — teaches
    // search engines to distrust every lastmod in the file, which throws away
    // the recrawl-priority signal the field exists to provide.
    for (const [loc, lastmod] of sitemap.lastmod ?? []) {
      const time = Date.parse(lastmod);

      if (Number.isNaN(time)) {
        found.push(
          finding(
            "BLUME_AUDIT_SITEMAP_LASTMOD_INVALID",
            { file: sitemap.file, url: loc },
            `sitemap.xml gives ${loc} a lastmod of "${lastmod}", which is not a valid W3C date.`
          )
        );
      } else if (time > Date.now() + LASTMOD_SLACK_MS) {
        found.push(
          finding(
            "BLUME_AUDIT_SITEMAP_LASTMOD_INVALID",
            { file: sitemap.file, url: loc },
            `sitemap.xml gives ${loc} a lastmod of ${lastmod}, which is in the future.`
          )
        );
      }
    }

    const origin = siteOrigin(site);

    const deployBase = normalizeBasePath(
      context.project.config.deployment.options.base
    );

    const listed = sitemapPaths(context, deployBase);

    for (const loc of sitemap.urls) {
      found.push(
        ...checkListedUrl(context, loc, origin, sitemap.file, deployBase)
      );
    }

    found.push(...unlistedPages(context, listed, deployBase));

    return found;
  },
  tier: "static",
};
