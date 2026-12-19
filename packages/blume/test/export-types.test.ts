import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { join, normalize, relative } from "pathe";
import ts from "typescript";
import { z } from "zod";

import { packageRoot } from "../src/core/package-root.ts";

// Every module a consumer can import through Blume's `exports` must type from
// an emitted declaration. When a `types` target doesn't exist, TypeScript
// silently falls back to `default` (Blume's `.ts` source) and checks it under
// the consumer's compiler options, where `exactOptionalPropertyTypes` alone
// reports hundreds of errors that `skipLibCheck` can't hide. The suite needs no
// build: it lists what `tsconfig.build.json` emits and resolves each specifier
// with TypeScript's own resolver against that list.

const root = packageRoot();

/** Each export reduced to the file it runs from, as `core/load-module.ts` reads it. */
const exportsSchema = z.object({
  exports: z.record(
    z.string(),
    z.union([
      z.string(),
      z.object({ default: z.string() }).transform((target) => target.default),
    ])
  ),
});

const { exports } = exportsSchema.parse(
  JSON.parse(readFileSync(join(root, "package.json"), "utf-8"))
);

const DECLARATION_SOURCE = /(?<!\.d)\.tsx?$/u;

const buildProgram = (() => {
  let program: ts.Program | undefined;

  return (): ts.Program => {
    if (!program) {
      const configPath = join(root, "tsconfig.build.json");
      const { config } = ts.readConfigFile(configPath, ts.sys.readFile);

      const { fileNames, options } = ts.parseJsonConfigFileContent(
        config,
        ts.sys,
        root
      );

      program = ts.createProgram(fileNames, options);
    }

    return program;
  };
})();

/**
 * The `.d.ts` files `tsconfig.build.json` writes to `dist/types/`: one per
 * source file in its program, the configured roots and everything they import.
 */
const emitted = (): Set<string> => {
  const src = join(root, "src");

  return new Set(
    buildProgram()
      .getSourceFiles()
      .map((file) => normalize(file.fileName))
      .filter((file) => file.startsWith(`${src}/`))
      .filter((file) => DECLARATION_SOURCE.test(file))
      .map((file) =>
        join(
          root,
          "dist/types",
          relative(src, file).replace(DECLARATION_SOURCE, ".d.ts")
        )
      )
  );
};

/**
 * Each `blume/...` specifier that reaches a TypeScript module through an
 * export: the entry itself, or one specifier per `.ts`/`.tsx` file a wildcard
 * entry matches on disk.
 */
const specifiers = (): Set<string> =>
  new Set(
    Object.entries(exports).flatMap(([subpath, source]) => {
      if (!source.includes("*")) {
        return DECLARATION_SOURCE.test(source) ? [join("blume", subpath)] : [];
      }

      const [prefix = "", suffix = ""] = source.split("*");
      const cwd = join(root, prefix);

      return [...new Bun.Glob(`**/*${suffix}`).scanSync({ cwd })]
        .values()
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => DECLARATION_SOURCE.test(file))
        .map((file) =>
          join(
            "blume",
            subpath.replaceAll("*", file.slice(0, -suffix.length || undefined))
          )
        )
        .toArray();
    })
  );

describe("export declarations", () => {
  // Building the full TypeScript program can exceed Bun's 5s default on CI.
  it("types every module reachable through an export from dist/types", () => {
    const declarations = emitted();

    const host: ts.ModuleResolutionHost = {
      ...ts.sys,
      fileExists: (file) =>
        declarations.has(normalize(file)) || ts.sys.fileExists(file),
    };

    const options: ts.CompilerOptions = {
      allowImportingTsExtensions: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };

    // Resolving from inside the package uses its self-reference, so the
    // `exports` map applies exactly as it does from a consumer's node_modules.
    const from = join(root, "src/index.ts");

    const all = [...specifiers()];

    const untyped = all.filter((specifier) => {
      const resolved = ts.resolveModuleName(specifier, from, options, host)
        .resolvedModule?.resolvedFileName;

      return !(resolved && declarations.has(normalize(resolved)));
    });

    expect(all).toContain("blume/core/content.ts");
    expect(all).toContain("blume/components/islands/assistant.tsx");
    expect(untyped).toEqual([]);
  }, 30_000);

  // Catchall object schemas emitted into a `ZodTransform`'s input type can
  // produce declaration literals with an index signature beside optional
  // properties, which only fail when a consumer compiles them without
  // `skipLibCheck` (TS2411). Emit to memory and check those declarations
  // under the strictest consumer options that surfaced the regression.
  it("emits declarations that type-check with skipLibCheck disabled", () => {
    const files = new Map<string, string>();
    const emit = buildProgram().emit(
      undefined,
      (fileName, text) => files.set(normalize(fileName), text),
      undefined,
      true
    );

    expect(emit.emitSkipped).toBe(false);
    expect(emit.diagnostics).toEqual([]);

    const consumerOptions: ts.CompilerOptions = {
      allowImportingTsExtensions: true,
      exactOptionalPropertyTypes: true,
      lib: ["lib.es2023.d.ts"],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noEmit: true,
      skipLibCheck: false,
      strict: true,
      target: ts.ScriptTarget.ES2022,
      types: [],
    };
    const baseHost = ts.createCompilerHost(consumerOptions);
    const host: ts.CompilerHost = {
      ...baseHost,
      fileExists: (file) =>
        files.has(normalize(file)) || ts.sys.fileExists(file),
      readFile: (file) => files.get(normalize(file)) ?? ts.sys.readFile(file),
      getSourceFile: (
        file,
        languageVersion,
        onError,
        shouldCreateNewSourceFile
      ) => {
        const text = files.get(normalize(file));

        return text === undefined
          ? baseHost.getSourceFile(
              file,
              languageVersion,
              onError,
              shouldCreateNewSourceFile
            )
          : ts.createSourceFile(file, text, languageVersion, true);
      },
    };
    const consumerPath = join(root, "src/__export-types-consumer.ts");
    files.set(
      normalize(consumerPath),
      [
        'import type { BlumeConfigInput, PageMeta } from "blume/schema";',
        'import type { DeploymentInput } from "blume/deploy";',
        'import type { ScalarOptions } from "blume/reference";',
        'import type { AlgoliaOptions, MixedbreadOptions, OramaCloudOptions, TypesenseOptions } from "blume/search";',
        "export type ConsumerTypes = [BlumeConfigInput, PageMeta, DeploymentInput, ScalarOptions, AlgoliaOptions, MixedbreadOptions, OramaCloudOptions, TypesenseOptions];",
      ].join("\n")
    );
    const consumer = ts.createProgram([consumerPath], consumerOptions, host);
    const diagnostics = ts
      .getPreEmitDiagnostics(consumer)
      .filter(
        (diagnostic) =>
          diagnostic.file !== undefined &&
          files.has(normalize(diagnostic.file.fileName)) &&
          normalize(diagnostic.file.fileName) !== normalize(consumerPath)
      );

    expect(
      diagnostics.map((diagnostic) => {
        const file = diagnostic.file
          ? relative(root, diagnostic.file.fileName)
          : "";
        const message = ts.flattenDiagnosticMessageText(
          diagnostic.messageText,
          "\n"
        );

        return `${file}: ${message}`;
      })
    ).toEqual([]);
  }, 120_000);
});
