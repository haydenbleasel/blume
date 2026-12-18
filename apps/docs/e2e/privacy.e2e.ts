import { expect, test } from "./fixtures";

test("accepting analytics while the search index loads does not share an earlier query", async ({
  page,
}) => {
  const index = Promise.withResolvers<undefined>();
  await page.route("**/blume-search.json*", async (route) => {
    await index.promise;
    await route.continue();
  });
  await page.goto("/docs");

  const queries = await page.evaluateHandle(() => {
    Object.assign(window, { blumeConsent: { analytics: null } });
    const seen: string[] = [];
    window.addEventListener("blume:track", (event) => {
      if (event instanceof CustomEvent && event.detail.event === "search") {
        seen.push(event.detail.props.query);
      }
    });

    return seen;
  });

  await page.keyboard.press("Control+k");
  const input = page.locator("[data-blume-search-input]");
  await input.fill("quickstart");
  await expect(page.locator("[data-blume-search-message]")).toHaveText("…");
  await page.evaluate(() => {
    Object.assign(window, { blumeConsent: { analytics: true } });
  });
  index.resolve(undefined);
  const hit = page.locator("[data-blume-search-results] a").first();
  await expect(hit).toBeVisible();

  // Closing flushes search events immediately, without waiting for the timer.
  const close = () =>
    page
      .locator("[data-blume-search-dialog]")
      .evaluate(async (dialog: HTMLDialogElement) => {
        const closed = Promise.withResolvers<Event>();
        dialog.addEventListener("close", closed.resolve, { once: true });
        dialog.close();
        await closed.promise;
      });

  await close();
  expect(await queries.jsonValue()).toEqual([]);

  await page.keyboard.press("Control+k");
  await input.fill("deployment");
  await expect(hit).toBeVisible();
  await close();
  expect(await queries.jsonValue()).toEqual(["deployment"]);
});

test("the site and docs footers lead to the same privacy policy", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Privacy", exact: true }).click();
  await expect(page).toHaveURL(/\/privacy\/?$/u);
  await expect(
    page.getByRole("heading", { name: "Privacy policy" })
  ).toBeVisible();
  await expect(page.locator("article")).toContainText("OpenAI");
  await expect(page.locator("article")).toContainText("Cloudflare");
  await expect(
    page.getByRole("link", { name: /GitHub profile/u })
  ).toHaveAttribute("href", "https://github.com/haydenbleasel");
  await page.goto("/docs");
  await expect(page.locator('footer a[href="/privacy"]')).toBeVisible();
  await page.getByRole("button", { name: "Assistant", exact: true }).click();
  await expect(
    page.getByText(/Your messages and attached code go to OpenAI/u)
  ).toBeVisible();
});
