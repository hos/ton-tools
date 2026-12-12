import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { RequestPacer } from "../src/pacer.ts";

afterEach(() => {
  setSystemTime();
});

describe("RequestPacer", () => {
  test("rejects a rate that is not positive", () => {
    for (const rps of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new RequestPacer(rps)).toThrow(RangeError);
    }
  });

  test("spaces requests made at once 1000 / rps ms apart", async () => {
    const pacer = new RequestPacer(50);
    const startedAt = Date.now();
    const starts: number[] = [];
    // Twenty requests at once: they start 20 ms apart.
    await Promise.all(
      Array.from({ length: 20 }, () => pacer.take().then(() => starts.push(Date.now()))),
    );
    expect(starts.at(-1)! - startedAt).toBeGreaterThanOrEqual(19 * 20 - 5);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(18);
    }
  });

  test("an idle pacer does not delay the next request", async () => {
    const pacer = new RequestPacer(1);
    await pacer.take();
    setSystemTime(new Date(Date.now() + 5_000));
    const startedAt = performance.now();
    await pacer.take();
    expect(performance.now() - startedAt).toBeLessThan(20);
  });
});
