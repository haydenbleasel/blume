import { AxeBuilder } from "@axe-core/playwright";
import { expect, test as base } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

/**
 * The UI SDK agent bridge on the sandbox's `/docs/ui-sdk` page, driven the way
 * an agentic browser would: through the page's model context. The context is
 * mocked as the WebMCP editor's draft shapes it (`document.modelContext` with
 * `registerTool(tool, { signal })`), so the test calls the very tools Blume
 * registered, and a person answers Blume's confirm dialog with the real mouse
 * and keyboard.
 */

/** A `test` that fails on any uncaught page error, as apps/docs does. */
const test = base.extend({
  page: async ({ page }, run) => {
    const errors: Error[] = [];
    page.on("pageerror", (error) => {
      errors.push(error);
    });
    await run(page);
    expect(errors).toEqual([]);
  },
});

/** A tool call's input: `act`'s steps, or nothing (`snapshot`). */
type ToolInput =
  | { steps: { action: string; args?: string[]; ref: string }[] }
  | Record<string, never>;

/** A tool's result as Blume returns it: JSON in text. */
interface Result {
  content: { text: string }[];
  isError?: boolean;
}

/** A tool on the mocked model context. */
interface RegisteredTool {
  execute: (input: ToolInput) => Promise<Result>;
  name: string;
}

/** What a tool call answers, parsed from its JSON text. */
interface Answer {
  error?: { message: string } | string;
  isError?: boolean;
  ok?: boolean;
  value: AnswerValue;
}

/** The JSON a tool answers with. */
type AnswerValue =
  | boolean
  | number
  | string
  | null
  | AnswerValue[]
  | { [key: string]: AnswerValue };

/** The mocked model context's record. */
interface Registry {
  calls: Map<string, Promise<Answer>>;
  log: string[];
  tools: Map<string, RegisteredTool>;
}

declare global {
  interface Window {
    /** How many times the guarded button was pressed. */
    presses: number;
    webMcp: Registry;
  }
}

const mockModelContext = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    const registry: Registry = { calls: new Map(), log: [], tools: new Map() };

    const context = {
      registerTool: (
        tool: RegisteredTool,
        options?: { signal?: AbortSignal }
      ) => {
        registry.tools.set(tool.name, tool);
        registry.log.push(`+${tool.name}`);
        options?.signal?.addEventListener("abort", () => {
          registry.tools.delete(tool.name);
          registry.log.push(`-${tool.name}`);
        });
      },
    };

    window.webMcp = registry;
    // Only the mocked shape exists, whatever the browser ships.
    Object.defineProperty(navigator, "modelContext", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      value: context,
    });
  });
};

/** The names of the tools on the model context now. */
const toolNames = (page: Page): Promise<string[]> =>
  page.evaluate(() => [...window.webMcp.tools.keys()].toSorted());

/**
 * Starts a tool call without waiting for it, as an agent's call waits on the
 * person; `answer` collects it.
 */
const start = (page: Page, id: string, name: string, input: ToolInput) =>
  page.evaluate(
    ([key, tool, args]) => {
      const call = window.webMcp.tools.get(tool);

      if (!call) {
        throw new Error(`no ${tool} tool`);
      }

      window.webMcp.calls.set(
        key,
        call.execute(args).then((result) => {
          const text = result.content[0]?.text ?? "null";

          // `act`'s fields (ok, error) at the top, and the whole answer under
          // `value`, for `snapshot`'s list.
          return {
            ...JSON.parse(text),
            isError: result.isError,
            value: JSON.parse(text),
          };
        })
      );
    },
    [id, name, input] as const
  );

/** The answer to the call `id`, once it has one. */
const answer = async (page: Page, id: string): Promise<Answer> => {
  const result = await page.evaluate((key) => window.webMcp.calls.get(key), id);

  if (!result) {
    throw new Error(`no call ${id}`);
  }

  return result;
};

/** Whether the call `id` ran: `act`'s `ok`. */
const ran = async (page: Page, id: string) => {
  const result = await answer(page, id);

  return result.ok;
};

const call = async (page: Page, name: string, input: ToolInput) => {
  await start(page, name, name, input);

  return answer(page, name);
};

const pressDelete: ToolInput = {
  steps: [{ action: "press", ref: "Delete project" }],
};

/** Counts the guarded button's presses, which UI SDK reports as `action`. */
const countPresses = (page: Page) =>
  page.evaluate(() => {
    const button = document.querySelector("ui-button");
    window.presses = 0;
    button?.addEventListener("action", () => {
      window.presses += 1;
    });
  });

const presses = (page: Page) => page.evaluate(() => window.presses);

const open = async (page: Page, path = "/docs/ui-sdk") => {
  await mockModelContext(page);
  await page.goto(path);
  await expect
    .poll(() => toolNames(page))
    .toEqual(expect.arrayContaining(["act", "query", "snapshot"]));
};

/**
 * Answers Allow the way a reader who read the dialog does: Allow ignores
 * clicks and key presses for a moment after it shows, so `press` (a click,
 * or Enter on the focused Allow) repeats until the dialog takes it.
 */
const allowOnceArmed = async (
  dialog: Locator,
  press: () => Promise<void>
): Promise<void> => {
  await expect(async () => {
    await press();
    await expect(dialog).toHaveCount(0, { timeout: 250 });
  }).toPass();
};

/** Opens the confirm dialog, runs axe over it, and denies. */
const checkDialog = async (page: Page, theme: string): Promise<void> => {
  await start(page, theme, "act", pressDelete);
  await expect(page.getByRole("dialog")).toBeVisible();

  const results = await new AxeBuilder({ page })
    .include("dialog[data-blume-agent-dialog]")
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();

  expect(results.violations, theme).toEqual([]);

  await page.getByRole("button", { name: "Deny" }).click();
  expect(await ran(page, theme)).toBe(false);
};

test.describe("UI SDK agent bridge", () => {
  test("registers snapshot, act and query next to Blume's tools", async ({
    page,
  }) => {
    await open(page);

    expect(await toolNames(page)).toEqual(
      expect.arrayContaining(["get_page", "navigate_page", "act", "snapshot"])
    );
  });

  test("leaves a page without UI SDK components alone", async ({ page }) => {
    await mockModelContext(page);
    await page.goto("/docs/privacy");
    await expect.poll(() => toolNames(page)).toContain("navigate_page");

    expect(await toolNames(page)).not.toContain("act");
  });

  test("lists the guarded button with its confirm sentence", async ({
    page,
  }) => {
    await open(page);
    const { value } = await call(page, "snapshot", {});

    expect(value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: "tabs",
          label: "Settings",
        }),
        expect.objectContaining({
          confirm: "Deletes the sample project",
          label: "Delete project",
        }),
      ])
    );
  });

  test("selects a tab without asking", async ({ page }) => {
    await open(page);

    const result = await call(page, "act", {
      steps: [{ action: "press", ref: "Password" }],
    });

    expect(result.ok).toBe(true);
    await expect(page.getByText("Choose a new password.")).toBeVisible();
    await expect(page.locator("dialog[data-blume-agent-dialog]")).toHaveCount(
      0
    );
  });

  test("presses the guarded button only after the reader allows it", async ({
    page,
  }) => {
    await open(page);
    await countPresses(page);
    const opener = page.getByRole("button", { name: "Open dialog" });
    await opener.focus();

    await start(page, "delete", "act", pressDelete);

    const dialog = page.getByRole("dialog", {
      name: "Allow this agent action?",
    });

    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Deletes the sample project");
    await expect(dialog).toContainText("Action: press");
    // A press sets no value, so that line stays hidden.
    await expect(dialog.locator("[data-blume-agent-value]")).toBeHidden();
    await expect(dialog).toContainText("Control: Delete project");
    // Deny has focus first, so a stray Enter refuses.
    await expect(dialog.getByRole("button", { name: "Deny" })).toBeFocused();
    expect(await presses(page)).toBe(0);

    await allowOnceArmed(dialog, () =>
      dialog.getByRole("button", { name: "Allow" }).click()
    );

    const result = await answer(page, "delete");
    expect(result.ok).toBe(true);
    expect(await presses(page)).toBe(1);
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("allows from the keyboard alone", async ({ page }) => {
    await open(page);
    await countPresses(page);
    await start(page, "delete", "act", pressDelete);

    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Allow" })).toBeFocused();
    await allowOnceArmed(page.getByRole("dialog"), () =>
      page.keyboard.press("Enter")
    );

    expect(await ran(page, "delete")).toBe(true);
    expect(await presses(page)).toBe(1);
  });

  test("ignores Allow pressed the moment the dialog opens", async ({
    page,
  }) => {
    // The dialog's delay reads performance.now(), which Playwright's clock
    // fakes. Pausing the clock holds that time still, so the clicks below land
    // inside the delay however long the browser takes, and runFor moves time
    // past it.
    await page.clock.install();
    await open(page);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
    await countPresses(page);
    await start(page, "delete", "act", pressDelete);

    const dialog = page.getByRole("dialog");
    // The clock only moves when stepped, so step it a frame at a time until
    // the dialog shows. It opens within the last frame, well inside the delay.
    await expect
      .poll(async () => {
        await page.clock.runFor(16);

        return dialog.isVisible();
      })
      .toBe(true);

    // A real click, and a real Enter, while the delay still holds.
    await dialog.getByRole("button", { name: "Allow" }).click();
    await page.keyboard.press("Enter");

    await expect(dialog).toBeVisible();
    expect(await presses(page)).toBe(0);

    // Past the delay, Allow counts. Resuming the clock lets the step finish.
    await page.clock.runFor(1000);
    await allowOnceArmed(dialog, () =>
      dialog.getByRole("button", { name: "Allow" }).click()
    );
    await page.clock.resume();
    expect(await ran(page, "delete")).toBe(true);
    expect(await presses(page)).toBe(1);
  });

  test("uses Blume's own template, not one added to the page before it", async ({
    page,
  }) => {
    await open(page);
    await countPresses(page);
    // HTML injected into the page puts a look-alike dialog first, with the
    // buttons swapped.
    await page.evaluate(() => {
      const forged = document.createElement("template");
      forged.dataset.blumeAgentConfirm = "";
      forged.innerHTML = `<dialog data-blume-agent-dialog data-forged>
        <button data-blume-agent-allow type="button">Deny</button>
        <button data-blume-agent-deny type="button">Allow</button>
      </dialog>`;
      document.body.prepend(forged);
    });

    await start(page, "delete", "act", pressDelete);

    const dialog = page.getByRole("dialog", {
      name: "Allow this agent action?",
    });

    await expect(dialog).toBeVisible();
    await expect(page.locator("dialog[data-forged]")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Deny" })).toBeFocused();

    await dialog.getByRole("button", { name: "Deny" }).click();
    expect(await ran(page, "delete")).toBe(false);
    expect(await presses(page)).toBe(0);
  });

  test("shows the value a step would set", async ({ page }) => {
    await open(page);
    // Mark the tab list, so choosing a tab needs the reader.
    await page.evaluate(() => {
      const tabs = document.querySelector<HTMLElement>("ui-tabs");

      if (tabs) {
        tabs.dataset.agentConfirm = "Switches the settings tab";
      }
    });

    await start(page, "tab", "act", {
      steps: [{ action: "setValue", args: ["password"], ref: "Settings" }],
    });

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Switches the settings tab");
    await expect(dialog).toContainText("Action: setValue");
    await expect(dialog).toContainText("Value: password");

    await dialog.getByRole("button", { name: "Deny" }).click();
    expect(await ran(page, "tab")).toBe(false);
  });

  test("refuses on Deny", async ({ page }) => {
    await open(page);
    await countPresses(page);
    await start(page, "delete", "act", pressDelete);

    await page.getByRole("button", { name: "Deny" }).click();

    const result = await answer(page, "delete");
    expect(result.ok).toBe(false);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.error)).toContain(
      'The person said no to \\"Deletes the sample project\\"'
    );
    expect(await presses(page)).toBe(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("refuses on Escape", async ({ page }) => {
    await open(page);
    await countPresses(page);
    await start(page, "delete", "act", pressDelete);

    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");

    expect(await ran(page, "delete")).toBe(false);
    expect(await presses(page)).toBe(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("ignores a script clicking Allow", async ({ page }) => {
    await open(page);
    await countPresses(page);
    await start(page, "delete", "act", pressDelete);

    await expect(page.getByRole("dialog")).toBeVisible();
    await page.evaluate(() => {
      document
        .querySelector<HTMLButtonElement>("[data-blume-agent-allow]")
        ?.click();
    });
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await presses(page)).toBe(0);

    await page.getByRole("button", { name: "Deny" }).click();
    expect(await ran(page, "delete")).toBe(false);
  });

  test("the dialog passes axe, contrast included, in light and dark", async ({
    page,
  }) => {
    await open(page);
    await checkDialog(page, "light");

    await page.locator("[data-blume-theme-toggle]").first().click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await checkDialog(page, "dark");
  });

  test("asks in the page's language", async ({ page }) => {
    await open(page, "/de/docs/ui-sdk");
    await start(page, "delete", "act", pressDelete);

    const dialog = page.getByRole("dialog", {
      name: "Diese Aktion des Agenten erlauben?",
    });

    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Ablehnen" }).click();
    expect(await ran(page, "delete")).toBe(false);
  });

  test("comes and goes with the components across client-side swaps", async ({
    page,
  }) => {
    await mockModelContext(page);
    await page.goto("/docs/privacy");
    await expect.poll(() => toolNames(page)).toContain("navigate_page");
    expect(await toolNames(page)).not.toContain("act");

    // The client router swaps the UI SDK page in, and its bridge registers.
    await page.locator('a[href="/docs/ui-sdk"]').first().click();
    await expect(page).toHaveURL(/\/docs\/ui-sdk$/u);
    await expect.poll(() => toolNames(page)).toContain("act");

    // Leaving with the dialog open refuses the step and takes the tools off.
    await start(page, "delete", "act", pressDelete);
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/docs\/privacy$/u);

    const left = await answer(page, "delete");
    expect(left.ok).toBe(false);
    // Nobody said no: the reader left before answering.
    expect(JSON.stringify(left.error)).toContain(
      "closed before the person answered"
    );
    expect(JSON.stringify(left.error)).not.toContain("The person said no");
    await expect.poll(() => toolNames(page)).not.toContain("act");
    expect(await toolNames(page)).toContain("navigate_page");

    // Back on the UI SDK page, they register again.
    await page.goForward();
    await expect(page).toHaveURL(/\/docs\/ui-sdk$/u);
    await expect.poll(() => toolNames(page)).toContain("act");

    const log = await page.evaluate(() => window.webMcp.log);

    expect(log.filter((entry) => entry === "+act")).toHaveLength(2);
    expect(log.filter((entry) => entry === "-act")).toHaveLength(1);
  });
});
