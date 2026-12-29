import type { Extreme, Station } from "@slackwater/engine";

export type TideState = "rising" | "falling";

/**
 * How far from the vessel a station may be and still stand in for its tide, unless
 * the `maxStationDistance` setting says otherwise. Past
 * this a station gives a plausible tide for other water, so the plugin publishes
 * none. Half of the CHS positions with no model have a station that predicts
 * within 28 km, and 184 of 1,057 have none within 100 km. This project's
 * definition, not a published figure.
 */
export const MAX_STATION_KM = 100;

/** The configured range in kilometers, or the default when it is unset or unusable. */
export function stationRange(configured: unknown): number {
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : MAX_STATION_KM;
}

/** Whether a location lookup found nothing in range. */
export function isNoStationNearby(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("No stations found");
}

/** Whether a lookup failed on the id, rather than on loading the database. */
export function isStationNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("Station not found");
}

// CHS stations carry identity only, and predicting from one gives a flat zero tide.
export function hasTideModel(
  station: Pick<Station, "harmonic_constituents" | "offsets">,
): boolean {
  return station.harmonic_constituents.length > 0 || station.offsets !== undefined;
}

/**
 * Trend of the tide at `time`: "rising" if the next extreme is a High,
 * "falling" if it is a Low.
 *
 * Boundary: at the instant of an extreme the extreme itself satisfies
 * `extreme.time >= time`, so it is still "next", and the state reads as that
 * extreme's own type — e.g. "falling" with timeToNextExtreme 0 at the instant
 * of low water — flipping on the following tick. Simplest consistent rule at
 * one-minute resolution.
 *
 * Returns null when the forecast has no upcoming extreme (stale data).
 */
export function tideStateAt(extremes: Extreme[], time: Date): TideState | null {
  const next = nextExtremeAt(extremes, time);
  if (!next) return null;
  return next.high ? "rising" : "falling";
}

/** First extreme at or after `time`, or undefined. Tolerates unsorted input. */
function nextExtremeAt(extremes: Extreme[], time: Date): Extreme | undefined {
  return extremes
    .slice()
    .sort((a, b) => a.time.getTime() - b.time.getTime())
    .find((extreme) => extreme.time >= time);
}

/**
 * Whole seconds (rounded up) until the next tide extreme (high or low water)
 * at `time`, or null when the forecast has no upcoming extreme. Ceiling keeps
 * the countdown > 0 until the extreme is actually reached; see tideStateAt
 * for the exactly-at-extreme boundary behaviour (this returns 0 for that tick).
 */
export function timeToNextExtreme(extremes: Extreme[], time: Date): number | null {
  const next = nextExtremeAt(extremes, time);
  if (!next) return null;
  return Math.ceil((next.time.getTime() - time.getTime()) / 1000);
}

/**
 * The next high water and the next low water at or after `time`, each
 * `undefined` when the forecast has none. A subordinate station can have two
 * lows in a row (its high and low offsets differ, so the corrected turns can
 * leave their reference order), so take each kind on its own rather than the
 * first two extremes. Tolerates unsorted input.
 */
export function nextHighAndLow(
  extremes: Extreme[],
  time: Date,
): { High?: Extreme; Low?: Extreme } {
  const upcoming = extremes
    .filter((extreme) => extreme.time >= time)
    .sort((a, b) => a.time.getTime() - b.time.getTime());
  return {
    High: upcoming.find((extreme) => extreme.high),
    Low: upcoming.find((extreme) => !extreme.high),
  };
}
