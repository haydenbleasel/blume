import { estimate, prices } from "../pages/_pricing/prices";
import { expect, test } from "./fixtures";

const input = {
  answers: 0,
  editors: 8,
  mcp: false,
  narrated: 0,
  views: 10_000,
};

test("uses the lowest Mintlify plan for the requested seats and features", () => {
  for (const [editors, plan, monthly, yearly] of [
    [5, "Free", "$0", "$0"],
    [6, "Starter", "$150", "$1,800"],
    [8, "Starter", "$150", "$1,800"],
    [10, "Starter", "$150", "$1,800"],
    [11, "Pro", "$450", "$5,400"],
  ] as const) {
    const { mintlify } = estimate({ ...input, editors }, prices);
    expect(mintlify.lines[0]?.label).toBe(`${plan} plan`);
    expect(mintlify.total).toBe(monthly);
    expect(mintlify.yearly).toBe(yearly);
  }

  for (const feature of [{ answers: 1 }, { narrated: 1 }]) {
    const { mintlify } = estimate({ ...input, ...feature }, prices);
    expect(mintlify.lines[0]?.label).toBe("Pro plan");
    expect(mintlify.total).toBe("$450");
  }
});

test("the pricing sliders update the plan and annual savings", async ({
  page,
}) => {
  await page.goto("/pricing");
  const receipt = page.locator('[data-receipt="mintlify"]');
  await expect(receipt).toContainText("Pro plan");
  await page.getByRole("button", { name: "Open-source project" }).click();
  await expect(receipt).toContainText("Free plan");

  const editors = page.getByRole("slider", { name: "Editors" });
  await editors.press("ArrowRight");
  await editors.press("ArrowRight");
  await expect(editors).toHaveAttribute("aria-valuetext", "8");
  await expect(receipt).toContainText("Starter plan");
  await expect(receipt.locator("[data-total]")).toHaveText("$150");
  await expect(receipt.locator("[data-yearly]")).toHaveText("$1,800");
  await expect(page.locator("[data-difference]")).toHaveText(
    "Blume costs $1,800 less a year."
  );
  await page
    .getByRole("slider", { name: "Assistant answers a month" })
    .press("ArrowRight");
  await expect(receipt).toContainText("Pro plan");
});
