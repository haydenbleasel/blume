import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import {
  AGENTS,
  fixPrompt,
  launchAgent,
  launchInstalledAgent,
  writeAgentReport,
} from "../src/audit/agent.ts";
import type { AuditResult } from "../src/audit/run.ts";
import { writeExecutable } from "./process-fixture.ts";

/** The `--claude`/`--codex` handoff: the report file, the prompt, the launch. */

const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const result = (diagnostics: AuditResult["diagnostics"]): AuditResult => ({
  diagnostics,
  origin: null,
  pages: 10,
  staticDir: "/root/dist",
  tiers: { external: false, network: false, static: true },
});

describe("AGENTS", () => {
  it("names the executable and the install command for both agents", () => {
    expect(AGENTS.claude.bin).toBe("claude");
    expect(AGENTS.codex.bin).toBe("codex");

    for (const agent of Object.values(AGENTS)) {
      expect(agent.name.length).toBeGreaterThan(0);
      expect(agent.install).toContain("npm install -g");
    }
  });
});

describe("writeAgentReport", () => {
  it("writes the full JSON report with root-relative source files", async () => {
    const path = await writeAgentReport(
      result([
        {
          code: "BLUME_AUDIT_TITLE_MISSING",
          file: "/root/docs/index.mdx",
          line: 2,
          message: "Page has no <title>.",
          severity: "warning",
          suggestion: "Add a `title` to the front matter.",
          url: "/",
        },
      ]),
      "/root"
    );

    dirs.push(dirname(path));

    expect(path.startsWith(join(tmpdir(), "blume-audit-"))).toBe(true);
    const payload = JSON.parse(await readFile(path, "utf-8"));
    expect(payload.audit.pages).toBe(10);
    // The agent edits files by these paths, so they must be root-relative —
    // the agent runs in the project root, not wherever the report says.
    expect(payload.diagnostics[0].file).toBe("docs/index.mdx");
    expect(payload.diagnostics[0].suggestion).toContain("front matter");
  });
});

describe("fixPrompt", () => {
  it("names the report path and the verify loop", () => {
    const prompt = fixPrompt("/tmp/blume-audit-x/report.json");
    expect(prompt).toContain("/tmp/blume-audit-x/report.json");
    // The agent has to rebuild before re-auditing — the audit reads dist/,
    // and the fixes land in .mdx sources.
    expect(prompt).toContain("`blume build`");
    expect(prompt).toContain("`blume audit`");
    expect(prompt).toContain("`suggestion`");
  });

  it("forbids fixing by deletion", () => {
    expect(fixPrompt("/tmp/report.json")).toContain("Never fix a finding");
  });
});

describe("launchAgent", () => {
  it("resolves with the agent's exit code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blume-audit-agent-"));
    dirs.push(dir);
    const succeeds = await writeExecutable(dir, "succeeds", "process.exit(0);");
    const fails = await writeExecutable(dir, "fails", "process.exit(1);");
    expect(await launchAgent(succeeds, "prompt")).toBe(0);
    expect(await launchAgent(fails, "prompt")).toBe(1);
  });

  it("passes the prompt as the agent's first argument", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blume-audit-agent-"));
    dirs.push(dir);

    const bin = await writeExecutable(
      dir,
      "agent",
      'require("node:fs").writeFileSync(require("node:path").join(__dirname, "prompt.txt"), process.argv[2] ?? "");'
    );

    // Keep this assertion about argv transport rather than the Windows prompt
    // file handoff, which has its own regression test below.
    expect(await launchAgent(bin, "fix the site", "linux")).toBe(0);
    expect(await readFile(join(dir, "prompt.txt"), "utf-8")).toBe(
      "fix the site"
    );
  });

  it("rejects when the executable is not on PATH", async () => {
    // Node rejects with `spawn <bin> ENOENT`, Bun with its own wording — the
    // caller treats any launch error as "not installed", so assert only that.
    await expect(
      launchAgent("blume-agent-that-does-not-exist", "prompt")
    ).rejects.toThrow();
  });

  it("resolves null from launchInstalledAgent when the executable is missing", async () => {
    expect(
      await launchInstalledAgent("blume-agent-that-does-not-exist", "prompt")
    ).toBeNull();
  });

  it("passes the exit code through launchInstalledAgent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blume-agent-"));
    dirs.push(dir);
    const bin = await writeExecutable(dir, "exits", "process.exit(4);");
    expect(await launchInstalledAgent(bin, "prompt", "linux")).toBe(4);
  });

  it("rethrows a launch failure that isn't a missing executable", async () => {
    // A path Node refuses to spawn (ERR_INVALID_ARG_VALUE) must not be
    // reported as "not installed". A null byte fails on every platform; a
    // directory would only fail on POSIX, since Windows runs it through
    // cmd.exe and gets an exit code instead.
    await expect(
      launchInstalledAgent("blume\0agent", "prompt", "linux")
    ).rejects.toThrow("null bytes");
  });

  it("hands the prompt over as a file on Windows", async () => {
    // npm installs the agent CLIs as `.cmd` shims there, which only run
    // through a shell — and a shell argv can't carry the multi-line prompt.
    // The launch degrades to a one-line pointer at a prompt file, and the
    // cross-platform fixture executes the resulting Windows shim for real.
    const dir = await mkdtemp(join(tmpdir(), "blume-audit-agent-"));
    dirs.push(dir);

    const bin = await writeExecutable(
      dir,
      "agent",
      'require("node:fs").writeFileSync(require("node:path").join(__dirname, "prompt.txt"), process.argv[2] ?? "");'
    );

    const prompt = "fix the site\nthen verify with `blume audit`";
    expect(await launchAgent(bin, prompt, "win32")).toBe(0);
    const pointer = await readFile(join(dir, "prompt.txt"), "utf-8");
    expect(pointer).toMatch(
      /^Read .*prompt\.md and follow its instructions exactly\.$/u
    );

    // `split` always yields at least one piece, so the default never applies —
    // it only convinces the type system the path is a string.
    const [promptPath = ""] = pointer
      .slice("Read ".length)
      .split(" and follow");

    expect(await readFile(promptPath, "utf-8")).toBe(prompt);
    dirs.push(dirname(promptPath));
  });
});
