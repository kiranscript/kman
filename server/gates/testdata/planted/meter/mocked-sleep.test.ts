import { test } from "node:test";
test("mocked", (t) => {
  t.mock.timers.enable();
  setTimeout(() => {}, 1);
});
test("real sleep", () => {
  setTimeout(() => {}, 1);
});
