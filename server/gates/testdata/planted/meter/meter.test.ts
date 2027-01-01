// Clean: the clock is mocked.
import { test } from "node:test";
test("a day passes", (t) => {
  t.mock.timers.enable();
  setTimeout(() => {}, 1000);
  t.mock.timers.tick(1000);
});
