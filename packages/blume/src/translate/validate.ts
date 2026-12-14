import matter from "../core/frontmatter.ts";
import { pinHeadingAnchors } from "./anchors.ts";
import { TRANSLATABLE_KEY_PATHS } from "./prompts.ts";

/**
 * Structural validation of agent output. The agent is never trusted for
 * structure: the final frontmatter is *reconstructed* from the source (clone
 * the source data, overlay only the translatable string values), so invented
 * keys are dropped, deleted keys are restored, and slugs/icons/orders/dates
 * stay source-verbatim by construction. The one source key left out is
 * `seo.canonical` (see `dropCanonical`). Only then is the file written.
 */

export type ValidationResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

/**
 * A parsed YAML frontmatter value (agent meta replies parse from JSON into the
 * same shape). js-yaml can also mint Dates and other rich scalars; the
 * traversal below only ever distinguishes "keyed object" from "string", so
 * they ride along as the object arm.
 */
type FrontmatterValue =
  | string
  | number
  | boolean
  | null
  | FrontmatterValue[]
  | FrontmatterData;

interface FrontmatterData {
  [key: string]: FrontmatterValue;
}

// gray-matter strips a leading byte order mark before it looks for the fence,
// so a BOM-prefixed file still has frontmatter — this test must agree, or the
// reconstruction below writes the body alone and the metadata is lost.
const FRONTMATTER_OPEN = /^﻿?---\r?\n/u;
const FENCE_LINE = /^\s*(?:```|~~~)/u;

/**
 * Strip exactly one symmetric outer code fence (any info string) — the one
 * wrapper agents add despite being told not to. Anything else (no fence, or a
 * fence that isn't the entire output) is returned trimmed and untouched.
 */
export const stripOuterFence = (text: string): string => {
  const trimmed = text.trim();

  const match = trimmed.match(
    /^(?<fence>`{3,}|~{3,})[^\n]*\n(?<inner>[\s\S]*?)\n\k<fence>\s*$/u
  );

  return match?.groups?.inner ?? trimmed;
};

/** Lines opening or closing a code fence; their count must survive translation. */
const countFenceLines = (text: string): number =>
  text.split("\n").filter((line) => FENCE_LINE.test(line)).length;

const isKeyedObject = (
  value: FrontmatterValue | undefined
): value is FrontmatterData => typeof value === "object" && value !== null;

const isString = (value: FrontmatterValue | undefined): value is string =>
  typeof value === "string";

const getPath = (
  data: FrontmatterValue,
  path: readonly string[]
): FrontmatterValue | undefined => {
  let value: FrontmatterValue | undefined = data;

  for (const key of path) {
    if (!isKeyedObject(value)) {
      return;
    }

    value = value[key];
  }

  return value;
};

/** Set `path` on `data`; only called for paths whose parents exist in `data`. */
const setPath = (
  data: FrontmatterData,
  path: readonly string[],
  value: string
): void => {
  let parent = data;

  for (const key of path.slice(0, -1)) {
    // SAFETY: callers only set paths that getPath already resolved to a string
    // on this same (cloned) data, so every intermediate step is a keyed object.
    parent = parent[key] as FrontmatterData;
  }

  // SAFETY: every TRANSLATABLE_KEY_PATHS entry is a non-empty tuple, so the
  // path always has a final key.
  parent[path.at(-1) as string] = value;
};

/**
 * Drop `seo.canonical`, and `seo` with it when nothing else is left. The
 * source's canonical names a page in the source language (most often the
 * source page itself); copied into a translation, it would canonicalize the
 * translation to another language and take it out of search. Without it the
 * translation gets Blume's default canonical: its own URL.
 */
const dropCanonical = (data: FrontmatterData): void => {
  const { seo } = data;

  if (!isKeyedObject(seo) || !("canonical" in seo)) {
    return;
  }

  const { canonical: _canonical, ...rest } = seo;

  if (Object.keys(rest).length > 0) {
    data.seo = rest;
  } else {
    delete data.seo;
  }
};

const ensureTrailingNewline = (text: string): string =>
  text.endsWith("\n") ? text : `${text}\n`;

/**
 * Validate one translated page against its source and reassemble the file to
 * write. Fails (no write happens) on empty output, unparseable or missing
 * frontmatter, an empty body, or a changed code-fence count.
 */
export const validateTranslation = (
  sourceText: string,
  agentText: string
): ValidationResult => {
  // Only a fence the agent added is stripped. A source that is itself one
  // code block (a frontmatter-less partial holding a single bash block)
  // starts and ends with its own fence, which the translation must keep — so
  // for such a source the reply loses its outer fence only when it has more
  // fence lines than the source.
  const sourceIsFenced = stripOuterFence(sourceText) !== sourceText.trim();

  const candidate =
    sourceIsFenced && countFenceLines(agentText) <= countFenceLines(sourceText)
      ? agentText.trim()
      : stripOuterFence(agentText);

  if (candidate === "") {
    return { ok: false, reason: "agent returned empty output" };
  }

  const sourceHasFrontmatter = FRONTMATTER_OPEN.test(sourceText);
  const source = matter(sourceText);

  if (sourceHasFrontmatter && !FRONTMATTER_OPEN.test(candidate)) {
    return {
      ok: false,
      reason: "translation dropped the frontmatter (must start with ---)",
    };
  }

  let parsed: { content: string; data: FrontmatterData };

  try {
    parsed = matter(candidate);
  } catch (error) {
    // js-yaml's message leads with the problem and its line:column in the
    // file, then a multi-line code frame; the first line is enough to act on.
    const message = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      reason: `frontmatter does not parse as YAML: ${message.replace(/\n[\s\S]*$/u, "")}`,
    };
  }

  const rawBody = ensureTrailingNewline(parsed.content.replace(/^\r?\n/u, ""));

  if (rawBody.trim() === "") {
    return { ok: false, reason: "translation has an empty body" };
  }

  const sourceFences = countFenceLines(source.content);
  const candidateFences = countFenceLines(rawBody);

  if (sourceFences !== candidateFences) {
    return {
      ok: false,
      reason: `code fence count changed (source has ${sourceFences}, translation has ${candidateFences})`,
    };
  }

  // Anchors stay identical across languages: each translated heading is
  // pinned to its source heading's id (see `anchors.ts`).
  const body = pinHeadingAnchors(source.content, rawBody).text;

  if (!sourceHasFrontmatter) {
    // A frontmatter-less source writes the body alone; any frontmatter the
    // agent invented is dropped with it.
    return { ok: true, text: body };
  }

  // Reconciliation by reconstruction: start from the SOURCE data and overlay
  // only the translatable key paths where both sides hold a string and the
  // translation is non-empty.
  const data: FrontmatterData = structuredClone(source.data);

  for (const path of TRANSLATABLE_KEY_PATHS) {
    const original = getPath(source.data, path);
    const translated = getPath(parsed.data, path);

    if (
      isString(original) &&
      isString(translated) &&
      translated.trim() !== ""
    ) {
      setPath(data, path, translated);
    }
  }

  dropCanonical(data);

  return {
    ok: true,
    text: ensureTrailingNewline(matter.stringify(body, data)),
  };
};

/** A meta-batch parse: recovered titles by key, plus the keys still missing. */
export interface MetaTitlesResult {
  titles: Record<string, string>;
  missing: string[];
}

/**
 * Extract translated sidebar titles from a meta reply: tolerant first-`{`
 * to-last-`}` extraction (the eval `parseVerdict` idiom). Keys missing or
 * non-string in the reply land in `missing`, so a batch can partially succeed.
 */
export const parseMetaTitles = (
  agentText: string,
  expectedKeys: readonly string[]
): MetaTitlesResult => {
  const start = agentText.indexOf("{");
  const end = agentText.lastIndexOf("}");
  let parsed: FrontmatterValue | undefined;

  if (start !== -1 && end > start) {
    try {
      parsed = JSON.parse(agentText.slice(start, end + 1));
    } catch {
      parsed = undefined;
    }
  }

  const record: FrontmatterData = isKeyedObject(parsed) ? parsed : {};

  const titles: Record<string, string> = {};
  const missing: string[] = [];

  for (const key of expectedKeys) {
    const value = record[key];

    if (isString(value) && value.trim() !== "") {
      titles[key] = value;
    } else {
      missing.push(key);
    }
  }

  return { missing, titles };
};
