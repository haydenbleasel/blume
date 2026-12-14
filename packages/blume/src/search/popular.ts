import { withBasePath } from "../core/base-path.ts";

/** A resolved search empty-state link passed to the Search dialog. */
export interface SearchPopularPage {
  /** Built-in icon name; `Search.astro` resolves it to markup at render time. */
  icon?: string;
  label: string;
  route: string;
}

/**
 * Map configured `search.popular` entries to `{ route, label }` for Search.
 *
 * Curated hrefs are authored as if mounted at root, so `basePath` is applied
 * here — matching `navigation.featured` and tab paths, and agreeing with the
 * sidebar fallback these entries replace (whose routes are already based via
 * `page.route`). `withBasePath` is idempotent and skips external URLs.
 *
 * `deployment.base` is deliberately *not* applied: routes stay deploy-base-less
 * so `Search.astro` can add it when it renders the entry, same as
 * sidebar-derived pages.
 *
 * `icon` stays a name here (like `navigation.featured`): the icon set is a
 * server-only module, so `Search.astro` resolves it to inline SVG at render.
 */
export const resolveSearchPopular = (
  popular: { href: string; icon?: string; label: string }[],
  basePath: string
): SearchPopularPage[] =>
  popular.map(({ href, icon, label }) => {
    const page: SearchPopularPage = {
      label,
      route: withBasePath(basePath, href),
    };

    if (icon) {
      page.icon = icon;
    }

    return page;
  });
