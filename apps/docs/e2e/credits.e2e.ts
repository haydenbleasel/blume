import { expect, test } from "./fixtures";

test("the site and docs link to the combined artwork credits", async ({
  page,
  request,
}) => {
  const href = "/third-party-notices.txt";

  const link = page.locator(`footer a[href="${href}"]`);
  await page.goto("/");
  await expect(link).toBeVisible();
  await page.goto("/docs");
  await expect(link).toBeVisible();

  const response = await request.get(href);
  expect(response.ok()).toBe(true);
  const credits = await response.text();
  expect(credits).toContain("Jekyll logo by the Jekyll project");
  expect(credits).toContain("github.com/jekyll/brand");
  expect(credits).toContain("Twitter and other Twemoji contributors");
  expect(credits).toContain("github.com/jdecked/twemoji");
  expect(credits).toContain("https://creativecommons.org/licenses/by/4.0/");
});
