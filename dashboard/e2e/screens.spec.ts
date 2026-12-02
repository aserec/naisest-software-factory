import { expect, test } from "@playwright/test";
import { APPROVE_RUN, BLOCKED_RUN, COOKIE, MR_URL, RUN, sessionToken } from "./seed";

test("open the board, a run, and the prepare-patch step in the side panel", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Board", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "demo" }).first().click();
  await expect(page).toHaveURL(/\/boards\/demo$/);
  await expect(page.getByRole("heading", { name: /in progress/i })).toBeVisible();
  await page.getByRole("link", { name: "Fix login" }).click();

  await expect(page).toHaveURL(new RegExp(`/runs/${RUN}$`));
  const lane = page.getByRole("button", { name: /Implement/ });
  await expect(lane).toBeVisible();
  await expect(page.getByRole("dialog")).toBeHidden();
  await lane.click();
  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(/\?step=/);
  await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
  await expect(panel.getByText("Fix the login bug")).toBeVisible();
  await expect(panel.locator("summary", { hasText: "Edit" })).toBeVisible();
  await expect(panel.getByText("log line from the stub")).toBeVisible();
  // From 1024px the page moves aside: the title row, the figures and the steps all end left of the panel.
  await page.waitForTimeout(400); // the 300ms slide and padding transition
  const edge = (await panel.boundingBox())!.x;
  for (const box of [page.getByRole("heading", { level: 1 }), page.getByText("Risk", { exact: true }), page.getByRole("button", { name: /Implement/ }), page.locator("main p").first(), page.getByRole("button", { name: "Stop" })])
    expect(await box.evaluate((e) => e.getBoundingClientRect().right)).toBeLessThanOrEqual(edge);
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
  await expect(lane).toBeFocused();
});

test("a run that needs approval links its merge request and shows both risks; a running one has no link", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.goto(`/runs/${APPROVE_RUN}`);
  await expect(page.getByRole("link", { name: "Open PR" })).toHaveAttribute("href", MR_URL);
  await expect(page.getByText("Triage risk medium")).toBeVisible();
  await expect(page.getByText("Merge risk 6/10, limit 4")).toBeVisible();
  await expect(page.getByText("Waits for you because")).toBeVisible();
  await expect(page.getByText("Merge risk 6 is above the limit of 4")).toBeVisible();
  await page.goto(`/runs/${RUN}`);
  await expect(page.getByRole("heading", { name: "Fix login" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open PR" })).toHaveCount(0);
});

test("a blocked run says why at the top", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.goto(`/runs/${BLOCKED_RUN}`);
  await expect(page.getByRole("heading", { name: "Blocked because" })).toBeVisible();
  await expect(page.getByText("Code review did not pass after 5 rounds.", { exact: true })).toBeVisible();
  await expect(page.getByText("Open findings")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("blocked-run.png") });
});

test("the top bar shows the plan's 5-hour and 7-day usage, and its tooltip the reset times", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.goto("/");
  const badge = page.getByLabel("Claude usage: 72% of 5 hours, 15% of 7 days");
  await expect(badge).toBeVisible();
  await badge.focus();
  await expect(page.getByRole("tooltip")).toContainText("5-hour window resets");
  await page.locator("header").screenshot({ path: test.info().outputPath("usage-badge.png") });
});

test("a page without a session goes to sign-in, an API route answers 401", async ({ page, request }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/);
  expect((await request.get("/api/events?run=x")).status()).toBe(401);
});

test("a card with no run on this factory opens nothing; only its Open issue button opens the issue", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await context.route("http://localhost/g/**", (r) => r.fulfill({ body: "the issue" })); // the stub tracker's issue page
  await page.goto("/boards/demo");
  const card = page.locator("li", { hasText: "Ready with no run" });
  const box = (await card.boundingBox())!;
  const opened: string[] = [];
  context.on("page", (p) => opened.push(p.url()));
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 8); // the card's last line, away from the buttons
  await page.mouse.click(box.x + 40, box.y + box.height / 2); // the title
  await page.waitForTimeout(1000);
  expect(opened).toEqual([]);
  await expect(page).toHaveURL(/\/boards\/demo$/);
  const tab = context.waitForEvent("page");
  await card.getByRole("link", { name: "Open issue" }).click();
  await expect.poll(async () => (await tab).url()).toBe("http://localhost/g/demo/-/issues/9");
});

test("the account menu opens Preferences, a saved theme and range hold after a reload, and Sign out ends the session", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.goto("/");
  await page.locator("header button[aria-haspopup=menu]").click();
  await page.getByRole("menuitem", { name: "Preferences" }).click();
  await expect(page.getByRole("heading", { name: "Preferences" })).toBeVisible();
  await page.getByLabel("Theme", { exact: true }).selectOption("dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByLabel("Default range").selectOption("30d");
  await expect.poll(async () => (await (await page.request.get("/api/preferences")).json()).prefs.insightsRange).toBe("30d");
  await page.reload();
  await expect(page.getByLabel("Theme", { exact: true })).toHaveValue("dark");
  await page.goto("/insights");
  await expect(page.locator("#range")).toHaveValue("30d");
  await page.locator("header button[aria-haspopup=menu]").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in/);
});

// The e2e session's sign-in may not act, so the save is refused; route.test.ts covers a save that goes through.
test("the Settings page opens from the menu with each target's form, and a refused save shows the server's reason", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.goto("/insights");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  const demo = page.getByRole("tabpanel", { name: "demo" });
  await expect(demo.getByLabel("Most rounds of implement and fix")).toHaveValue("10");
  await expect(demo.getByLabel("Reviewer model")).toContainText("From router.yml (claude-opus-5-5, xhigh)");
  await demo.getByLabel("Author model").selectOption("claude-sonnet-5-5");
  await expect(demo.getByLabel("Author model effort")).toHaveValue("medium");
  await demo.getByLabel("Most rounds of implement and fix").fill("3");
  await demo.getByRole("button", { name: "Save" }).click();
  await expect(demo.getByRole("alert")).toContainText("Could not save the settings for demo. This sign-in is off.");
});

test("from md up only the sheet scrolls: the nav and the top bar stay put", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.setViewportSize({ width: 1280, height: 400 });
  await page.goto("/insights");
  const sheet = page.locator("aside ~ div").first();
  await expect.poll(() => sheet.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  await sheet.evaluate((e) => (e.scrollTop = 300));
  expect(await sheet.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.scrollingElement!.scrollHeight)).toBeLessThanOrEqual(400);
  expect((await page.getByRole("navigation", { name: "Main" }).boundingBox())!.y).toBeLessThan(100);
  // The run page's step rows hold absolute sr-only text and bars; they must not make the window scroll.
  await page.goto(`/runs/${RUN}`);
  await expect(page.getByRole("button", { name: /Implement/ })).toBeVisible();
  expect(await page.evaluate(() => document.scrollingElement!.scrollHeight)).toBeLessThanOrEqual(400);
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(1280);
});

test("on a tab screen only the tab content scrolls: the title and the tab list stay put", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: COOKIE, value: await sessionToken(), url: baseURL! }]);
  await page.setViewportSize({ width: 1280, height: 400 });
  for (const url of ["/boards/demo", "/settings"]) {
    await page.goto(url);
    const tabs = page.getByRole("tablist");
    const body = page.locator("[data-scroll]:visible");
    await expect.poll(() => body.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
    const y = (await tabs.boundingBox())!.y;
    await body.evaluate((e) => (e.scrollTop = 300));
    expect(await body.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
    expect(await page.locator("[data-sheet]").evaluate((e) => e.scrollTop)).toBe(0);
    expect((await tabs.boundingBox())!.y).toBeCloseTo(y, -1); // within 5px: the 6px entrance slide may still run
    await page.screenshot({ path: `${process.env.SHOTS ?? "test-results"}/${url.split("/").pop()}.png` });
  }
});
