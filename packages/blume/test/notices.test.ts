import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { dependencyNotice, writeNotices } from "../src/astro/notices.ts";
import {
  browserLicenseConfig,
  browserReport,
  licenseProblem,
} from "../src/astro/notices/browser.ts";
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

    const warnings: string[] = [];
    await writeNotices({
      browser: {
        entries: [
          {
            name: "blume",
            version: "installed",
            identifier: "MIT",
            text: license,
          },
          {
            name: "epub-gen-memory",
            version: "1.1.2",
            identifier: "MIT",
            text: await dependencyNotice("epub-gen-memory", "LICENSE.md"),
          },
          {
            name: "with-apache",
            version: "1",
            identifier: "Apache-2.0",
            text: apache,
          },
        ],
        headers: [],
      },
      dist,
      fonts: ["Inter", "Inter", "Local"],
      pagefind: true,
      publicDir: join(dist, "public"),
      warn: (message) => warnings.push(message),
    });
    const text = await readFile(report, "utf-8");
    expect(text.split(license.trim())).toHaveLength(2);
    expect(text.split("## Inter\n")).toHaveLength(2);
    expect(text).toContain("Copyright (c) Pagefind");
    expect(text).toContain("pako");
    expect(text.split(apache.trim())).toHaveLength(2);
    expect(text).not.toContain("## Local");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Local");
    expect(warnings[0]).toContain("public/third-party-notices.txt");
  } finally {
    await rm(dist, { force: true, recursive: true });
  }
});

it("collects banners only from shipped browser packages, before minification", async () => {
  const dist = await mkdtemp(join(tmpdir(), "blume-modules-"));

  try {
    const file = join(dist, "private.js");
    await writeFile(file, "/* Copyright private */");
    const modules = join(packageRoot(), "node_modules");
    const dom = join(modules, "dompurify/dist/purify.es.mjs");
    const marked = join(modules, "marked/lib/marked.esm.js");
    // Revisit the prebundled helpers whenever DOMPurify's distribution changes.
    expect(
      createHash("sha256")
        .update(await readFile(dom))
        .digest("hex")
    ).toBe("5e8c53cd086a012531fc754ee6a7ad7a02e8a06fc4dadd805b912e128c3f6c58");

    const { headers } = await browserReport("[]", [
      file,
      dom,
      dom,
      marked,
      "\0virtual",
      join(modules, "astro/dist/index.js"),
    ]);

    expect(headers.join("\n")).not.toContain("private");
    expect(headers.join("\n")).not.toContain("function _slicedToArray");
    expect(headers.join("\n")).toContain("Christopher Jeffrey");
    expect(headers.join("\n")).toContain("Cure53");
    expect(
      headers.filter((header) => header.includes("regenerator-runtime"))
    ).toHaveLength(1);
    await expect(browserReport("{}", [])).rejects.toThrow();
  } finally {
    await rm(dist, { force: true, recursive: true });
  }
});

it("warns for missing terms and preserves the raw Vite report when supplying fallbacks", async () => {
  const dist = await mkdtemp(join(tmpdir(), "blume-fallback-"));

  try {
    const entries = [
      {
        name: "dompurify",
        version: "3.5.0",
        identifier: "(MPL-2.0 OR Apache-2.0)",
        text: await dependencyNotice("dompurify", "LICENSE"),
      },
      { name: "react-remove-scroll-bar", version: "2.3.8", identifier: "MIT" },
      { name: "missing", version: "1.0.0", identifier: "ISC" },
      {
        name: "incomplete",
        version: "1.1.0",
        identifier: "MIT",
        text: "MIT License",
      },
      { name: "unspecified", version: "3" },
    ];

    const warnings: string[] = [];

    const browser = await browserReport(Buffer.from(JSON.stringify(entries)), [
      join(packageRoot(), "node_modules/dompurify/dist/purify.es.mjs"),
      join(
        packageRoot(),
        "node_modules/react-dom/cjs/react-dom-client.production.js"
      ),
    ]);

    await writeNotices({
      dist,
      browser,
      fonts: ["Funnel Sans", "Funnel Display", "Geist Mono"],
      publicDir: join(dist, "public"),
      pagefind: false,
      warn: (message) => warnings.push(message),
    });
    expect(browser.entries).toEqual(entries);
    const text = await readFile(join(dist, "third-party-notices.txt"), "utf-8");
    expect(text).toContain("Anton Korzunov");
    expect(text).toContain("Babel helpers and regenerator-runtime");
    expect(text).toContain("Sebastian McKenzie");
    expect(text).toContain("Facebook, Inc.");
    expect(text).toContain("https://modernizr.com/license/");
    expect(text).not.toContain("Orama browser dependencies");
    expect(text).not.toContain("JSZip");
    expect(text.split("The Funnel Project Authors")).toHaveLength(3);
    expect(text).toContain("The Geist Project Authors");
    expect(warnings).toHaveLength(4);

    for (const entry of entries.slice(1)) {
      expect(
        warnings.some(
          (message) =>
            message.includes(`${entry.name}@${entry.version}`) &&
            message.includes("public/third-party-notices.txt")
        )
      ).toBe(true);
    }

    expect(licenseProblem("ISC", "Only a pointer")).toContain("incomplete");
    expect(licenseProblem("UNLICENSED")).toContain("identifier");
  } finally {
    await rm(dist, { force: true, recursive: true });
  }
});

it("reserves client build.license without touching a server-only setting", () => {
  const config = {
    environments: { client: {}, ssr: { build: { license: true } } },
  };

  expect(browserLicenseConfig(config)).toEqual({
    environments: {
      client: { build: { license: { fileName: "third-party-licenses.json" } } },
    },
  });
  expect(config.environments.ssr.build.license).toBe(true);

  for (const license of [false, true, { fileName: "other.json" }]) {
    expect(() => browserLicenseConfig({ build: { license } })).toThrow(
      "licenseInventory"
    );
    expect(() =>
      browserLicenseConfig({ environments: { client: { build: { license } } } })
    ).toThrow("licenseInventory");
  }
});

it("identifies an unavailable notice dependency", async () => {
  await expect(
    dependencyNotice("blume-missing-package", "LICENSE")
  ).rejects.toThrow(
    "Missing package for third-party notices: blume-missing-package"
  );
});
