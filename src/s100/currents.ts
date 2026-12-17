/*
 * SPIKE: Slackwater current stations -> IHO S-111 (surface currents), data
 * coding format 1 (time series at stations), `astronomicalPrediction`.
 * Not for merge as is; see the pull request description.
 */
import { createHash } from "node:crypto";
import { loadStations } from "@slackwater/database";
import type { Station } from "@slackwater/database";
import { currentStationUnavailableIn, findCurrentStation } from "slackwater";

/** A box in degrees, longitudes -180..180. `west > east` runs east across +-180 (ISO 19115). */
export interface S100Bbox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export const DEFAULT_STEP_SECONDS = 1800;
/** Budget from marcelrv/signalk-tidal-currents#19: about 4M values, at most 20,000 steps per instance. */
export const BUDGET = Object.freeze({ values: 4_000_000, maxSteps: 20_000 });
/** The longest window one file may span, as in Slackwater's own current API. */
export const MAX_SPAN_DAYS = 366;
export const SOURCE_ID = "slackwater:current";
const MIN_INSTANT = Date.UTC(1970, 0, 1);
const MAX_INSTANT = Date.UTC(2200, 0, 1);
/**
 * The surface, as the contract in marcelrv/signalk-tidal-currents#19 describes
 * it: 0 m, vertical datum 3 (MSL). NOAA's bin depths are not in Slackwater's
 * station records, so no depth is known.
 */
export const DEPTH = Object.freeze({ kind: "heightOrDepth", depth: 0, verticalDatum: 3 } as const);

export class S100Error extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function validateBbox(b: S100Bbox): void {
  const ok =
    [b.west, b.south, b.east, b.north].every(Number.isFinite) &&
    b.south >= -90 && b.north <= 90 && b.south <= b.north &&
    b.west >= -180 && b.west <= 180 && b.east >= -180 && b.east <= 180;
  if (!ok) throw new S100Error(400, "bad bbox: west,south,east,north in -180..180 / -90..90");
}

/**
 * Primary-bin current stations inside the box that Slackwater can predict:
 * NOAA harmonic and subordinate stations. CHS stations come back unavailable
 * (their terms forbid redistributing predictions) and stay out.
 */
export async function currentStationsIn(b: S100Bbox): Promise<Station[]> {
  validateBbox(b);
  const db = await loadStations();
  const boxes: [number, number, number, number][] =
    b.west > b.east
      ? [[b.west, b.south, 180, b.north], [-180, b.south, b.east, b.north]]
      : [[b.west, b.south, b.east, b.north]];
  const found = new Map<string, Station>();
  for (const box of boxes) {
    for (const s of db.bbox(box)) {
      if (s.kind !== "current") continue;
      if (/@\d+$/.test(s.id)) continue; // other depth bins of a station already listed
      if (currentStationUnavailableIn(db, s)) continue;
      found.set(s.id, s);
    }
  }
  // Not localeCompare: the order sets the file's contents and its name
  return [...found.values()].sort((a, c) => (a.id < c.id ? -1 : a.id > c.id ? 1 : 0));
}

export interface S111Result {
  bytes: Uint8Array;
  /** A strong validator: a hash of the file's bytes. */
  etag: string;
  source: string;
  dataCodingFormat: 1;
  /** Names the stations, window and step, not the bytes: the same request names the same file. */
  fileName: string;
  stations: number;
  steps: number;
  /** ISO times of the first and last step. */
  begin: string;
  end: string;
  /** Stations left out because their prediction failed or came back incomplete. */
  skipped: string[];
}

export interface S111Options {
  /** ISO 8601 with a time zone, such as 2026-12-18T00:00:00Z. Snapped down to the step. */
  start?: string;
  /** Snapped down to the step. */
  end?: string;
  /** ISO 8601 duration such as PT30M. */
  step?: string;
}

function parseStep(step: string | undefined): number {
  if (step === undefined) return DEFAULT_STEP_SECONDS;
  const m = /^PT(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(step);
  const secs = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : NaN;
  if (!Number.isFinite(secs) || secs < 60 || secs > 86_400) throw new S100Error(400, `bad step ${step}`);
  return secs;
}

/** An instant with a time zone and a date that exists; `new Date` alone turns 2019-02-31 into March 3. */
function parseInstant(value: string, name: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  const bad = new S100Error(400, `bad ${name}: expected ISO 8601 with a time zone`);
  if (!m) throw bad;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day || hour > 23 || minute > 59 || Number(m[6] ?? 0) > 59) throw bad;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw bad;
  return date;
}

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");

/** Let the server's event loop breathe between stations; a full-coast build takes seconds. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function buildS111(b: S100Bbox, opts: S111Options = {}): Promise<S111Result> {
  const stepSeconds = parseStep(opts.step);
  const stepMs = stepSeconds * 1000;
  // Slackwater predicts on a grid aligned to the epoch; line the file up with it
  const alignDown = (ms: number) => Math.floor(ms / stepMs) * stepMs;
  const startMs = alignDown(opts.start !== undefined ? parseInstant(opts.start, "start").getTime() : Date.now());
  const endMs = alignDown(opts.end !== undefined ? parseInstant(opts.end, "end").getTime() : startMs + 72 * 3_600_000);
  const nSteps = Math.floor((endMs - startMs) / stepMs) + 1;
  if (startMs < MIN_INSTANT || endMs > MAX_INSTANT) throw new S100Error(400, "bad start/end: outside 1970 to 2200");
  if (nSteps < 2) throw new S100Error(400, "bad start/end: the window must hold at least two steps");
  if (endMs - startMs > MAX_SPAN_DAYS * 86_400_000) throw new S100Error(413, `over budget: window longer than ${MAX_SPAN_DAYS} days`);
  const stations = await currentStationsIn(b);
  if (stations.length === 0) throw new S100Error(404, "no current stations in the box");
  if (nSteps > BUDGET.maxSteps || nSteps * stations.length > BUDGET.values)
    throw new S100Error(413, `over budget: ${stations.length} stations x ${nSteps} steps`);

  const start = new Date(startMs);
  const times = Array.from({ length: nSteps }, (_, i) => isoSeconds(new Date(startMs + i * stepMs)));
  const lastTime = new Date(endMs);

  // One timeline per station as Float32 arrays; nothing else is held for the whole file.
  const speed: Float32Array[] = [];
  const direction: Float32Array[] = [];
  const kept: Station[] = [];
  const skipped: string[] = [];
  for (const s of stations) {
    await yieldToEventLoop();
    try {
      const { timeline } = (await findCurrentStation(s.id)).getTimelinePrediction({
        start,
        end: lastTime,
        timeFidelity: stepSeconds,
      });
      if (timeline.length !== nSteps || timeline.some((p, i) => p.time.getTime() !== startMs + i * stepMs)) {
        skipped.push(s.id);
        continue;
      }
      // Slackwater leaves the direction out at zero magnitude, and when the station
      // publishes no bearing for that phase. The file says so (the writer's fill value)
      // rather than inventing one.
      const sp = new Float32Array(nSteps);
      const dr = new Float32Array(nSteps);
      timeline.forEach((p, i) => {
        sp[i] = p.magnitude ?? Math.abs(p.speed);
        dr[i] = p.direction ?? Number.NaN;
      });
      speed.push(sp);
      direction.push(dr);
      kept.push(s);
    } catch {
      skipped.push(s.id);
    }
  }
  if (kept.length === 0) throw new S100Error(404, "no current station in the box could be predicted");

  // Loaded here, not at the top: HDF5's WebAssembly starts on import, and most installs never use this
  const { writeS111 } = await import("@dirkwa/s-100/s111");
  const { DataDynamicity } = await import("@dirkwa/s-100/time-series-write");
  const bytes = await writeS111({
    issued: isoSeconds(new Date()),
    depth: DEPTH,
    precision: { speed: 0.01, direction: 1 },
    series: [
      {
        times,
        dataDynamicity: DataDynamicity.AstronomicalPrediction,
        stations: { longitude: kept.map((s) => s.longitude), latitude: kept.map((s) => s.latitude) },
        speeds: (t: number) => Float32Array.from(speed, (a) => a[t]),
        directions: (t: number) => Float32Array.from(direction, (a) => a[t]),
      },
    ],
  });

  const name = createHash("sha256")
    .update(JSON.stringify([kept.map((s) => s.id), times[0], times[nSteps - 1], stepSeconds]))
    .digest("hex")
    .slice(0, 16);
  return {
    bytes,
    etag: `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`,
    source: SOURCE_ID,
    dataCodingFormat: 1,
    // 111 + producer code (4 characters; "SKTD" is a placeholder, IHO assigns the real ones) + a name for this window
    fileName: `111SKTD_${name}.h5`,
    stations: kept.length,
    steps: nSteps,
    begin: times[0],
    end: times[nSteps - 1],
    skipped,
  };
}
