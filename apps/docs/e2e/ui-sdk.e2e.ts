import { AxeBuilder } from "@axe-core/playwright";
import type { FrameLocator, Locator, Page } from "@playwright/test";

import { expect, test } from "./fixtures";

/**
 * The UI SDK React example on the components page (`examples/ui-sdk/dialog.tsx`):
 * a `@ui-sdk/react` Dialog with a Select inside, rendered in its preview frame
 * and hydrated there. It checks what hydration gives the dialog (opening,
 * keeping focus inside, handing it back) and that the frame carries UI SDK's
 * stylesheet and the theme bridge.
 */

const exampleFrame = async (page: Page): Promise<FrameLocator> => {
  await page.goto("/docs/content/components");

  const element = page.locator(
    'iframe[data-blume-example-frame][src$="/blume-examples/ui-sdk/dialog"]'
  );

  await element.scrollIntoViewIfNeeded();

  const frame = element.contentFrame();

  // `client:visible` drops `ssr` from the island once it has hydrated.
  await expect(frame.locator("astro-island")).toHaveCount(1);
  await expect(frame.locator("astro-island")).not.toHaveAttribute("ssr");

  return frame;
};

const holdsFocus = (dialog: Locator): Promise<boolean> =>
  dialog.evaluate((element) => element.contains(document.activeElement));

test("the UI SDK dialog example opens, keeps focus inside, and hands it back", async ({
  page,
}) => {
  const frame = await exampleFrame(page);
  const trigger = frame.getByRole("button", { name: "Share" });

  await trigger.click();

  const dialog = frame.getByRole("dialog", { name: "Share this page" });

  await expect(dialog).toBeVisible();
  await expect.poll(() => holdsFocus(dialog)).toBe(true);

  // More presses than the dialog has stops: focus wraps, it never leaves.
  for (let press = 0; press < 6; press += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each key press moves focus from where the last one left it
    await page.keyboard.press("Tab");
    // oxlint-disable-next-line no-await-in-loop -- checked after every press, in order
    expect(await holdsFocus(dialog)).toBe(true);
  }

  await page.keyboard.press("Shift+Tab");
  expect(await holdsFocus(dialog)).toBe(true);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("the UI SDK example frame has the default look and Blume's tokens", async ({
  page,
}) => {
  const frame = await exampleFrame(page);

  await frame.getByRole("button", { name: "Share" }).click();

  const dialog = frame.getByRole("dialog", { name: "Share this page" });

  await expect(dialog).toBeVisible();

  // `web.css` gives the content a surface; unstyled, it would be transparent.
  expect(
    await dialog.evaluate(
      (element) => getComputedStyle(element).backgroundColor
    )
  ).not.toBe("rgba(0, 0, 0, 0)");

  const tokens = await frame.locator("html").evaluate((root) => {
    const style = getComputedStyle(root);

    return {
      accent: style.getPropertyValue("--blume-accent").trim(),
      primary: style.getPropertyValue("--ui-primary").trim(),
    };
  });

  expect(tokens.primary).not.toBe("");
  expect(tokens.primary).toBe(tokens.accent);
});

// The frame read on its own: a direct open takes the stored theme, so each
// mode is checked with the dialog open.
for (const theme of ["light", "dark"]) {
  test(`the UI SDK dialog example meets AA contrast in ${theme} mode`, async ({
    page,
  }) => {
    await page.addInitScript((value) => {
      localStorage.setItem("blume-theme", value);
    }, theme);
    await page.goto("/blume-examples/ui-sdk/dialog");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("astro-island")).not.toHaveAttribute("ssr");

    await page.getByRole("button", { name: "Share" }).click();
    await expect(
      page.getByRole("dialog", { name: "Share this page" })
    ).toBeVisible();

    const results = await new AxeBuilder({ page })
      .withRules(["color-contrast"])
      .analyze();

    expect(results.violations).toEqual([]);
  });
}
