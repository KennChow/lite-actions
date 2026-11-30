import { expect, test } from "@playwright/test";

async function loginAsSuper(page) {
  await page.clock.setFixedTime(new Date("2026-11-24T08:00:00Z"));
  const login = await page.request.post("/api/v1/auth/login", {
    data: { username: "super", secret: "browser-fixture-super-secret" },
  });
  expect(login.ok()).toBe(true);
}

test("unauthenticated visitors cannot see authenticated observe-only pools on #/cluster or #/pools", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-11-24T08:00:00Z"));
  await page.goto("/#/cluster");
  await expect(page.getByRole("button", { name: /Pool blue_pool/ })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("private_observe_blue");
  await expect(page.locator("body")).not.toContainText("192.0.2.10:10290");
  await expect(page.locator("body")).not.toContainText("192.0.2.11:10291");

  await page.goto("/#/pools");
  await expect(page.getByRole("button", { name: /blue_pool/ })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("private_observe_blue");
  await expect(page.locator("body")).not.toContainText("192.0.2.10:10290");
  await expect(page.locator("body")).not.toContainText("192.0.2.11:10291");
});

test("newly added observe-only pool renders consistent row hierarchy, styling, and controls on #/cluster", async ({ page }) => {
  await loginAsSuper(page);
  await page.goto("/#/cluster");

  const rows = page.locator(".cluster-table tbody tr");
  const standardGroupLink = rows
    .filter({ hasText: "192.0.2.1:22 设备组 0–1" })
    .locator(".resource-link");
  const observePoolRow = rows.filter({ has: page.getByRole("button", { name: "Pool private_observe_blue", exact: true }) });
  const observeIdleGroupRow = rows.filter({ has: page.getByRole("button", { name: /192\.0\.2\.10:10290 设备组 0–7/ }) });
  const observeBusyGroupRow = rows.filter({ has: page.getByRole("button", { name: /192\.0\.2\.11:10291 设备组 0–7/ }) });

  await expect(observePoolRow).toHaveCount(1);
  await expect(observeIdleGroupRow).toHaveCount(1);
  await expect(observeBusyGroupRow).toHaveCount(1);

  // Must match standard multi-group / single-group pool structure: no extra intermediate .node-link rows for nodes with groups.
  await expect(rows.locator(".resource-link.node-link").filter({ hasText: "192.0.2.10:10290" })).toHaveCount(0);
  await expect(rows.locator(".resource-link.node-link").filter({ hasText: "192.0.2.11:10291" })).toHaveCount(0);
  await expect(rows.filter({ hasText: /8 卡 · 1 组/ })).toHaveCount(0);

  // Verify Pool row & group row geometry, typography, capacity text, and badges match the standard pool above.
  await expect(observePoolRow.locator("td").nth(2)).toHaveText("2 节点 · 16 卡");
  await expect(observeIdleGroupRow.locator("td").nth(2)).toHaveText("8 卡");
  await expect(observeBusyGroupRow.locator("td").nth(2)).toHaveText("8 卡");

  const standardBox = await standardGroupLink.boundingBox();
  const observeGroupLink = observeIdleGroupRow.locator(".resource-link");
  const observeBox = await observeGroupLink.boundingBox();
  expect(standardBox).not.toBeNull();
  expect(observeBox).not.toBeNull();
  expect(Math.abs(observeBox.x - standardBox.x)).toBeLessThanOrEqual(1);

  await expect(standardGroupLink).toHaveClass(/group-link/);
  await expect(observeGroupLink).toHaveClass(/group-link/);
  const standardWeight = await standardGroupLink.evaluate((el) => getComputedStyle(el).fontWeight);
  const observeWeight = await observeGroupLink.evaluate((el) => getComputedStyle(el).fontWeight);
  expect(observeWeight).toBe(standardWeight);

  for (const row of [observePoolRow, observeIdleGroupRow, observeBusyGroupRow]) {
    await expect(row.locator(".resource-status")).toContainText("仅观测");
    await expect(row).toContainText("qrun 超时: 当前生效 30min（日 30m / 夜 22:00-8:00 120m）");
    await expect(row.getByRole("button", { name: "配置超时" })).toBeVisible();
  }

  // Verify Pool-level and Node-level QrunPolicyDialog scopes.
  await observePoolRow.getByRole("button", { name: "配置超时" }).click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toContainText("Blue / private_observe_blue（Pool 默认策略）");
  await dialog.getByRole("button", { name: "返回" }).click();

  await observeIdleGroupRow.getByRole("button", { name: "配置超时" }).click();
  await expect(dialog).toContainText("Blue / private_observe_blue · 192.0.2.10:10290");
  await dialog.getByRole("button", { name: "返回" }).click();

  // Clicking the group opens #cluster-detail with mixed-card occupancy and the 8-card NPU 0-7 table.
  await observeBusyGroupRow.locator(".resource-link").click();
  const detail = page.locator("#cluster-detail");
  await expect(detail.getByRole("heading", { name: "192.0.2.11:10291 · 设备组 0–7" })).toBeVisible();
  await expect(detail).toContainText("alice · root-workspace");
  await expect(detail).toContainText("bob · vllm-dev");
  await expect(detail).toContainText("实时各卡占用");
  for (let i = 0; i < 8; i += 1) {
    await expect(detail).toContainText(`NPU ${i}`);
  }
});

test("newly added observe-only pool renders consistently on #/pools with dominant bar and 8-card detail", async ({ page }) => {
  await loginAsSuper(page);
  await page.goto("/#/pools");

  const standardLeaf = page.locator(".tree-leaf").filter({ hasText: "192.0.2.1:22 设备组 0–1" });
  const observeLeaf = page.locator(".tree-leaf").filter({ hasText: "192.0.2.11:10291 设备组 0–7" });
  await expect(standardLeaf).toBeVisible();
  await expect(observeLeaf).toBeVisible();

  const stdLeafBox = await standardLeaf.boundingBox();
  const obsLeafBox = await observeLeaf.boundingBox();
  expect(Math.abs(obsLeafBox.x - stdLeafBox.x)).toBeLessThanOrEqual(1);

  const bar = page.locator(".occupancy-history").filter({ hasText: "alice · root-workspace (4卡) +1" });
  await expect(bar).toBeVisible();
  await bar.click();

  const detail = page.locator("#timeline-detail");
  await expect(detail.getByRole("heading", { name: "192.0.2.11:10291 · 设备组 0–7" })).toBeVisible();
  const cardsTable = detail.locator("table").filter({ hasText: "NPU 0" });
  await expect(cardsTable.locator("tr", { hasText: "NPU 0" })).toContainText("alice");
  await expect(cardsTable.locator("tr", { hasText: "NPU 3" })).toContainText("alice");
  await expect(cardsTable.locator("tr", { hasText: "NPU 4" })).toContainText("bob");
  await expect(cardsTable.locator("tr", { hasText: "NPU 5" })).toContainText("bob");
  await expect(cardsTable.locator("tr", { hasText: "NPU 6" })).toContainText("空闲");
  await expect(cardsTable.locator("tr", { hasText: "NPU 7" })).toContainText("空闲");
});
