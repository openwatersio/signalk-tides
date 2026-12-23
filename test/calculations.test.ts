import { describe, expect, it } from "vitest";
import { nextHighAndLow, tideStateAt, timeToNextExtreme } from "../src/calculations.js";
import type { Extreme } from "@slackwater/engine";

const extreme = (time: string, level: number, high: boolean): Extreme => ({
  time: new Date(time),
  level,
  high,
  low: !high,
  label: high ? "High" : "Low",
});

// One semidiurnal day in Boundary Pass-ish shape
const extremes: Extreme[] = [
  extreme("2026-06-05T00:00:00Z", 3.2, true),
  extreme("2026-06-05T06:12:00Z", 0.4, false),
  extreme("2026-06-05T12:30:00Z", 3.4, true),
  extreme("2026-06-05T18:45:00Z", 0.2, false),
];

describe("tideStateAt", () => {
  it("is falling when the next extreme is a Low", () => {
    expect(tideStateAt(extremes, new Date("2026-06-05T03:00:00Z"))).toBe("falling");
  });

  it("is rising when the next extreme is a High", () => {
    expect(tideStateAt(extremes, new Date("2026-06-05T09:00:00Z"))).toBe("rising");
  });

  it("reads as the extreme's own type at the exact extreme moment", () => {
    // Intentional boundary: at the instant of low water the Low itself is
    // still "next" (time >= now), so the state reads "falling" for that tick
    // and flips to "rising" on the next one.
    expect(tideStateAt(extremes, new Date("2026-06-05T06:12:00Z"))).toBe("falling");
  });

  it("handles unsorted input", () => {
    const shuffled = [extremes[2], extremes[0], extremes[3], extremes[1]];
    expect(tideStateAt(shuffled, new Date("2026-06-05T03:00:00Z"))).toBe("falling");
  });

  it("returns null when there is no upcoming extreme", () => {
    expect(tideStateAt(extremes, new Date("2026-06-05T19:00:00Z"))).toBeNull();
    expect(tideStateAt([], new Date("2026-06-05T03:00:00Z"))).toBeNull();
  });
});

describe("timeToNextExtreme", () => {
  it("returns seconds until the next extreme", () => {
    // 03:00 -> 06:12 Low = 3h12m
    expect(timeToNextExtreme(extremes, new Date("2026-06-05T03:00:00Z"))).toBe(11520);
    // 12:00 -> 12:30 High = 30m
    expect(timeToNextExtreme(extremes, new Date("2026-06-05T12:00:00Z"))).toBe(1800);
  });

  it("returns 0 exactly at an extreme", () => {
    expect(timeToNextExtreme(extremes, new Date("2026-06-05T06:12:00Z"))).toBe(0);
  });

  it("stays above 0 until the extreme is reached (rounds up)", () => {
    // 400ms before the Low: Math.round would report 0 early
    expect(timeToNextExtreme(extremes, new Date("2026-06-05T06:11:59.600Z"))).toBe(1);
  });

  it("returns null when there is no upcoming extreme", () => {
    expect(timeToNextExtreme(extremes, new Date("2026-06-05T19:00:00Z"))).toBeNull();
    expect(timeToNextExtreme([], new Date("2026-06-05T03:00:00Z"))).toBeNull();
  });
});

describe("nextHighAndLow", () => {
  it("returns the next high and the next low", () => {
    const next = nextHighAndLow(extremes, new Date("2026-06-05T03:00:00Z"));
    expect(next.Low?.time).toEqual(new Date("2026-06-05T06:12:00Z"));
    expect(next.High?.time).toEqual(new Date("2026-06-05T12:30:00Z"));
  });

  it("finds a high and a low when the first two extremes are both lows", () => {
    // A subordinate station's separate high and low offsets can put two lows in a row
    const twoLows = [
      extreme("2026-06-05T00:37:00Z", 0.07, false),
      extreme("2026-06-05T09:43:00Z", 0.09, false),
      extreme("2026-06-05T10:45:00Z", 0.11, true),
    ];
    const next = nextHighAndLow(twoLows, new Date("2026-06-05T00:00:00Z"));
    expect(next.Low?.time).toEqual(new Date("2026-06-05T00:37:00Z"));
    expect(next.High?.time).toEqual(new Date("2026-06-05T10:45:00Z"));
  });

  it("includes an extreme at the exact moment", () => {
    const next = nextHighAndLow(extremes, new Date("2026-06-05T06:12:00Z"));
    expect(next.Low?.time).toEqual(new Date("2026-06-05T06:12:00Z"));
  });

  it("handles unsorted input", () => {
    const shuffled = [extremes[2], extremes[0], extremes[3], extremes[1]];
    const next = nextHighAndLow(shuffled, new Date("2026-06-05T03:00:00Z"));
    expect(next.Low?.time).toEqual(new Date("2026-06-05T06:12:00Z"));
    expect(next.High?.time).toEqual(new Date("2026-06-05T12:30:00Z"));
  });

  it("leaves out a kind the forecast has none of", () => {
    // Only the 18:45 low is left
    const lowOnly = nextHighAndLow(extremes, new Date("2026-06-05T13:00:00Z"));
    expect(lowOnly.Low?.time).toEqual(new Date("2026-06-05T18:45:00Z"));
    expect(lowOnly.High).toBeUndefined();

    // Only a high is left
    const highOnly = nextHighAndLow(extremes.slice(0, 3), new Date("2026-06-05T07:00:00Z"));
    expect(highOnly.High?.time).toEqual(new Date("2026-06-05T12:30:00Z"));
    expect(highOnly.Low).toBeUndefined();

    expect(nextHighAndLow(extremes, new Date("2026-06-05T19:00:00Z"))).toEqual({
      High: undefined,
      Low: undefined,
    });
  });
});
