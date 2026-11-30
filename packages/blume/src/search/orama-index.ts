import { create, insert, insertMultiple, search } from "@orama/orama";
import type {
  AnyOrama,
  EnumArrComparisonOperator,
  EnumComparisonOperator,
  Result,
  SearchParamsFullText,
  Tokenizer,
} from "@orama/orama";

import { foldLatin, foldLatinTerm, stripSoftHyphens } from "./fold.ts";

/**
 * The minimal document shape both the client-side search dialog and the
 * server-side MCP `search_docs` tool index. Mirrors the `blume-search.json`
 * entries built by `buildSearchDocuments`.
 */
export interface OramaDoc {
  content: string;
  description: string;
  route: string;
  title: string;
  /** Locale code; indexed as an enum so queries can filter to one language. */
  locale?: string;
  /**
   * Docs version; indexed as an enum so queries can filter to one version.
   * The current docs carry `""`, which the enum stores and matches exactly.
   */
  version?: string;
  /** Resolved page `type`; indexed as an enum so queries can filter by type. */
  contentType?: string;
  /** Declared facet values (`content.types.<type>.facets`), key → value. */
  facets?: Record<string, string>;
  /** Carried through for the search dialog's breadcrumb + filter pills. Stored
   * but not indexed, so they ride along on the returned document untouched. */
  breadcrumb?: string[];
  section?: string;
  /** The page's relevance multiplier (`search.boost`); stored, not indexed. */
  boost?: number;
  /** Extra terms the page is found by (`search.keywords`). */
  keywords?: string[];
}

const SCHEMA = {
  content: "string",
  // Enums (not full-text "string") so `where` does an exact-match filter.
  contentType: "enum",
  description: "string",
  // Facets, flattened to `key:value` terms — enum[] so one static schema
  // serves every project's facet keys, with `containsAll` matching a filter
  // set. Derived from `facets` at insert time.
  facetTerms: "enum[]",
  keywords: "string[]",
  locale: "enum",
  route: "string",
  title: "string",
  version: "enum",
} as const;

/** Flatten a facet map to the `key:value` terms the `facetTerms` enum holds. */
const toFacetTerms = (facets: Record<string, string>): string[] =>
  Object.entries(facets).map(([key, value]) => `${key}:${value}`);

/**
 * Title and description outrank body text, matching the search dialog; a
 * page's keywords count as much as its title, since its author chose them.
 */
const BOOST = { description: 2, keywords: 3, title: 3 };

/** Databases holding a boosted page, which rank by boosted score. */
const boostedDatabases = new WeakSet<AnyOrama>();

/** A search match as Orama's sort function sees it: id, score, document. */
type RankedMatch = [number, number, OramaDoc];

/** Fold spelling and punctuation while keeping word order and boundaries. */
const normalizePhrase = (value: string): string =>
  foldLatinTerm(stripSoftHyphens(value).normalize("NFC").toLowerCase())
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** A page's title and keywords, normalized for {@link phraseMatcher}. */
type PhraseFields = WeakMap<OramaDoc, string[]>;

/**
 * Each index's pages' titles and keywords, normalized and led by a space so a
 * phrase is only found starting at a word. Kept for the life of the index,
 * which hands every query the same document objects: the dialog searches on
 * each keystroke, and normalizing every matched page again would cost more
 * than the search itself. Kept per index, so one built again from edited pages
 * reads their new titles.
 */
const phraseFields = new WeakMap<AnyOrama, PhraseFields>();

const phraseFieldsOf = (db: AnyOrama): PhraseFields => {
  let fields = phraseFields.get(db);

  if (!fields) {
    fields = new WeakMap();
    phraseFields.set(db, fields);
  }

  return fields;
};

/**
 * Whether a page's title or one of its keywords holds a multiword query as a
 * phrase. Every word but the last must be whole. The last matches as a prefix,
 * the way Orama matches it, so a page keeps its place while a reader is still
 * typing the word: `coding agen` finds "Memory for coding agents" as surely
 * as `coding agents` does. A one-word query has no phrase to find.
 */
const phraseMatcher = (
  db: AnyOrama,
  term: string
): ((doc: OramaDoc) => boolean) | undefined => {
  const phrase = normalizePhrase(term);

  if (!phrase.includes(" ")) {
    return;
  }

  const needle = ` ${phrase}`;
  const normalized = phraseFieldsOf(db);

  return (doc) => {
    let fields = normalized.get(doc);

    if (!fields) {
      fields = [doc.title, ...(doc.keywords ?? [])].map(
        (value) => ` ${normalizePhrase(value)}`
      );
      normalized.set(doc, fields);
    }

    return fields.some((field) => field.includes(needle));
  };
};

/**
 * Use the same ranking before each locale's limit and when merging locales.
 * Pages holding the query as a phrase come first, and relevance times the
 * page's `search.boost` orders each group. The phrase is the stronger signal
 * on purpose, so a boost never moves a page from one group to the other.
 */
const searchRanking = (db: AnyOrama, term: string) => {
  const hasBoosts = boostedDatabases.has(db);
  const matchesPhrase = phraseMatcher(db, term);

  const compareRank = (
    a: OramaDoc,
    aScore: number,
    b: OramaDoc,
    bScore: number
  ): number =>
    Number(matchesPhrase?.(b) ?? false) - Number(matchesPhrase?.(a) ?? false) ||
    bScore * (b.boost ?? 1) - aScore * (a.boost ?? 1);

  const sortBy =
    matchesPhrase || hasBoosts
      ? (a: RankedMatch, b: RankedMatch): number =>
          compareRank(a[2], a[1], b[2], b[1]) || (hasBoosts ? 0 : a[0] - b[0])
      : undefined;

  return { compareRank, sortBy };
};

/**
 * The script {@link latinTokenizer} indexes. {@link LATIN_SEPARATOR} splits on
 * every character of any other script, so such text collapses to zero tokens
 * and every query silently returns no hits. Unspaced scripts are the
 * best-known casualty, but the failure is not about spacing — Russian, Greek,
 * Hebrew and Hindi lose their tokens the same way Japanese does.
 */
const LATIN_SCRIPT = "Latn";

/**
 * Parse a locale tag, tolerating the legacy forms that reach here from
 * hand-written config: underscores (`ru_RU`), POSIX suffixes (`ja_JP.UTF-8`,
 * `zh_TW@Big5`), and extlang tags ICU rejects (`zh-cmn-Hans`). The POSIX
 * codeset/modifier suffix is dropped first — it carries no BCP 47 meaning,
 * and dropping it keeps an explicit script subtag in play: `az_Cyrl.UTF-8`
 * must resolve to `Cyrl`, not fall back to `az` and maximize to Latin.
 * `Intl.Locale` still throws on extlang forms, so a failed parse retries with
 * the primary language subtag alone — enough to resolve the script, which is
 * all that gates the tokenizer. Returns `undefined` when even that subtag is
 * unparseable.
 */
const parseLocale = (tag: string): Intl.Locale | undefined => {
  const hyphenated = tag.replace(/[.@].*$/u, "").replaceAll("_", "-");

  try {
    return new Intl.Locale(hyphenated);
  } catch {
    // Retry below with the primary subtag.
  }

  const [primary = ""] = hyphenated.split("-");

  try {
    return new Intl.Locale(primary);
  } catch {
    return undefined;
  }
};

/**
 * The maximized locale — script and language filled in from CLDR likely-subtags
 * and alias data, so `ru` resolves to `Cyrl`, `cmn` to the canonical `zh`, and
 * an explicit script subtag is honored: `sr-Latn` reports `Latn` while
 * `az-Cyrl` reports `Cyrl`. `undefined` for tags {@link parseLocale} cannot
 * salvage; a well-formed tag ICU knows nothing about keeps an `undefined`
 * script instead.
 */
const resolveLocale = (tag: string): Intl.Locale | undefined =>
  parseLocale(tag)?.maximize();

/**
 * Indexes whose language maximizes to one of these scripts are built as
 * character bigrams rather than whole segments, and queried to match
 * accordingly. Japanese and Chinese write compounds in {@link BIGRAM_SCRIPTS}
 * without delimiters, and the writing system — not the language subtag — is
 * what carries that convention: `yue` (Cantonese) maximizes to `Hant` and
 * needs bigrams the same way `zh` does. Korean maximizes to `Kore` and Thai
 * to `Thai`; Korean separates words with spaces and Thai has no comparable
 * bigram convention, so both keep the plain segmented tokens even where a
 * page mixes in Han or kana.
 *
 * Dictionary segmentation alone drops the adjacency that makes a compound term
 * distinctive: 資金決済法 becomes 資金 / 決済 / 法, and because Orama scores a
 * bag of words, a page that merely mentions each fragment somewhere outranks
 * the page about the law itself. Bigrams put that adjacency back as index
 * terms, and dropping the whole-segment tokens keeps a fragment as common as
 * 法 from matching on its own.
 */
const BIGRAM_INDEX_SCRIPTS = new Set(["Hans", "Hant", "Jpan"]);

/**
 * Whether the index keyed to this tokenizer language is built from bigrams.
 * {@link segmentingTokenizer} stores the canonical maximized language, so the
 * builder and the strict pass in {@link queryOramaIndex} share this predicate
 * — an index is never built from bigrams that the query side then matches
 * loosely, or vice versa.
 */
const isBigramLanguage = (language: string): boolean => {
  const script = resolveLocale(language)?.script;

  return script !== undefined && BIGRAM_INDEX_SCRIPTS.has(script);
};

/**
 * Segments written entirely in these scripts are the ones re-cut into bigrams,
 * matching the scripts Lucene's CJK analyzer bigrams. Property escapes rather
 * than ranges, so ideographs outside the basic plane are covered as well —
 * 𠮟, the 常用漢字表 form of しかる, is one. The literals that follow belong to
 * no script of their own but appear only inside such words: the iteration
 * marks, the prolonged sound mark, and the halfwidth voiced sound marks.
 */
const BIGRAM_SCRIPTS =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆〇ーﾞﾟ]+$/u;

/**
 * One index term inside a word-like segment. Being word-like does not make a
 * segment all letters: UAX #29 keeps connector punctuation, format characters
 * and mid-number punctuation *within* a word, so `Intl.Segmenter` reports
 * スネーク_ケース and robots.txt as one segment each. A term is a run of
 * letters, combining marks and digits. Marks are spelling, not punctuation —
 * Thai writes vowels and tones as combining marks, so dropping them leaves
 * consonant skeletons that collapse distinct words (เสื้อ, shirt, and เสือ,
 * tiger, differ by one mark). Two separators stay where the surrounding text
 * makes them part of the word: an apostrophe followed by a letter (don't),
 * and a decimal point or thousands separator flanked by digits (1.0.3,
 * 1,000) — split, either would leave one-letter and one-digit fragments that
 * co-occur on unrelated pages.
 */
const TERM =
  /[\p{L}\p{M}\p{N}]+(?:(?:['’](?=\p{L})|(?<=\p{N})[.,](?=\p{N}))[\p{L}\p{M}\p{N}]+)*/gu;

const LATIN_SEPARATOR = /[^\p{Script=Latin}0-9_'-]+/u;

/**
 * Modeled on Orama's default tokenizer, with the splitter widened from the
 * accented vowels it keeps (`àèéìòóù`) to every Latin letter: Prüfung, når and
 * İletişim index as whole words rather than splitting at ü, å and İ. Words
 * fold with {@link foldLatin}, and ASCII text tokenizes exactly as in Orama's.
 */
const latinTokenizer = (): Tokenizer => ({
  language: "english",
  normalizationCache: new Map(),
  tokenize: (raw: string): string[] => [
    ...new Set(
      foldLatin(raw.toLowerCase()).split(LATIN_SEPARATOR).filter(Boolean)
    ),
  ],
});

/**
 * Emit every overlapping 2-character window of `run`, or the lone character.
 * Windows are cut by code point: an ideograph outside the basic plane is a
 * surrogate pair, and slicing by code unit would split it into halves that
 * match nothing.
 *
 * Dropping the whole-segment tokens means a single-character query reaches
 * only pages where the character opens a bigram: a run-final 法 sits in 示法,
 * which the query 法 does not prefix-match. Lucene's CJK analyzer shares this
 * property; indexing lone characters alongside the bigrams would reinvite the
 * fragment noise this file exists to remove.
 */
const addBigrams = (run: string, tokens: Set<string>): void => {
  const characters = [...run];

  if (characters.length === 1) {
    tokens.add(run);

    return;
  }

  let previous = "";

  for (const character of characters) {
    if (previous) {
      tokens.add(previous + character);
    }

    previous = character;
  }
};

/**
 * `Intl.Segmenter` is missing on some runtimes even though the lib type
 * declares it, so the constructor's presence is probed before use.
 */
const hasSegmenter = (
  segmenter: typeof Intl.Segmenter | undefined
): segmenter is typeof Intl.Segmenter => typeof segmenter === "function";

/**
 * A word-segmenting tokenizer for languages the default splitter can't handle,
 * built on `Intl.Segmenter` (the same engine `@orama/tokenizers` wraps).
 * Input is NFC-normalized and lowercased before segmenting — unlike the
 * upstream tokenizers — so decomposed text (macOS filenames, some CMS
 * pipelines) indexes the same terms a composed query produces, and Latin
 * terms ("GDPR", English pages on a mixed-locale site) still match
 * case-insensitively, with their diacritics folded by
 * {@link foldLatinTerm}. Soft hyphens go first, so a word they break still
 * segments whole. Returns `undefined` for scripts the default
 * tokenizer already serves ({@link resolveLocale} decides, so `sr-Latn` keeps
 * the default while `az-Cyrl` is segmented), and on runtimes without
 * `Intl.Segmenter`, where the caller falls back to {@link latinTokenizer}.
 *
 * On a {@link BIGRAM_INDEX_SCRIPTS} index, runs of adjacent
 * {@link BIGRAM_SCRIPTS} segments are joined and re-cut into character
 * bigrams; everything else (Latin, digits, and every segment on a Korean or
 * Thai index) is emitted one {@link TERM} at a time. Separators end a run
 * either way — whether they stand between segments, as 「クーリング・オフ」
 * does, or inside one.
 */
const segmentingTokenizer = (locale?: string): Tokenizer | undefined => {
  const resolved = resolveLocale(locale ?? "");

  if (!resolved?.script || resolved.script === LATIN_SCRIPT) {
    return;
  }

  if (!hasSegmenter(Intl.Segmenter)) {
    return;
  }

  // The canonical maximized language (`cmn` → `zh`), so the bigram predicate
  // here and the strict query pass read the same name.
  const { language } = resolved;
  const segmenter = new Intl.Segmenter(language, { granularity: "word" });
  const bigram = isBigramLanguage(language);

  return {
    language,
    normalizationCache: new Map(),
    tokenize: (raw: string): string[] => {
      const tokens = new Set<string>();
      let run = "";

      const flush = (): void => {
        if (run) {
          addBigrams(run, tokens);
          run = "";
        }
      };

      const take = (term: string): void => {
        if (bigram && BIGRAM_SCRIPTS.test(term)) {
          run += term;

          return;
        }

        flush();
        tokens.add(foldLatinTerm(term));
      };

      for (const segment of segmenter.segment(
        stripSoftHyphens(raw).normalize("NFC").toLowerCase()
      )) {
        if (!segment.isWordLike) {
          flush();
          continue;
        }

        let end = 0;

        for (const match of segment.segment.matchAll(TERM)) {
          // A gap means punctuation stood there, which ends the run as surely
          // as a non-word-like segment would: スネーク_ケース pairs either side
          // of the connector, never across it.
          if (match.index > end) {
            flush();
          }

          take(match[0]);
          end = match.index + match[0].length;
        }

        if (end < segment.segment.length) {
          flush();
        }
      }

      flush();

      return [...tokens];
    },
  };
};

/**
 * On a Latin-default index holding pages in non-Latin locales, the tokenizer
 * each of those locales' pages was indexed with, keyed by locale code. A query
 * reads it to tokenize its term the way the pages it searches were.
 */
const translationTokenizers = new WeakMap<AnyOrama, Map<string, Tokenizer>>();

/** A segmenting tokenizer for each document locale in a non-Latin script. */
const localeTokenizers = (documents: OramaDoc[]): Map<string, Tokenizer> => {
  const tokenizers = new Map<string, Tokenizer>();

  for (const code of new Set(documents.map((doc) => doc.locale ?? ""))) {
    const tokenizer = segmentingTokenizer(code);

    if (tokenizer) {
      tokenizers.set(code, tokenizer);
    }
  }

  return tokenizers;
};

/**
 * One tokenizer that hands each text to its locale's: Orama passes the
 * language given to `insert` and `search` through to `tokenize`, so a page
 * inserted under `ja` and a query searched under `ja` both reach the Japanese
 * tokenizer, and everything else reaches {@link latinTokenizer}, exactly as on
 * an index with no translations.
 */
const dispatchingTokenizer = (
  tokenizers: Map<string, Tokenizer>
): Tokenizer => {
  const standard = latinTokenizer();

  return {
    language: standard.language,
    normalizationCache: standard.normalizationCache,
    tokenize: (raw, language) =>
      (tokenizers.get(language ?? "") ?? standard).tokenize(raw),
  };
};

/**
 * Build an in-memory Orama full-text index from search documents. Shared by the
 * Orama client loader (browser), the MCP server, and assistant grounding (Node),
 * so ranking is identical wherever docs are queried. `locale` — the site's
 * `i18n.defaultLocale` — swaps in a word-segmenting tokenizer for every
 * non-Latin script, all of which {@link latinTokenizer} reduces to zero
 * tokens. A non-Latin default's tokenizer serves every page: Latin words
 * survive segmentation intact, so English pages on a segmented index stay
 * searchable. A Latin default keeps {@link latinTokenizer} for its Latin-script
 * pages, and each page in a non-Latin locale (the Japanese and Hindi
 * translations of an English site) is indexed with its own locale's tokenizer.
 */
export const buildOramaIndex = async (
  documents: OramaDoc[],
  locale?: string
): Promise<AnyOrama> => {
  const rows = documents.map((doc) =>
    doc.facets ? { ...doc, facetTerms: toFacetTerms(doc.facets) } : doc
  );

  const tokenizer = segmentingTokenizer(locale);
  const translations = tokenizer ? undefined : localeTokenizers(documents);
  let db: AnyOrama;

  if (translations && translations.size > 0) {
    db = create({
      components: { tokenizer: dispatchingTokenizer(translations) },
      schema: SCHEMA,
    });

    for (const row of rows) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time, in order, so each page is tokenized under its own locale and ties still rank in document order.
      await insert(db, row, row.locale);
    }

    translationTokenizers.set(db, translations);
  } else {
    db = create({
      components: { tokenizer: tokenizer ?? latinTokenizer() },
      schema: SCHEMA,
    });
    await insertMultiple(db, rows);
  }

  if (documents.some((doc) => (doc.boost ?? 1) !== 1)) {
    boostedDatabases.add(db);
  }

  return db;
};

/** Orama keeps only documents matching every token at a threshold of 0. */
const ALL_TOKENS = 0;

/** Optional exact-match filters applied to a query via Orama's `where`. */
export interface OramaQueryFilters {
  /** Keep only documents whose `contentType` is in this list. */
  contentTypes?: string[];
  /**
   * Keep only documents matching every facet, key → required value. Facet
   * keys and values come from the `facets` field on the indexed documents.
   */
  facets?: Record<string, string>;
  /** Keep only documents in this locale. */
  locale?: string;
  /**
   * Keep only documents of this docs version (`""` is the current docs — a
   * meaningful filter value, so absence alone disables version filtering).
   */
  version?: string;
}

/**
 * The exact-match `where` clause the filters compile to. Orama types `where`
 * openly (any schema property to an operator), mirrored here by the index
 * signature; this module only ever emits the two enum operators.
 */
interface OramaWhereClause {
  [property: string]:
    | EnumArrComparisonOperator
    | EnumComparisonOperator
    | undefined;
}

/** A ranked match, scored and carrying its document. */
type Hit = Result<OramaDoc>;

/**
 * One search, with the term tokenized under `language`. On a bigrammed
 * tokenizer the strict pass runs first: a term is only meant to match where
 * its bigrams sit together, and scoring them independently lets a page
 * sharing a couple of windows outrank the page the term is about. Terms
 * spanning several words rarely appear in full on one page, so an empty
 * strict result falls back to the default pass rather than reporting no
 * matches.
 */
const rankedHits = async (
  db: AnyOrama,
  params: SearchParamsFullText<AnyOrama, OramaDoc>,
  language: string | undefined,
  bigrammed: boolean
): Promise<Hit[]> => {
  // The result-document generic is OramaDoc because `buildOramaIndex` is the
  // only writer to this database and inserts OramaDoc records (plus the
  // derived `facetTerms`).
  const strict = bigrammed
    ? await search<AnyOrama, OramaDoc>(
        db,
        { ...params, threshold: ALL_TOKENS },
        language
      )
    : undefined;

  const found =
    strict && strict.hits.length > 0
      ? strict
      : await search<AnyOrama, OramaDoc>(db, params, language);

  return found.hits;
};

/**
 * Query the index, returning the matching documents (highest-ranked first).
 * `filters` narrows results by exact `where` matches on the enum fields:
 * `locale` to one language, `contentTypes` to a set of page types, `facets`
 * to documents carrying every requested `key:value` term.
 *
 * On an index whose translations have tokenizers of their own, a query scoped
 * to a locale is tokenized with that locale's tokenizer. An unscoped query
 * searches each locale's pages with its own tokenizer, and the Latin-script
 * pages with {@link latinTokenizer}, then merges the ranked matches: every
 * search runs over the one index, so their scores share its term statistics.
 */
export const queryOramaIndex = async (
  db: AnyOrama,
  term: string,
  limit: number,
  filters?: OramaQueryFilters
): Promise<OramaDoc[]> => {
  const facetTerms = filters?.facets ? toFacetTerms(filters.facets) : [];
  const where: OramaWhereClause = {};

  if (filters?.locale) {
    where.locale = { eq: filters.locale };
  }

  // `""` (the current docs) is a real filter value, so test for presence.
  if (filters?.version !== undefined) {
    where.version = { eq: filters.version };
  }

  if (filters?.contentTypes && filters.contentTypes.length > 0) {
    where.contentType = { in: filters.contentTypes };
  }

  if (facetTerms.length > 0) {
    where.facetTerms = { containsAll: facetTerms };
  }

  // Sort before Orama limits each result list (it sorts the whole match set
  // with a sort function), so a page can rise past matches outside the first
  // page. A phrase in the title or a keyword ranks first, then relevance
  // times the page's boost.
  const { compareRank, sortBy } = searchRanking(db, term);

  const unfiltered = {
    boost: BOOST,
    limit,
    properties: ["title", "keywords", "description", "content"],
    sortBy,
    term,
  };

  const params =
    Object.keys(where).length > 0 ? { ...unfiltered, where } : unfiltered;

  const translations = translationTokenizers.get(db);

  if (!translations) {
    const bigrammed = isBigramLanguage(db.tokenizer?.language ?? "");
    const hits = await rankedHits(db, params, undefined, bigrammed);

    return hits.map((hit) => hit.document);
  }

  if (filters?.locale) {
    const { language = "" } = translations.get(filters.locale) ?? {};
    const bigrammed = isBigramLanguage(language);
    const hits = await rankedHits(db, params, filters.locale, bigrammed);

    return hits.map((hit) => hit.document);
  }

  // `nin` matches only pages with a locale, which every Blume-built index
  // gives each page. (Orama's `not` would admit locale-less pages, but it
  // drops the sibling filters beside it.)
  const searches = [
    rankedHits(
      db,
      {
        ...params,
        where: { ...where, locale: { nin: [...translations.keys()] } },
      },
      undefined,
      false
    ),
    ...[...translations].map(([code, tokenizer]) =>
      rankedHits(
        db,
        { ...params, where: { ...where, locale: { eq: code } } },
        code,
        isBigramLanguage(tokenizer.language)
      )
    ),
  ];

  const found = await Promise.all(searches);

  return found
    .flat()
    .toSorted((a, b) => compareRank(a.document, a.score, b.document, b.score))
    .slice(0, limit)
    .map((hit) => hit.document);
};
