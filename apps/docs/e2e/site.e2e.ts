import type { Locator, Page } from "@playwright/test";

import { expect, test } from "./fixtures";

test.describe("navigation", () => {
  test("home renders and links into the docs", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/Blume/iu);
  });

  test("sidebar navigates between docs pages", async ({ page }) => {
    await page.goto("/docs");
    const link = page.locator("nav a[href='/docs/quickstart']").first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/docs\/quickstart/u);
  });

  test("the image-zoom stylesheet survives a client-router swap", async ({
    page,
  }) => {
    // medium-zoom's own rules must ship in the page CSS the router re-renders
    // on every navigation, not in a runtime-injected <style> the head swap
    // throws away — otherwise the zoom cursor vanishes and a zoomed image can
    // never close after the first in-page navigation. Neither page here has a
    // zoomable image, so the library never runs: the rule can only be present
    // if it came with the page.
    await page.goto("/docs");
    await page.locator("nav a[href='/docs/quickstart']").first().click();
    await expect(page).toHaveURL(/\/docs\/quickstart/u);

    const cursor = await page.evaluate(() => {
      const image = document.createElement("img");
      image.className = "medium-zoom-image";
      document.body.append(image);

      return getComputedStyle(image).cursor;
    });

    expect(cursor).toBe("zoom-in");
  });

  test("reduced motion keeps the image-zoom transition", async ({ page }) => {
    // medium-zoom finishes opening and closing on the image's
    // `transitionend`; a reduced-motion `transition: none` never fires it, so
    // a zoomed image could never close again (issue #323).
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/docs");

    const transition = await page.evaluate(() => {
      const image = document.createElement("img");
      image.className = "medium-zoom-image";
      document.body.append(image);
      const style = getComputedStyle(image);

      return {
        duration: style.transitionDuration,
        property: style.transitionProperty,
      };
    });

    expect(transition.property).toBe("transform");
    expect(transition.duration).not.toBe("0s");
    expect(transition.duration).not.toBe("0.3s");
  });
});

test.describe("agent discovery", () => {
  // The homepage and `/cli` are hand-built PageLayout pages, the docs routes
  // are RootLayout ones; the AI Catalog / ARD pair and the `describedby`
  // resources are promised for every page's head, so a custom page must not
  // silently drop out of the agent-facing surface (issue #298).
  for (const path of ["/", "/cli", "/docs"]) {
    test(`${path} carries the catalog head links`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('link[rel="ai-catalog"]')).toHaveCount(1);
      await expect(page.locator('link[rel="ard"]')).toHaveCount(1);
      await expect(
        page.locator('link[rel="describedby"][href$="/agent-readability.json"]')
      ).toHaveCount(1);
      await expect(
        page.locator('link[rel="describedby"][href$="/llms.txt"]')
      ).toHaveCount(1);
    });
  }

  test("/ advertises its Markdown mirror", async ({ page }) => {
    // The homepage is a PageLayout page, but `/index.md` always exists, so its
    // head carries the same `alternate` the docs pages do.
    await page.goto("/");
    await expect(
      page.locator('link[rel="alternate"][type="text/markdown"]')
    ).toHaveAttribute("href", "/index.md");
  });

  test("/cli advertises no Markdown mirror", async ({ page }) => {
    // A non-root custom page has no `.md` mirror, so advertising one would 404.
    await page.goto("/cli");
    await expect(
      page.locator('link[rel="alternate"][type="text/markdown"]')
    ).toHaveCount(0);
  });

  // Each model-context shape the in-flux WebMCP spec has shipped, and where
  // the page's tools land: navigator before document, and `provideContext`
  // before `registerTool` on the context that wins.
  const contexts = [
    {
      expected: "navigator.provideContext",
      on: { navigator: ["provideContext"] },
    },
    { expected: "navigator.registerTool", on: { navigator: ["registerTool"] } },
    { expected: "document.registerTool", on: { document: ["registerTool"] } },
    {
      expected: "document.provideContext",
      on: { document: ["provideContext", "registerTool"] },
    },
    {
      expected: "navigator.registerTool",
      on: { document: ["provideContext"], navigator: ["registerTool"] },
    },
  ] as const;

  for (const { expected, on } of contexts) {
    test(`WebMCP registers through ${expected} given ${JSON.stringify(on)}`, async ({
      page,
    }) => {
      await page.addInitScript(
        (surfaces: Record<string, readonly string[]>) => {
          const calls: string[] = [];

          const record =
            (via: string) =>
            (input: { name?: string; tools?: { name: string }[] }) => {
              for (const tool of input.tools ?? [input]) {
                calls.push(`${via} ${tool.name ?? ""}`);
              }
            };

          Object.assign(window, { webMcpCalls: calls });

          for (const [global, target] of [
            ["navigator", navigator],
            ["document", document],
          ] as const) {
            const methods = surfaces[global];

            const context = methods
              ? Object.fromEntries(
                  methods.map((method) => [
                    method,
                    record(`${global}.${method}`),
                  ])
                )
              : undefined;

            // Shadows a browser's own context, so only the mocked shape exists.
            Object.defineProperty(target, "modelContext", {
              configurable: true,
              value: context,
            });
          }
        },
        on
      );

      await page.goto("/docs");

      const calls = await page.waitForFunction(() => {
        // SAFETY: the init script set `webMcpCalls` to an array of strings.
        const recorded = (window as Window & { webMcpCalls?: string[] })
          .webMcpCalls;

        return recorded && recorded.length > 0 ? recorded : null;
      });

      // SAFETY: the function above resolves only with the recorded array.
      const registered = (await calls.jsonValue()) as string[];

      expect(new Set(registered.map((call) => call.split(" ")[0]))).toEqual(
        new Set([expected])
      );
      expect(registered).toContain(`${expected} navigate_page`);
    });
  }
});

test.describe("theme toggle", () => {
  test("flips the color scheme", async ({ page }) => {
    await page.goto("/docs");
    const html = page.locator("html");
    const before = await html.getAttribute("data-theme");
    await page.locator("[data-blume-theme-toggle]").first().click();
    await expect(html).not.toHaveAttribute("data-theme", before ?? "");
  });
});

test.describe("mobile sidebar", () => {
  test.use({ viewport: { height: 800, width: 480 } });

  test("opens and closes the drawer", async ({ page }) => {
    await page.goto("/docs");
    const html = page.locator("html");
    await page.locator("[data-blume-nav-toggle]").first().click();
    await expect(html).toHaveAttribute("data-blume-nav-open", "");
    await expect(html).toHaveCSS("overflow", "hidden");

    // Search and the drawer independently own the page lock. When resizing
    // closes the drawer, search must keep the page locked until it also closes.
    await page.keyboard.press("Control+k");
    await expect(page.locator("[data-blume-search-dialog]")).toBeVisible();
    await page.setViewportSize({ height: 800, width: 1280 });
    await expect(html).not.toHaveAttribute("data-blume-nav-open", "");
    await expect(html).toHaveCSS("overflow", "hidden");
    await page.keyboard.press("Escape");
    await expect(html).toHaveCSS("overflow", "visible");
  });
});

test.describe("search", () => {
  test("opens the search dialog and accepts a query", async ({ page }) => {
    await page.goto("/docs");
    await page.evaluate(() =>
      window.scrollTo({ behavior: "instant", top: 300 })
    );
    // Playwright's `click` scrolls the sticky header button into view first,
    // which resets the document to the top and would mask the lock. Dispatch
    // the click instead so the scroll position survives the open.
    await page.locator("button[data-blume-search-open]").dispatchEvent("click");
    const dialog = page.locator("[data-blume-search-dialog]");
    await expect(dialog).toBeVisible();
    await expect(page.locator("html")).toHaveCSS("overflow", "hidden");
    await page.mouse.wheel(0, 500);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
    await page.locator("[data-blume-search-input]").fill("quickstart");
    await expect(dialog).toContainText(/quickstart/iu);
    // Chrome's search input consumes the first Escape to clear the query, so
    // the dialog (and the lock) only release on the second.
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-blume-search-input]")).toHaveValue("");
    await expect(page.locator("html")).toHaveCSS("overflow", "hidden");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("html")).toHaveCSS("overflow", "visible");
  });
});

test.describe("content components", () => {
  test("code blocks expose a copy button", async ({ page }) => {
    await page.goto("/docs/quickstart");
    const copy = page.locator("[data-blume-copy]").first();
    await expect(copy).toBeVisible();
    await copy.click();
  });

  test("tabs switch panels", async ({ page }) => {
    await page.goto("/docs/content/components");
    const tabs = page.locator("blume-tabs").first();
    await expect(tabs).toBeAttached();
  });

  test("example previews size their panes from the frame's report", async ({
    page,
  }) => {
    await page.goto("/docs/content/components");
    const frame = page.locator("iframe[data-blume-example-frame]").first();
    // Lazy-loaded: the frame only fetches once it nears the viewport.
    await frame.scrollIntoViewIfNeeded();
    // The docs page stamps the frame when its height report arrives, so this
    // proves the whole loop — frame observer → postMessage → listener —
    // rather than just the markup.
    await expect(frame).toHaveAttribute("data-blume-reported-height", /^\d+$/u);

    // Read the report and the panel heights in one round trip: the frame's
    // observer can re-report between two separate reads and split them.
    const { heights, reported } = await frame.evaluate((element) => ({
      heights: Array.from(
        element
          .closest("blume-tabs")
          ?.querySelectorAll<HTMLElement>("[data-blume-tab-panel]") ?? [],
        (panel) => panel.style.height
      ),
      reported: Number(element.dataset.blumeReportedHeight),
    }));

    // The script floors the report at `EXAMPLE_PANE_MIN_PX` (288px, see
    // `example-pane.ts`) and writes the result to both panels — so the height
    // must be the clamped report, not merely a pair of equal SSR estimates.
    const EXAMPLE_PANE_MIN_PX = 288;
    expect(heights).toEqual([
      `${Math.max(EXAMPLE_PANE_MIN_PX, reported)}px`,
      `${Math.max(EXAMPLE_PANE_MIN_PX, reported)}px`,
    ]);
  });
});

test.describe("custom pages", () => {
  test("the landing page renders with the shared chrome", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("header").first()).toBeVisible();
  });
});

// Connect to MCP in the rail, where its menu floats.
const mcpDropdown = (page: Page) =>
  page
    .locator("[data-blume-toc] [data-blume-page-actions] details")
    .filter({ has: page.locator("[data-mcp-copy-url]") });

// Every edge of the menu is hit-testable. Where the rail clips it, the probe
// hits what's behind it instead: the article, the header, or nothing.
const showsInFull = (menu: Locator) =>
  menu.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;

    const edges: [number, number][] = [
      [box.left + 2, y],
      [box.right - 2, y],
      [x, box.top + 2],
      [x, box.bottom - 2],
    ];

    return edges.every(([px, py]) =>
      element.contains(document.elementFromPoint(px, py))
    );
  });

test.describe("dropdowns", () => {
  test("page actions close on an outside click and on Escape", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");
    // In the rail at this width (below it, the block moves into "On this page").
    const actions = page.locator("[data-blume-toc] [data-blume-page-actions]");
    const dropdown = actions.locator("details").first();
    const open = actions.locator("details[open]");

    await dropdown.locator("summary").click();
    await expect(open).toHaveCount(1);
    await page.locator("#blume-content h1").click();
    await expect(open).toHaveCount(0);

    // Focus moves into the panel first, so the assertion below proves Escape
    // restored it rather than just observing the click that opened the menu.
    await dropdown.locator("summary").click();
    await expect(open).toHaveCount(1);

    const menuItem = dropdown
      .locator("[data-blume-menu] :is(a, button)")
      .first();

    await menuItem.focus();
    await expect(menuItem).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(open).toHaveCount(0);
    await expect(dropdown.locator("summary")).toBeFocused();
  });

  test("page actions close when keyboard focus leaves the panel", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");
    // In the rail at this width (below it, the block moves into "On this page").
    const actions = page.locator("[data-blume-toc] [data-blume-page-actions]");
    const dropdown = actions.locator("details").first();
    const open = actions.locator("details[open]");

    await dropdown.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(open).toHaveCount(1);

    // From the last item, one more Tab leaves the panel out its far side.
    const lastItem = dropdown
      .locator("[data-blume-menu] :is(a, button)")
      .last();

    await lastItem.focus();
    await expect(lastItem).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(open).toHaveCount(0);
  });

  for (const dir of ["ltr", "rtl"]) {
    test(`a page actions menu with longer labels shows in full (${dir})`, async ({
      page,
    }) => {
      await page.goto("/docs/quickstart");
      await page.evaluate((value) => {
        document.documentElement.setAttribute("dir", value);
      }, dir);
      const dropdown = mcpDropdown(page);
      const menu = dropdown.locator("[data-blume-menu]");
      const label = menu.locator("[data-mcp-url-label]");
      // Longer than the rail has room for, with a word too long for one line.
      await label.evaluate((element) => {
        element.textContent =
          "Kopiera io.github.modelcontextprotocol.servers-URL";
      });
      await dropdown.locator("summary").click();
      await expect.poll(() => showsInFull(menu)).toBe(true);
      // The label wraps inside it rather than running past its edge, and its
      // icon stays beside the first line.
      expect(
        await label.evaluate((element) => {
          const box = element.getBoundingClientRect();
          // One line tall, so it's centered on the label's first line.
          const icon = element.previousElementSibling?.getBoundingClientRect();

          return {
            fits: element.scrollWidth <= element.clientWidth,
            iconOnFirstLine:
              icon !== undefined && Math.abs(icon.top - box.top) < 0.5,
            wraps: icon !== undefined && box.height > icon.height * 1.5,
          };
        })
      ).toStrictEqual({ fits: true, iconOnFirstLine: true, wraps: true });
    });
  }

  test("Connect to MCP shows in full with Portuguese labels", async ({
    page,
  }) => {
    // Its translated labels are longer than the English ones the rail fits.
    await page.goto("/pt/docs/quickstart");
    const dropdown = mcpDropdown(page);
    const menu = dropdown.locator("[data-blume-menu]");
    await dropdown.locator("summary").click();
    await expect.poll(() => showsInFull(menu)).toBe(true);
    expect(
      await menu.evaluate((element) =>
        [...element.querySelectorAll(".flex-1")].every(
          (label) => label.scrollWidth <= label.clientWidth
        )
      )
    ).toBe(true);
  });

  test("a page actions menu opens upward only into the rail's room", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");
    const dropdown = mcpDropdown(page);
    const menu = dropdown.locator("[data-blume-menu]");
    const summary = dropdown.locator("summary");

    const { railBottom, railTop, triggerBottom, triggerTop } =
      await summary.evaluate((element) => {
        const rail = element
          .closest("[data-blume-toc]")
          ?.getBoundingClientRect();

        const trigger = element.getBoundingClientRect();

        return {
          railBottom: rail?.bottom ?? 0,
          railTop: rail?.top ?? 0,
          triggerBottom: trigger.bottom,
          triggerTop: trigger.top,
        };
      });

    const open = async (height: number) => {
      await menu.evaluate((element, value) => {
        element.style.minHeight = `${value}px`;
      }, height);
      // Too tall to open downward in either case.
      expect(triggerBottom + height).toBeGreaterThan(railBottom);
      await summary.click();
    };

    // Room for it above the trigger, under the header: it opens upward.
    await open(triggerTop - railTop - 48);
    await expect(menu).toHaveClass(/\bbottom-full\b/u);
    await expect.poll(() => showsInFull(menu)).toBe(true);
    await summary.click();

    // Room above only by the viewport's top, behind the header, where the rail
    // clips it: it opens downward, into the rail's scroll.
    await open(triggerTop - railTop / 2 - 8);
    await expect(menu).toHaveClass(/\btop-full\b/u);
  });

  test("page actions move into the On this page dropdown below 1,280px", async ({
    page,
  }) => {
    await page.setViewportSize({ height: 800, width: 480 });
    await page.goto("/docs/quickstart");
    // The page renders the block once, and below the rail's breakpoint the
    // script moves it into the dropdown's mount.
    const actions = page.locator("[data-blume-page-actions]");
    await expect(actions).toHaveCount(1);
    await expect(
      page.locator("[data-blume-page-actions-mount] [data-blume-page-actions]")
    ).toHaveCount(1);
    await page.locator("#blume-content > details > summary").click();
    await expect(actions.locator("[data-blume-scroll-top]")).toBeHidden();

    // Its groups expand in place, one at a time, and stay open on an outside
    // press.
    const groups = actions.locator("details");
    const open = actions.locator("details[open]");
    await groups.first().locator("summary").click();
    await groups.nth(1).locator("summary").click();
    await expect(open).toHaveCount(1);
    await expect(groups.nth(1)).toHaveAttribute("open");
    await page.locator("#blume-content h1").click();
    await expect(open).toHaveCount(1);

    // Back at the rail's width, it is the rail's floating dropdowns again.
    await page.setViewportSize({ height: 800, width: 1280 });
    await expect(
      page.locator("[data-blume-toc] [data-blume-page-actions]")
    ).toHaveCount(1);
    await expect(open).toHaveCount(0);
    await expect(groups.first()).toHaveAttribute("data-blume-dropdown", "");
  });

  test("the header language switcher closes on an outside click", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");

    const switcher = page
      .locator("header details[data-blume-dropdown]")
      .first();

    await switcher.locator("summary").click();
    await expect(switcher).toHaveAttribute("open");
    await page.locator("#blume-content h1").click();
    await expect(switcher).not.toHaveAttribute("open");
  });

  test("Open in chat keeps the provider links with only an external-link icon", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");
    const links = page.locator("[data-blume-toc] a[data-open-in]");

    const labels = [
      "Open in v0",
      "Open in ChatGPT",
      "Open in Claude",
      "Open in T3 Chat",
      "Open in Scira",
      "Open in Cursor",
    ];

    await expect(links).toHaveText(labels);
    await expect(links.locator("img")).toHaveCount(0);
    // Scira used to inline its SVG directly, bypassing the asset directory.
    await expect(links.locator("svg")).toHaveCount(labels.length);
    await expect(
      links.locator('use[href="#blume-i-external-link"]')
    ).toHaveCount(labels.length);
    await expect(links.and(page.locator('[href^="https://"]'))).toHaveCount(
      labels.length
    );
  });

  test("Connect to MCP lists every built-in client by default", async ({
    page,
  }) => {
    await page.goto("/docs/quickstart");

    const menu = page
      .locator("[data-blume-toc] [data-blume-page-actions] details")
      .filter({ has: page.locator("[data-mcp-copy-url]") })
      .locator("[data-blume-menu]");

    // The commands to copy, a rule, then the install links.
    expect(
      await menu.evaluate((element) =>
        [...element.children].map(
          (row) =>
            row
              .getAttributeNames()
              .find((name) => name.startsWith("data-mcp-")) ?? row.localName
        )
      )
    ).toStrictEqual([
      "data-mcp-copy-url",
      "data-mcp-copy-claude",
      "data-mcp-copy-codex",
      "hr",
      "data-mcp-cursor",
      "data-mcp-vscode",
    ]);
    await expect(menu.locator("img")).toHaveCount(0);
    await expect(menu.locator('use[href="#blume-i-terminal"]')).toHaveCount(2);
    await expect(menu.locator('use[href="#blume-i-code-xml"]')).toHaveCount(2);
    await expect(menu.locator("[data-mcp-cursor]")).toHaveAttribute(
      "href",
      /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/u
    );
    await expect(menu.locator("[data-mcp-vscode]")).toHaveAttribute(
      "href",
      /^vscode:mcp\/install\?/u
    );
  });
});
