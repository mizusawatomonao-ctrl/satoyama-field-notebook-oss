import { expect, test } from "@playwright/test";
import { createUser, login } from "./helpers";

test("default OFF hides the Home entry and closes both screen and mutation route", async ({
  page,
}) => {
  const user = await createUser("delete-disabled");
  await login(page, user.email);
  await expect(page.getByRole("link", { name: "自分のテスト記録を整理" })).toHaveCount(0);
  const result = await page.request.post("/api/test-delete", {
    data: { action: "confirm", token: "no-authority" },
  });
  expect(await result.json()).toEqual({ status: "unavailable" });
  const screen = await page.goto("/my/test-records");
  expect(screen?.status()).toBe(404);
});
