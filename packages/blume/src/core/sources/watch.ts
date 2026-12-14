import type { WatchListener } from "node:fs";

/**
 * Directory segments that are never authored content: VCS, dependency trees,
 * Blume's own generated project and build output, and framework/deploy caches.
 * Both the content scan and the dev watcher skip these unconditionally, on top
 * of the user's `content.exclude`.
 *
 * The scan needs them because a broadly-scoped `content.root` — `"."` or an app
 * dir that also holds `node_modules`/`dist`, the common shape when migrating a
 * docs app that lives at the repo or app root — would otherwise glob thousands
 * of stray markdown files out of dependencies and build artifacts. `content.root`
 * defaults to `docs/` where this rarely bites, but any wider root hits it.
 *
 * The watcher needs them because a recursive `fs.watch` rooted at the project
 * also sees Blume's own `.blume/` output, which the dev server rewrites on every
 * render (e.g. `.blume/.astro/data-store.json`). Left unfiltered, each such write
 * re-triggers a rescan + runtime regeneration whose writes land back under
 * `.blume/` and fire the watcher again: a self-sustaining loop that stalls page
 * renders and floods the console. `fs.watch` has no ignore option, so we filter
 * by the changed path in the callback.
 */
export const BLUME_IGNORE_DIRS = [
  ".blume",
  // The isolated `blume check --isolated` runtime. A sibling of `.blume`, it is
  // written while a dev server runs; without this the content-layer watcher (or
  // a `.`-rooted fs.watch) would treat its generation as a content change and
  // reload — the very thing `--isolated` promises not to do.
  ".blume-verify",
  ".cache",
  ".git",
  ".next",
  ".turbo",
  ".vercel",
  "dist",
  "node_modules",
];

/**
 * Baseline scan-ignore globs applied to every filesystem source, unioned with
 * the user's `content.exclude`. Kept in sync with the watcher via the shared
 * {@link BLUME_IGNORE_DIRS} so `load()` and `watch()` never disagree on what is
 * content. `**\/<dir>/**` matches the directory at the content root or nested.
 */
export const baselineScanIgnore = (): string[] =>
  BLUME_IGNORE_DIRS.map((dir) => `**/${dir}/**`);

/**
 * Alias retained for the dev watcher's call site and its tests; the watcher and
 * the scan share the same never-content directory set.
 */
export const BLUME_WATCH_IGNORE_DIRS = BLUME_IGNORE_DIRS;

/**
 * Extract root-anchored ignore dirs (`/foo`) from `foo/**`-style excludes. The
 * scan's glob `foo/**` matches `foo` at the source root only, so the watcher
 * skips that one directory: a nested `guides/foo/` is still content, and an
 * edit there must still reload.
 */
export const excludeDirSegments = (patterns: readonly string[]): string[] =>
  patterns
    .values()
    .map((pattern) => /^(?<dir>[^*/]+)\/\*\*$/u.exec(pattern)?.groups?.dir)
    .filter((dir): dir is string => dir !== undefined)
    .map((dir) => `/${dir}`)
    .toArray();

/**
 * Build a recursive-watch listener that fires `onChange` for content changes but
 * ignores events whose path crosses an ignored directory — a segment named in
 * `ignoreDirs` at any depth, or one `ignoreSegment` rejects, for a scan whose
 * skip rule is a shape (every dot-name) rather than a list. An entry written
 * with a leading slash (`/drafts`, see {@link excludeDirSegments}) names a
 * directory at the watched root only. A missing `filename` — rare; the
 * platform couldn't name the changed path — falls through to `onChange`
 * rather than silently dropping a real edit. Exported for testing.
 */
export const ignoringWatchListener = (
  onChange: () => void,
  ignoreDirs: Iterable<string> = BLUME_WATCH_IGNORE_DIRS,
  ignoreSegment: (segment: string) => boolean = () => false
): WatchListener<string> => {
  const ignore = new Set(ignoreDirs);

  return (_event, filename) => {
    if (
      filename !== null &&
      filename
        .split(/[/\\]/u)
        .some(
          (segment, index) =>
            ignore.has(segment) ||
            (index === 0 && ignore.has(`/${segment}`)) ||
            ignoreSegment(segment)
        )
    ) {
      return;
    }

    onChange();
  };
};
