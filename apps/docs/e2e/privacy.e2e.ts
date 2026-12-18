import { expect, test } from "./fixtures";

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
