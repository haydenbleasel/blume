import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests for features only the sandbox turns on, like UI SDK and
 * its agent bridge. Playwright builds and previews the sandbox, then drives it
 * in a headless browser.
 *
 * Run: `bun run test:e2e` (install browsers first with `bunx playwright install`).
 */
const PORT = 4326;

export default defineConfig({
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: true,
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  reporter: process.env.CI ? "github" : "list",
  retries: process.env.CI ? 1 : 0,
  testDir: "./e2e",
  // `.e2e.ts`, as in apps/docs, so Bun's test runner leaves these alone.
  testMatch: "**/*.e2e.ts",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
  },
  webServer: {
    command: `bun run build && bun run preview --port ${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    url: `http://localhost:${PORT}/docs`,
  },
});
