import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import pMap from "p-map";
import { z } from "zod";

export const INVENTORY_FILE = "third-party-licenses.json";

const licenses = z.array(
  z.object({
    identifier: z.string().optional(),
    name: z.string(),
    text: z.string().optional(),
    version: z.string(),
  })
);

export interface BrowserReport {
  entries: z.infer<typeof licenses>;
  headers: string[];
}

// Run after integrations have contributed their Vite settings. A global
// build.license also applies to server environments, which can contain private
// packages. Never redirect that report into the public tree.
export const browserLicenseConfig = (config: {
  build?: { license?: unknown };
  environments?: { client?: { build?: { license?: unknown } } };
}) => {
  if (
    config.build?.license !== undefined ||
    config.environments?.client?.build?.license !== undefined
  ) {
    throw new Error(
      "Blume manages Vite build.license for third-party-notices.txt. Remove the global or client build.license setting and use licenseInventory: true for the browser JSON report."
    );
  }

  return {
    environments: {
      client: { build: { license: { fileName: INVENTORY_FILE } } },
    },
  };
};

// Vite's inventory includes the package LICENSE but drops source banners
// during minification. Only copy comments at the start of shipped dependency
// modules. Never search arbitrary strings or publish a file's source/path.
const HEADER = /^(?:\/\*[\s\S]*?\*\/|(?:\/\/.*\s*)+)/u;
const ATTRIBUTION = /copyright|©|\(c\) |@license|@preserve|\bMIT\b/iu;
const REGENERATOR = /^\/\*! regenerator-runtime [^\n]*?\*\//mu;
const MODULE = /\/node_modules\/.*\.[cm]?[jt]sx?$/u;

const moduleHeaders = async (id: string): Promise<string[]> => {
  if (id.includes("\0") || !MODULE.test(id) || !existsSync(id)) {
    return [];
  }

  const source = await readFile(id, "utf-8");
  const headers: string[] = [];
  let rest = source.trimStart();
  let header = rest.match(HEADER)?.[0];

  while (header) {
    if (ATTRIBUTION.test(header)) {
      headers.push(header.trim());
    }

    rest = rest.slice(header.length).trimStart();
    header = rest.match(HEADER)?.[0];
  }

  // Babel puts this banner between helper functions in DOMPurify.
  const regenerator = source.match(REGENERATOR)?.[0];

  if (regenerator) {
    headers.push(regenerator);
  }

  return headers;
};

export const browserReport = async (
  source: string | Uint8Array,
  moduleIds: string[]
): Promise<BrowserReport> => {
  const entries = licenses.parse(
    JSON.parse(Buffer.from(source).toString("utf-8"))
  );

  // A large site can have thousands of client modules. Bound open files.
  const comments = await pMap(new Set(moduleIds), moduleHeaders, {
    concurrency: 16,
  });

  return { entries, headers: [...new Set(comments.flat())].toSorted() };
};

export const licenseProblem = (
  identifier?: string,
  text?: string
): string | null => {
  if (
    !identifier?.trim() ||
    /^(?:UNLICENSED|UNKNOWN|SEE LICENSE IN .*)$/iu.test(identifier)
  ) {
    return "missing or unclear license identifier";
  }

  if (!text?.trim()) {
    return "missing license text";
  }

  if (
    identifier === "MIT" &&
    !(
      /permission is hereby granted/iu.test(text) &&
      /provided\s+["'“]?as is/iu.test(text) &&
      /^(?:copyright\s+(?!notice\b)|©)/imu.test(text)
    )
  ) {
    return "incomplete MIT notice";
  }

  if (text.length < 100) {
    return "possibly incomplete license text";
  }

  return null;
};
