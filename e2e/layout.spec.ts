import { expect, test, type Page } from "@playwright/test";

import { openStudio, solidPng, IMAGES_URL, GREEN_CSS, STROKE, drawWithMouse } from "./helpers";

const VIEWPORTS = [
  { name: "phone upright", width: 390, height: 844 },
  { name: "phone sideways", width: 844, height: 390 },
  { name: "small phone", width: 360, height: 640 },
] as const;

/** Every visible control is fully on screen, big enough for a finger, and clear of the others. */
async function checkControls(page: Page) {
  const problems = await page.evaluate(() => {
    const found: string[] = [];
    const describe = (element: Element) =>
      element.getAttribute("aria-label") ?? element.textContent?.trim() ?? element.tagName;
    const controls = [...document.querySelectorAll("button, input, select")].filter((element) => {
      // The color flower is closed. Its petals sit folded behind the swatch, out of reach.
      if (element.closest(".bcp-container") !== null) return false;
      const { width, height } = element.getBoundingClientRect();
      if (width === 0 || height === 0 || getComputedStyle(element).visibility === "hidden") {
        return false;
      }
      // A long panel scrolls, and what is scrolled out of it is out of the way.
      const panel = element.closest(".panel")?.getBoundingClientRect();
      const { top, bottom } = element.getBoundingClientRect();
      return panel === undefined || (top < panel.bottom && bottom > panel.top);
    });
    const rects = controls.map((element) => {
      // Only the part inside a scrolling panel can be seen or touched.
      const rect = element.getBoundingClientRect();
      const panel = element.closest(".panel")?.getBoundingClientRect();
      if (panel === undefined) return { element, rect };
      const top = Math.max(rect.top, panel.top);
      const bottom = Math.min(rect.bottom, panel.bottom);
      return {
        element,
        rect: new DOMRect(rect.x, top, rect.width, Math.max(0, bottom - top)),
        clipped: bottom - top < rect.height,
      };
    });
    for (const [index, { element, rect, clipped }] of rects.entries()) {
      if (
        rect.left < 0 ||
        rect.top < 0 ||
        rect.right > innerWidth + 0.5 ||
        rect.bottom > innerHeight + 0.5
      ) {
        found.push(`${describe(element)} is off screen`);
      }
      if (!clipped && element.tagName === "BUTTON" && (rect.width < 40 || rect.height < 40)) {
        found.push(`${describe(element)} is too small`);
      }
      for (const other of rects.slice(index + 1)) {
        const overlap =
          Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left) > 1 &&
          Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top) > 1;
        if (overlap) found.push(`${describe(element)} overlaps ${describe(other.element)}`);
      }
    }
    return found;
  });
  expect(problems).toEqual([]);
}

for (const { name, width, height } of VIEWPORTS) {
  test.describe(name, () => {
    test.use({ viewport: { width, height } });

    test("every control is reachable, in every state", async ({ page }) => {
      await openStudio(page);
      await checkControls(page);

      const png = await solidPng(page, GREEN_CSS);
      await page.route(IMAGES_URL, (route) =>
        route.fulfill({ json: { data: [{ b64_json: png }] } }),
      );
      await drawWithMouse(page, STROKE);
      await page.getByRole("button", { name: "Suggest" }).click();
      await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
      await checkControls(page);
      await page.getByRole("button", { name: "Dismiss" }).click();

      for (const panel of ["File", "Brush", "More", "Layers", "Assist"]) {
        await page.getByRole("button", { name: panel, exact: true }).click();
        const section = page.locator(".panel");
        await expect(section).toBeVisible();
        // Panels grow in, so measure them once they have arrived.
        await section.evaluate((element) =>
          Promise.all(element.getAnimations().map(({ finished }) => finished)),
        );
        const box = await section.boundingBox();
        expect(box?.x).toBeGreaterThanOrEqual(0);
        expect(box?.y).toBeGreaterThanOrEqual(0);
        expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(height);
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
        await checkControls(page);
        await page.keyboard.press("Escape");
        await expect(section).toBeHidden();
      }

      await page.getByRole("button", { name: "Select", exact: true }).click();
      await page.getByRole("button", { name: "Select", exact: true }).click();
      const select = page.locator(".panel");
      await expect(select).toBeVisible();
      await select.evaluate((element) =>
        Promise.all(element.getAnimations().map(({ finished }) => finished)),
      );
      await checkControls(page);
      await page.keyboard.press("Escape");
      await expect(select).toBeHidden();

      await page.keyboard.press("t");
      await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
      await checkControls(page);
      await page.getByRole("button", { name: "Cancel" }).click();
    });
  });
}

test("Escape closes a panel from any control inside it", async ({ page }) => {
  await openStudio(page);
  const section = page.locator(".panel");
  await page.getByRole("button", { name: "Assist", exact: true }).click();
  await page.getByLabel("Suggest when I pause").focus();
  await page.keyboard.press("Escape");
  await expect(section).toBeHidden();

  await page.getByRole("button", { name: "Assist", exact: true }).click();
  await page.getByRole("button", { name: "Refine" }).focus();
  await page.keyboard.press("Escape");
  await expect(section).toBeHidden();
});

test("a pressed button stays readable under the pointer", async ({ page }) => {
  await openStudio(page);
  const file = page.getByRole("button", { name: "File", exact: true });
  await file.click();
  await file.hover();
  await expect(file).toHaveCSS("color", "rgb(79, 124, 255)");
  await expect(file).toHaveCSS("background-color", "rgba(79, 124, 255, 0.12)");
});
