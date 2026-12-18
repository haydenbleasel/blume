import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { dependencyNotice, writeNotices } from "../src/astro/notices.ts";
import { fontNotices } from "../src/astro/notices/fonts.ts";
import { packageRoot } from "../src/core/package-root.ts";
import { GOOGLE_FONTS } from "../src/theme/fonts.ts";

it("has a notice for every built-in font family", () => {
  for (const { family } of Object.values(GOOGLE_FONTS)) {
    expect(fontNotices.get(family)).toContain("Copyright");
  }
});

it("requires reviewing epub-gen-memory.txt when the prebuilt EPUB code changes", async () => {
  // The embedded versions can differ from those in the lockfile.
  const bundle = createRequire(import.meta.url).resolve(
    "epub-gen-memory/bundle"
  );

  expect(
    createHash("sha256")
      .update(await readFile(bundle))
      .digest("hex")
  ).toBe("e258f312701d2b0d3fd4825e7de7393be09502ce115833276fb7a9654d1edf15");
});

it("includes Pagefind when enabled and avoids duplicating Blume on installed builds", async () => {
  const dist = await mkdtemp(join(tmpdir(), "blume-notices-"));

  try {
    const report = join(dist, "third-party-notices.txt");
    const license = await readFile(join(packageRoot(), "LICENSE"), "utf-8");

    const apache = await readFile(
      join(packageRoot(), "src/astro/notices/Apache-2.0.txt"),
      "utf-8"
    );

    await writeFile(
      report,
      `## blume - installed\n${license}\n## epub-gen-memory - 1.1.2 (MIT)\n${apache}`
    );
    await writeNotices({
      dist,
      fonts: ["Inter", "Inter", "Local"],
      pagefind: true,
      publicDir: join(dist, "public"),
    });
    const text = await readFile(report, "utf-8");
    expect(text.split(license.trim())).toHaveLength(2);
    expect(text.split("## Inter\n")).toHaveLength(2);
    expect(text).toContain("Copyright (c) Pagefind");
    expect(text).toContain("pako");
    expect(text.split(apache.trim())).toHaveLength(2);
    expect(text).not.toContain("## Local");
  } finally {
    await rm(dist, { force: true, recursive: true });
  }
});

it("identifies an unavailable notice dependency", async () => {
  await expect(
    dependencyNotice("blume-missing-package", "LICENSE")
  ).rejects.toThrow(
    "Missing package for third-party notices: blume-missing-package"
  );
});
