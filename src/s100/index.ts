/*
 * SPIKE: the opt-in S-111 current output. Not for merge as is.
 *
 * - Announces the `tidalCurrentsS100` PropertyValue (the in-process route from
 *   marcelrv/signalk-tidal-currents#19). Nothing consumes it yet.
 * - With an exchange set directory, also writes an S-100 exchange set there
 *   (a folder under the charts provider's chart path) and refreshes it.
 */
import type { ServerAPI } from "@signalk/server-api";
import { buildS111 } from "./currents.js";
import type { S100Bbox } from "./currents.js";
import { writeExchangeSet } from "./exchange-set.js";
import { S100_API_PROPERTY, createS100Api } from "./handle.js";

export interface CurrentsS100Config {
  enabled?: boolean;
  /** A folder under the charts provider's chart path, for example `<chart path>/slackwater-currents`. */
  exchangeSetDirectory?: string;
}

const WORLD: S100Bbox = { west: -180, south: -90, east: 180, north: 90 };
const WINDOW_DAYS = 7;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const MAX_SKIPPED_SHARE = 0.01;

export function startCurrentsS100(app: ServerAPI, config: CurrentsS100Config | undefined): () => void {
  if (config?.enabled !== true) return () => {};
  const rawDirectory = config.exchangeSetDirectory;
  if (rawDirectory !== undefined && typeof rawDirectory !== "string") {
    app.error("S-111 currents: the exchange set folder must be text; writing no exchange set");
  }
  const directory = typeof rawDirectory === "string" ? rawDirectory.trim() : "";
  let running = true;
  let timer: ReturnType<typeof setInterval> | undefined;

  // The server keeps every value a plugin emits (up to 1,000 for all plugins), so
  // each start leaves one more handle behind; the earlier ones answer 503.
  try {
    app.emitPropertyValue(S100_API_PROPERTY, createS100Api(() => running));
  } catch (e) {
    app.error(`Could not announce ${S100_API_PROPERTY}: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (directory) {
    let writing: Promise<void> | undefined;
    const write = () => {
      // A build takes seconds; skip a tick rather than overlap one
      writing ??= (async () => {
        try {
          const start = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
          const end = new Date(start.getTime() + WINDOW_DAYS * 24 * 3_600_000);
          const result = await buildS111(WORLD, { start: start.toISOString(), end: end.toISOString(), step: "PT30M" });
          if (!running) return;
          // A few failed stations are logged; a set that lost many is not allowed to replace a complete one
          if (result.skipped.length > MAX_SKIPPED_SHARE * (result.stations + result.skipped.length)) {
            throw new Error(`${result.skipped.length} of ${result.stations + result.skipped.length} stations could not be predicted; not replacing the exchange set`);
          }
          writeExchangeSet(directory, [{ result, bbox: [WORLD.west, WORLD.south, WORLD.east, WORLD.north] }]);
          app.debug(`Wrote S-111 exchange set: ${result.stations} stations, ${result.steps} steps, ${result.bytes.length} bytes`);
          if (result.skipped.length > 0) app.error(`S-111 exchange set left out ${result.skipped.length} stations that could not be predicted`);
        } catch (e) {
          app.error(`Could not write the S-111 exchange set: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          writing = undefined;
        }
      })();
    };
    write();
    timer = setInterval(write, REFRESH_MS);
  }

  return () => {
    running = false;
    if (timer) clearInterval(timer);
  };
}
