import { expect, it } from "vitest";
import { setCapped } from "../src/utils/capped";

it("oublie les plus anciennes entrées au-delà du plafond, et garde celle qu'on vient de reposer", () => {
  const cache = new Map<string, number>();
  setCapped(cache, "a", 1, 2);
  setCapped(cache, "b", 2, 2);
  setCapped(cache, "a", 3, 2); // reposée : « b » devient la plus ancienne
  setCapped(cache, "c", 4, 2);
  expect([...cache]).toEqual([["a", 3], ["c", 4]]);
});
