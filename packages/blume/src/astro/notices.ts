import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import { join } from "pathe";

import { packageRoot } from "../core/package-root.ts";
import { licenseProblem } from "./notices/browser.ts";
import type { BrowserReport } from "./notices/browser.ts";
import { fontNotices } from "./notices/fonts.ts";
import { packageDirFrom } from "./render-deps.ts";

export const NOTICES_FILE = "third-party-notices.txt";

// Vite sees the JavaScript module graph, but not the SVG paths that were
// inlined on the server, compiled CSS, self-hosted fonts or Pagefind's
// separately written search bundle. Read those notices from the same
// installed packages the build uses, without a network request.
export const dependencyNotice = async (
  name: string,
  file: string
): Promise<string> => {
  const dir = packageDirFrom(name, packageRoot());

  if (!dir) {
    throw new Error(`Missing package for third-party notices: ${name}`);
  }

  const contents = await readFile(join(dir, file), "utf-8");

  return contents.trim();
};

const KATEX_FONTS = `Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>)
Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>),
with Reserved Font Names KaTeX_AMS, KaTeX_Caligraphic, KaTeX_Fraktur,
KaTeX_Main, KaTeX_Math, KaTeX_SansSerif, KaTeX_Script, KaTeX_Size1,
KaTeX_Size2, KaTeX_Size3, KaTeX_Size4 and KaTeX_Typewriter.`;

const section = (heading: string, text: string) =>
  `## ${heading}\n\n${text.trim()}`;

const packageNotices = (
  entries: BrowserReport["entries"],
  scrollBar: string,
  review: (name: string, problem: string) => void
) =>
  entries.map(({ name, version, identifier, text }) => {
    let terms = text?.trim();
    const dependency = `${name}@${version}`;

    // The earlier tarballs declare MIT but omit the text. Use the file
    // supplied by the same author in 2.3.9, never overwrite published terms.
    if (name === "react-remove-scroll-bar" && identifier === "MIT" && !terms) {
      terms = scrollBar;
      review(
        dependency,
        "missing license text, using upstream MIT notice from react-remove-scroll-bar@2.3.9"
      );
    }

    const problem = licenseProblem(identifier, terms);

    if (problem) {
      review(dependency, problem);
    }

    return section(
      `${name} - ${version}${identifier ? ` (${identifier})` : ""}`,
      terms || "License text unavailable."
    );
  });

/** Extend the client license report before adapters copy the static tree. */
export const writeNotices = async (options: {
  browser: BrowserReport;
  dist: string;
  fonts: string[];
  pagefind: boolean;
  publicDir: string;
  warn: (message: string) => void;
}): Promise<void> => {
  const { browser, dist, fonts, pagefind, publicDir, warn } = options;
  const file = join(dist, NOTICES_FILE);
  const custom = join(publicDir, NOTICES_FILE);
  const root = packageRoot();
  const assets = join(root, "src/astro/notices");

  const [
    icons,
    blume,
    tailwind,
    typography,
    simple,
    katex,
    ofl,
    apache,
    scrollBar,
  ] = await Promise.all([
    readFile(join(root, "THIRD-PARTY-NOTICES.md"), "utf-8"),
    readFile(join(root, "LICENSE"), "utf-8"),
    dependencyNotice("tailwindcss", "LICENSE"),
    dependencyNotice("@tailwindcss/typography", "LICENSE"),
    dependencyNotice("simple-icons", "LICENSE.md"),
    dependencyNotice("katex", "LICENSE"),
    readFile(join(assets, "OFL.txt"), "utf-8"),
    readFile(join(assets, "Apache-2.0.txt"), "utf-8"),
    readFile(join(assets, "react-remove-scroll-bar.txt"), "utf-8"),
  ]);

  const parts = [icons.trim()];

  const review = (name: string, problem: string): void => {
    warn(
      `${name}: ${problem}. Verify the upstream license and add any required notices to public/${NOTICES_FILE}.`
    );
  };

  const add = (heading: string, text: string): void => {
    parts.push(section(heading, text));
  };

  // A workspace-linked Blume is outside node_modules and absent from Vite's report.
  if (!browser.entries.some((entry) => entry.text?.includes(blume.trim()))) {
    add("Blume", blume);
  }

  add(
    "Tailwind CSS and @tailwindcss/typography",
    [...new Set([tailwind, typography])].join("\n\n")
  );
  add("Simple Icons", simple);

  if (pagefind) {
    add("Pagefind", await dependencyNotice("pagefind", "LICENSE/LICENSE"));
  }

  add("KaTeX", katex);
  add("KaTeX fonts", KATEX_FONTS);

  for (const family of new Set(fonts)) {
    const notice = fontNotices.get(family);

    if (notice) {
      add(family, notice);
    } else {
      review(family, "no built-in font attribution");
    }
  }

  add("Font license", ofl);
  parts.push(
    "# Licenses",
    ...packageNotices(browser.entries, scrollBar, review)
  );

  if (browser.headers.length) {
    add("Browser source notices", browser.headers.join("\n\n"));
  }

  if (
    browser.headers.some((header) => header.includes("regenerator-runtime"))
  ) {
    add(
      "Babel helpers and regenerator-runtime (MIT)",
      await readFile(join(assets, "babel-helpers.txt"), "utf-8")
    );
  }

  // React DOM includes a custom build of Modernizr under its own MIT banner.
  if (browser.headers.some((header) => header.includes("Modernizr 3.0.0pre"))) {
    add("Modernizr", await readFile(join(assets, "modernizr.txt"), "utf-8"));
  }

  const names = new Set(browser.entries.map((entry) => entry.name));

  if (names.has("@orama/orama")) {
    add(
      "Orama browser dependencies",
      await readFile(join(assets, "orama.txt"), "utf-8")
    );
  }

  // Vite sees the prebuilt browser bundle as a single module. Use its
  // entry even in isolated builds, where there is no project to inspect.
  const epub = names.has("epub-gen-memory");

  if (epub) {
    add(
      "EPUB browser bundle",
      await readFile(join(assets, "epub-gen-memory.txt"), "utf-8")
    );
  }

  // Some packages (e.g. Orama) supply an Apache notice but only link to the terms.
  if (
    (epub ||
      browser.entries.some((entry) =>
        entry.identifier?.includes("Apache-2.0")
      )) &&
    !browser.entries.some((entry) =>
      entry.text?.includes("END OF TERMS AND CONDITIONS")
    )
  ) {
    add("Apache License, Version 2.0", apache);
  }

  if (existsSync(custom)) {
    add("Additional site notices", await readFile(custom, "utf-8"));
  }

  await writeFile(file, `${parts.join("\n\n")}\n`);
};
