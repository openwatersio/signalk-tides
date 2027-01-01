import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerAPI } from "@signalk/server-api";
import { openS111 } from "@dirkwa/s-100/s111";
import { findCurrentStation } from "slackwater";
import { BUDGET, S100Error, buildS111, currentStationsIn, validateBbox } from "../src/s100/currents.js";
import { writeExchangeSet } from "../src/s100/exchange-set.js";
import { createS100Api } from "../src/s100/handle.js";
import { startCurrentsS100 } from "../src/s100/index.js";

const PUGET = { west: -123.3, south: 47.0, east: -122.0, north: 48.8 };
// Halifax and Cape Breton, where Slackwater lists CHS current stations
const NOVA_SCOTIA = { west: -66.5, south: 43.3, east: -59.7, north: 47.1 };
const WINDOW = { start: "2026-12-18T00:00:00Z", end: "2026-12-18T06:00:00Z", step: "PT1H" };

describe("currentStationsIn", () => {
  it("lists NOAA current stations, one per station", async () => {
    const stations = await currentStationsIn(PUGET);
    expect(stations.length).toBeGreaterThan(50);
    for (const s of stations) {
      expect(s.kind).toBe("current");
      expect(s.id).toMatch(/^noaa\//);
      expect(s.id).not.toMatch(/@\d+$/);
      expect(s.longitude).toBeGreaterThanOrEqual(PUGET.west);
      expect(s.longitude).toBeLessThanOrEqual(PUGET.east);
    }
  });

  it("leaves out CHS stations, whose terms forbid redistributing their predictions", async () => {
    const { loadStations } = await import("@slackwater/database");
    const db = await loadStations();
    const all = db.bbox([NOVA_SCOTIA.west, NOVA_SCOTIA.south, NOVA_SCOTIA.east, NOVA_SCOTIA.north]);
    expect(all.some((s) => s.kind === "current" && s.id.startsWith("chs"))).toBe(true);
    const listed = await currentStationsIn(NOVA_SCOTIA);
    expect(listed.filter((s) => !s.id.startsWith("noaa/"))).toEqual([]);
  });

  it("reads a box across the antimeridian as two", async () => {
    const aleutians = await currentStationsIn({ west: 170, south: 50, east: -150, north: 60 });
    expect(aleutians.length).toBeGreaterThan(0);
    expect(aleutians.every((s) => s.longitude >= 170 || s.longitude <= -150)).toBe(true);
  });

  it.each([
    { west: -200, south: 0, east: 0, north: 10 },
    { west: 0, south: 10, east: 10, north: 0 },
    { west: 0, south: 0, east: 10, north: 100 },
    { west: Number.NaN, south: 0, east: 10, north: 10 },
  ])("rejects the box %j", (box) => {
    expect(() => validateBbox(box)).toThrow(S100Error);
  });
});

describe("buildS111", () => {
  it("writes a file that reads back with Slackwater's magnitudes and directions", async () => {
    const result = await buildS111(PUGET, WINDOW);
    expect(result.steps).toBe(7);
    expect(result.fileName).toMatch(/^111[A-Z0-9]{4}_[0-9a-f]{16}\.h5$/);

    const dataset = await openS111(result.bytes);
    try {
      expect(dataset.productSpecification).toContain("S-111");
      const series = dataset.series[0];
      expect(series.times).toHaveLength(7);
      const stations = await currentStationsIn(PUGET);
      const first = series.read(0);
      expect(first.speed).toHaveLength(result.stations);
      expect(result.stations).toBe(stations.length);

      // Spot-check stations against a direct prediction
      for (const k of [0, Math.floor(stations.length / 2), stations.length - 1]) {
        const { timeline } = (await findCurrentStation(stations[k].id)).getTimelinePrediction({
          start: new Date(WINDOW.start),
          end: new Date(WINDOW.end),
          timeFidelity: 3600,
        });
        for (const i of [0, 3, 6]) {
          const step = series.read(i);
          const direct = timeline[i];
          expect(Math.abs(step.speed[k] - (direct.magnitude ?? Math.abs(direct.speed)))).toBeLessThan(0.011);
          if (direct.direction !== undefined) {
            const diff = Math.abs(((step.direction[k] - direct.direction + 540) % 360) - 180);
            expect(diff).toBeLessThan(1.1);
          }
        }
      }
    } finally {
      dataset.close();
    }
  });

  it("names the file for its stations and window, and gives it a validator from its bytes", async () => {
    const a = await buildS111(PUGET, WINDOW);
    const b = await buildS111(PUGET, WINDOW);
    expect(b.fileName).toBe(a.fileName);
    expect(a.etag).toBe(`"${createHash("sha256").update(a.bytes).digest("hex").slice(0, 16)}"`);
    expect((await buildS111(PUGET, { ...WINDOW, end: "2026-12-18T05:00:00Z" })).fileName).not.toBe(a.fileName);
  });

  it("aligns the window to the step, as Slackwater does", async () => {
    const result = await buildS111(PUGET, { start: "2026-12-18T00:05:00Z", end: "2026-12-18T02:35:00Z", step: "PT30M" });
    expect(result.begin).toBe("2026-12-18T00:00:00Z");
    expect(result.end).toBe("2026-12-18T02:30:00Z");
    expect(result.steps).toBe(6);
    expect(result.skipped).toEqual([]);
  });

  it("leaves a direction unknown where Slackwater has none, at slack or for a flowing current", async () => {
    // Dobbs Ferry publishes a flood bearing and no ebb bearing
    const box = { west: -73.95, south: 40.95, east: -73.85, north: 41.05 };
    const stations = await currentStationsIn(box);
    const k = stations.findIndex((s) => s.id === "noaa/ACT3681");
    expect(k).toBeGreaterThanOrEqual(0);
    const window = { start: "2026-12-18T00:00:00Z", end: "2026-12-18T12:00:00Z", step: "PT30M" };
    const { timeline } = (await findCurrentStation("noaa/ACT3681")).getTimelinePrediction({
      start: new Date(window.start),
      end: new Date(window.end),
      timeFidelity: 1800,
    });
    const dataset = await openS111((await buildS111(box, window)).bytes);
    try {
      const series = dataset.series[0];
      let flowing = 0;
      timeline.forEach((p, i) => {
        const direction = series.read(i).direction[k];
        if (p.direction === undefined) {
          expect(Number.isNaN(direction), `step ${i}`).toBe(true);
          if ((p.magnitude ?? Math.abs(p.speed)) > 0.01) flowing++;
        } else {
          expect(Number.isNaN(direction), `step ${i}`).toBe(false);
        }
      });
      expect(flowing).toBeGreaterThan(0);
    } finally {
      dataset.close();
    }
  });

  it.each([
    ["an impossible date", { start: "2019-02-31T00:00:00Z", end: "2019-03-04T00:00:00Z" }],
    ["no time zone", { start: "2026-12-18T00:00:00", end: "2026-12-18T06:00:00Z" }],
    ["an empty start", { start: "", end: "2026-12-18T06:00:00Z" }],
    ["an hour of 24", { start: "2026-12-18T24:00:00Z", end: "2026-12-19T06:00:00Z" }],
    ["a year past 2200", { start: "9999-12-31T00:00:00Z", end: "9999-12-31T06:00:00Z" }],
  ])("refuses %s", async (_name, window) => {
    await expect(buildS111(PUGET, window)).rejects.toMatchObject({ status: 400 });
  });

  it("refuses an empty box, an inverted window, a bad step, and a request over budget", async () => {
    await expect(buildS111({ west: -150, south: 30, east: -140, north: 35 }, WINDOW)).rejects.toMatchObject({ status: 404 });
    await expect(buildS111(PUGET, { start: WINDOW.end, end: WINDOW.start })).rejects.toMatchObject({ status: 400 });
    await expect(buildS111(PUGET, { ...WINDOW, step: "1h" })).rejects.toMatchObject({ status: 400 });
    await expect(buildS111(PUGET, { ...WINDOW, step: "PT" })).rejects.toMatchObject({ status: 400 });
    await expect(buildS111(PUGET, { start: "2026-12-18T00:00:00Z", end: "2026-12-18T00:10:00Z", step: "PT30M" })).rejects.toMatchObject({ status: 400 });
    await expect(buildS111(PUGET, { start: "2026-12-18T00:00:00Z", end: "2028-12-18T00:00:00Z" })).rejects.toMatchObject({ status: 413 });
    await expect(
      buildS111(PUGET, { start: "2026-12-18T00:00:00Z", end: "2027-12-18T00:00:00Z", step: "PT1M" }),
    ).rejects.toMatchObject({ status: 413 });
    expect(BUDGET.maxSteps).toBe(20_000);
  });
});

describe("the tidalCurrentsS100 handle", () => {
  it("describes the coverage without predicting", async () => {
    const api = createS100Api();
    const coverage = (await api.coverage(PUGET)) as { sources: { id: string; nodesInBox: number }[]; files: unknown[] };
    expect(coverage.sources).toHaveLength(1);
    expect(coverage.sources[0].nodesInBox).toBe((await currentStationsIn(PUGET)).length);
    expect(coverage.files).toHaveLength(1);
    const waterLevel = (await api.coverage(PUGET, { quantity: "waterLevel" })) as { sources: unknown[] };
    expect(waterLevel.sources).toEqual([]);
  });

  it("hands out copies of its budget and depth", async () => {
    const api = createS100Api();
    const first = (await api.coverage(PUGET)) as { budget: { maxSteps: number }; sources: { depth: { depth: number } }[] };
    first.budget.maxSteps = 1;
    first.sources[0].depth.depth = 99;
    const second = (await api.coverage(PUGET)) as typeof first;
    expect(second.budget.maxSteps).toBe(BUDGET.maxSteps);
    expect(second.sources[0].depth.depth).toBe(0);
  });

  it("answers s111 with the contract's shape", async () => {
    const result = await createS100Api().s111(PUGET, WINDOW);
    expect(result).toMatchObject({ dataCodingFormat: 1, source: "slackwater:current" });
    expect(result.bytes.length).toBeGreaterThan(1000);
  });

  it("refuses other sources and layouts, and once stopped", async () => {
    let running = true;
    const api = createS100Api(() => running);
    await expect(api.s111(PUGET, { ...WINDOW, source: "other" })).rejects.toMatchObject({ status: 404 });
    await expect(api.s111(PUGET, { ...WINDOW, layout: "grid" })).rejects.toMatchObject({ status: 400 });
    running = false;
    await expect(api.coverage(PUGET)).rejects.toMatchObject({ status: 503 });
    await expect(api.s111(PUGET, WINDOW)).rejects.toMatchObject({ status: 503 });
  });
});

describe("writeExchangeSet", () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "signalk-tides-s100-"));
    dirs.push(dir);
    return dir;
  };

  it("writes the dataset and a catalog that lists it, and keeps the previous dataset", async () => {
    const dir = tempDir();
    const box: [number, number, number, number] = [PUGET.west, PUGET.south, PUGET.east, PUGET.north];
    const first = await buildS111(PUGET, WINDOW);
    const root = writeExchangeSet(dir, [{ result: first, bbox: box }]);
    const datasets = path.join(root, "datasets");
    expect(readdirSync(datasets)).toEqual([first.fileName]);
    const catalog = readFileSync(path.join(root, "CATALOG.XML"), "utf8");
    expect(catalog).toContain(`file:/datasets/${first.fileName}`);
    expect(catalog).toContain(`<S100XC:timeInstantBegin>${first.begin}</S100XC:timeInstantBegin>`);
    expect(catalog).toContain("<S100XC:productIdentifier>S-111</S100XC:productIdentifier>");

    // A refresh lists the new dataset; the old one stays for readers that fetched the old catalog
    writeFileSync(path.join(datasets, "notes.txt"), "keep");
    const second = await buildS111(PUGET, { ...WINDOW, end: "2026-12-18T05:00:00Z" });
    writeExchangeSet(dir, [{ result: second, bbox: box }]);
    expect(readFileSync(path.join(root, "CATALOG.XML"), "utf8")).not.toContain(first.fileName);
    expect(readdirSync(datasets).sort()).toEqual([first.fileName, second.fileName, "notes.txt"].sort());

    // The next refresh drops the generation before the previous one; a file that isn't ours stays
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000);
    utimesSync(path.join(datasets, first.fileName), hoursAgo(12), hoursAgo(12));
    utimesSync(path.join(datasets, second.fileName), hoursAgo(6), hoursAgo(6));
    const third = await buildS111(PUGET, { ...WINDOW, end: "2026-12-18T04:00:00Z" });
    writeExchangeSet(dir, [{ result: third, bbox: box }]);
    expect(readdirSync(datasets).sort()).toEqual([second.fileName, third.fileName, "notes.txt"].sort());
    expect(existsSync(path.join(root, "CATALOG.XML.tmp"))).toBe(false);
  });

  it("will not take over a folder it didn't create, or publish an empty set", async () => {
    const result = await buildS111(PUGET, WINDOW);
    const box: [number, number, number, number] = [PUGET.west, PUGET.south, PUGET.east, PUGET.north];
    const foreign = tempDir();
    mkdirSync(path.join(foreign, "S100_ROOT"));
    writeFileSync(path.join(foreign, "S100_ROOT", "CATALOG.XML"), "someone else's");
    expect(() => writeExchangeSet(foreign, [{ result, bbox: box }])).toThrow(/not empty/);
    expect(readFileSync(path.join(foreign, "S100_ROOT", "CATALOG.XML"), "utf8")).toBe("someone else's");

    expect(() => writeExchangeSet(tempDir(), [])).toThrow(/at least one dataset/);
  });
});

describe("startCurrentsS100", () => {
  afterEach(() => vi.useRealTimers());

  function appWith() {
    return {
      emitPropertyValue: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    } as unknown as ServerAPI & { emitPropertyValue: ReturnType<typeof vi.fn> };
  }

  it("does nothing unless enabled", () => {
    const app = appWith();
    startCurrentsS100(app, undefined)();
    startCurrentsS100(app, { enabled: false, exchangeSetDirectory: tmpdir() })();
    expect(app.emitPropertyValue).not.toHaveBeenCalled();
  });

  it("reports a failed announcement instead of throwing", () => {
    const app = appWith();
    app.emitPropertyValue.mockImplementation(() => {
      throw new Error("limit reached");
    });
    startCurrentsS100(app, { enabled: true })();
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("limit reached"));
  });

  it("reports a folder setting that isn't text, and only an explicit true enables it", () => {
    const app = appWith();
    startCurrentsS100(app, { enabled: true, exchangeSetDirectory: 5 as unknown as string })();
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("must be text"));
    expect(app.emitPropertyValue).toHaveBeenCalledTimes(1);

    const off = appWith();
    startCurrentsS100(off, { enabled: "false" as unknown as boolean, exchangeSetDirectory: tmpdir() })();
    expect(off.emitPropertyValue).not.toHaveBeenCalled();
  });

  it("announces the handle, which stops answering once stopped", async () => {
    const app = appWith();
    const stop = startCurrentsS100(app, { enabled: true });
    expect(app.emitPropertyValue).toHaveBeenCalledWith("tidalCurrentsS100", expect.objectContaining({ apiVersion: 1, providerId: "signalk-tides" }));
    const api = app.emitPropertyValue.mock.calls[0][1] as ReturnType<typeof createS100Api>;
    await expect(api.coverage(PUGET)).resolves.toBeDefined();
    stop();
    await expect(api.coverage(PUGET)).rejects.toMatchObject({ status: 503 });
  });
});
