import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import { join } from "pathe";

import { packageRoot } from "../core/package-root.ts";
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

/** Extend the client license report before adapters copy the static tree. */
export const writeNotices = async (options: {
  dist: string;
  fonts: string[];
  pagefind: boolean;
  publicDir: string;
}): Promise<void> => {
  const { dist, fonts, pagefind, publicDir } = options;
  const file = join(dist, NOTICES_FILE);
  const custom = join(publicDir, NOTICES_FILE);
  const root = packageRoot();
  const assets = join(root, "src/astro/notices");

  const [
    client,
    icons,
    blume,
    tailwind,
    typography,
    simple,
    katex,
    ofl,
    apache,
  ] = await Promise.all([
    readFile(file, "utf-8"),
    readFile(join(root, "THIRD-PARTY-NOTICES.md"), "utf-8"),
    readFile(join(root, "LICENSE"), "utf-8"),
    dependencyNotice("tailwindcss", "LICENSE"),
    dependencyNotice("@tailwindcss/typography", "LICENSE"),
    dependencyNotice("simple-icons", "LICENSE.md"),
    dependencyNotice("katex", "LICENSE"),
    readFile(join(assets, "OFL.txt"), "utf-8"),
    readFile(join(assets, "Apache-2.0.txt"), "utf-8"),
  ]);

  const parts = [icons.trim()];

  const add = (heading: string, text: string): void => {
    parts.push(`## ${heading}\n\n${text.trim()}`);
  };

  // A workspace-linked Blume is outside node_modules and absent from Vite's report.
  if (!client.includes(blume.trim())) {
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
    }
  }

  add("Font license", ofl);
  parts.push(client.trim());

  // Vite sees the prebuilt browser bundle as a single module. Use its
  // entry even in isolated builds, where there is no project to inspect.
  const epub = client.includes("## epub-gen-memory - ");

  if (epub) {
    add(
      "EPUB browser bundle",
      await readFile(join(assets, "epub-gen-memory.txt"), "utf-8")
    );
  }

  // Some packages (e.g. Orama) supply an Apache notice but only link to the terms.
  if (
    (epub || client.includes("Apache-2.0")) &&
    !client.includes("END OF TERMS AND CONDITIONS")
  ) {
    add("Apache License, Version 2.0", apache);
  }

  if (existsSync(custom)) {
    add("Additional site notices", await readFile(custom, "utf-8"));
  }

  await writeFile(file, `${parts.join("\n\n")}\n`);
};
