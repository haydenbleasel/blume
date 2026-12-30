import { normalizeBasePath } from "../core/base-path.ts";
import { withChangelogIndexText } from "../core/changelog-index.ts";
import {
  isoDateFormat,
  isoDayYear,
  resolveDateFormatOptions,
} from "../core/date-format.ts";
import {
  compareEntryDates,
  entryDate,
  groupEntryYears,
  parseEntryDate,
} from "../core/dated-list.ts";
import { EN_UI, resolveUIStrings } from "../core/i18n-ui.ts";
import type { BlumeProject } from "../core/project-graph.ts";
import type { PageRecord } from "../core/types.ts";
import { linkText, pageUrl, routeTarget } from "./link-text.ts";

/**
 * The generated `/changelog` index as Markdown, for its `/changelog.md`
 * mirror and MCP `get_page`: the timeline an agent would otherwise have to
 * scrape out of the rendered page. Lists what the index page lists — every
 * visible changelog entry of the current docs in the default locale, newest
 * first, grouped by year — one line each, with its date and category and a
 * link to the entry's own page.
 */

interface IndexRow {
  date: Date | null;
  /** The date's day in the configured time zone, as the page shows it. */
  day: string | null;
  page: PageRecord;
}

/** Who reads the list: the assistant's snapshot, or an agent fetching a URL. */
interface IndexOptions {
  assistant?: boolean;
}

/**
 * A row's link: absolute under a configured site, like llms.txt — or, for
 * the assistant's snapshot, the route alone, as its excerpts link pages.
 */
const entryUrl = (
  project: BlumeProject,
  route: string,
  { assistant = false }: IndexOptions
): string => {
  if (assistant) {
    return routeTarget(route);
  }

  const { base, site } = project.config.deployment.options;

  return pageUrl(route, site, normalizeBasePath(base));
};

const rowLine = (
  project: BlumeProject,
  { day, page }: IndexRow,
  options: IndexOptions
): string => {
  const details = [day ?? "", page.meta.changelog?.category ?? ""].filter(
    Boolean
  );

  const title = linkText(page.title);
  const tail = details.length > 0 ? ` — ${details.join(", ")}` : "";

  return `- [${title}](${entryUrl(project, page.route, options)})${tail}`;
};

/**
 * The entries the index lists, newest first: every visible changelog entry of
 * the current docs in the default locale (see `changelogIndexBlocks`).
 */
const changelogIndexRows = (project: BlumeProject): IndexRow[] => {
  const { i18n } = project.config;

  const iso = isoDateFormat(
    resolveDateFormatOptions(project.config.dateFormat).timeZone
  );

  return project.graph.pages
    .filter(
      (page) =>
        page.contentType === "changelog" &&
        !page.meta.draft &&
        !page.meta.sidebar.hidden &&
        !page.fallback &&
        page.version === "" &&
        (!i18n || page.locale === i18n.defaultLocale)
    )
    .map((page) => {
      const date = parseEntryDate(entryDate(page));

      return { date, day: date ? iso(date) : null, page };
    })
    .toSorted((a, b) => compareEntryDates(a.date, b.date));
};

/**
 * When the generated changelog index last changed, as ISO 8601: the date of
 * the newest entry it lists that search engines may index — a `noindex`
 * release still shows on the timeline but doesn't date the page. Null when no
 * such entry is dated. The page's JSON-LD `dateModified` and "Last updated"
 * line carry it, and the sitemap reads it back from there.
 */
export const changelogIndexModified = (
  project: BlumeProject
): string | null => {
  const newest = changelogIndexRows(project).find(
    (row) => row.date !== null && !row.page.meta.seo.noindex
  );

  return newest?.date?.toISOString() ?? null;
};

/**
 * The release list alone, as year headings over linked rows — what
 * `<Changelog />` renders, in Markdown. Split out of the document below so the
 * component's serializer publishes exactly the list the generated page's
 * mirror does: an authored `/changelog` page brings its own heading and prose,
 * and only the list comes from here.
 *
 * Entries are the default locale's, as everywhere else this list is published
 * — see `components/content/Changelog.astro` for why the rule is the same on
 * the rendered page.
 */
export const changelogIndexBlocks = (
  project: BlumeProject,
  options: IndexOptions = {}
): string[] => {
  const rows = changelogIndexRows(project);

  // Undated entries sort last, under a heading of their own.
  return groupEntryYears(rows, (row) =>
    row.day ? isoDayYear(row.day) : null
  ).flatMap((group) => [
    `## ${group.year ?? "Undated"}`,
    group.items.map((row) => rowLine(project, row, options)).join("\n"),
  ]);
};

export const buildChangelogIndexMarkdown = (project: BlumeProject): string => {
  const { i18n } = project.config;

  const ui = withChangelogIndexText(
    project.config,
    i18n
      ? resolveUIStrings(i18n.defaultLocale, {
          defaultLocale: i18n.defaultLocale,
          overrides: i18n.ui,
        })
      : EN_UI,
    i18n?.defaultLocale
  );

  const blocks = [
    `# ${ui.changelog.title}`,
    ui.changelog.description,
    ...changelogIndexBlocks(project),
  ];

  return `${blocks.join("\n\n")}\n`;
};
