import { expect, it } from "vitest";
import { aOrAn } from "./form.ts";

it("a or an before a type", () => {
  expect([aOrAn("Enemy"), aOrAn("Weapon"), aOrAn("item")]).toEqual(["an Enemy", "a Weapon", "an item"]);
});
