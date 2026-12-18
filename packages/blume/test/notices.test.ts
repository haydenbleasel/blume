import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

it("includes Pagefind when enabled and avoids duplicating Blume on installed builds", async () => {
  const dist = await mkdtemp(join(tmpdir(), "blume-notices-"));

  try {
    const report = join(dist, "third-party-notices.txt");
    const license = await readFile(join(packageRoot(), "LICENSE"), "utf-8");
    await writeFile(report, `## blume - installed\n${license}`);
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
