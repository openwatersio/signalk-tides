import { describe, it, expect, vi, afterEach, type Mock } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, Position, ServerAPI } from "@signalk/server-api";
import { findStation, nearestStation, stationsNear } from "slackwater";
import FileCache from '../src/cache.js';
import { MAX_STATION_KM } from '../src/calculations.js';
import createPlugin from '../src/index.js';

// Real lookups by default, so a test can make one reject or wait
vi.mock('slackwater', async (importOriginal) => {
  const actual = await importOriginal<typeof import('slackwater')>();
  return {
    ...actual,
    findStation: vi.fn(actual.findStation),
    nearestStation: vi.fn(actual.nearestStation),
    stationsNear: vi.fn(actual.stationsNear),
  };
});

const SF: Position = { latitude: 37.7749, longitude: -122.4194 };
// The nearest station here is a CHS record with no constituents, which predicts a flat zero tide
const HALIFAX: Position = { latitude: 44.65, longitude: -63.57 };
const HALIFAX_CHS_ID = 'chs-halifax';
const MID_PACIFIC: Position = { latitude: 30, longitude: -150 };

interface StationOption {
  const: string;
  title: string;
}

async function stationOptions(plugin: Plugin): Promise<StationOption[]> {
  const schema = (await (plugin.schema as () => Promise<unknown>)()) as {
    properties: { defaultStation: { oneOf: StationOption[] } };
  };
  return schema.properties.defaultStation.oneOf;
}

function buildApp(configuration?: { defaultStation?: string }) {
  let onPositionDelta: (() => Promise<void>) | undefined;
  let onDepthDelta: (() => Promise<void>) | undefined;
  let position: Position | null = null;
  let depth: number | null = null;

  const app = {
    debug: Object.assign(vi.fn(), { enabled: false }),
    error: vi.fn(),
    setPluginStatus: vi.fn(),
    setPluginError: vi.fn(),
    selfId: 'urn:mrn:imo:mmsi:000000000',
    use: vi.fn(),
    getDataDirPath: vi.fn(() => mkdtempSync(join(tmpdir(), 'signalk-tides-test-'))),
    readPluginOptions: vi.fn(() => ({ configuration })),
    registerResourceProvider: vi.fn(),
    handleMessage: vi.fn(),
    setDefaultMetadata: vi.fn(async () => true),
    getSelfPath: vi.fn((path: string) => {
      if (path === 'navigation.position.value') return position;
      if (path === 'environment.depth.belowSurface.value') return depth;
      return undefined;
    }),
    subscriptionmanager: {
      subscribe: vi.fn(
        (
          subscription: { subscribe?: { path?: string }[] },
          _unsubscribes: unknown,
          _onError: unknown,
          onDelta: () => Promise<void>,
        ) => {
          const paths = subscription.subscribe?.map((entry) => entry.path) ?? [];
          if (paths.includes('navigation.position')) onPositionDelta = onDelta;
          if (paths.includes('environment.depth.belowSurface')) onDepthDelta = onDelta;
        },
      ),
    },
  };

  return {
    app: app as unknown as ServerAPI,
    // Simulates a navigation.position delta arriving
    async sendPosition(newPosition: Position) {
      position = newPosition;
      await onPositionDelta?.();
    },
    // Simulates an environment.depth.belowSurface delta arriving
    async sendDepth(newDepth: number) {
      depth = newDepth;
      await onDepthDelta?.();
    },
  };
}

// Keeps the next nearestStation call pending until the test releases it
function holdNextLookup() {
  type Station = Awaited<ReturnType<typeof nearestStation>>;
  let release!: (station: Station) => void;
  const result = new Promise<Station>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    vi.mocked(nearestStation).mockImplementationOnce(() => {
      resolve();
      return result;
    });
  });
  return { started, release };
}

function publishedStationNames(app: ServerAPI): unknown[] {
  return vi.mocked(app.handleMessage).mock.calls.flatMap(([, delta]) =>
    (delta.updates ?? [])
      .flatMap((u) => ("values" in u ? u.values : []))
      .filter((v) => v.path === "environment.tide.stationName")
      .map((v) => v.value),
  );
}

function publishedValue(app: ServerAPI, path: string): unknown {
  const delta = vi.mocked(app.handleMessage).mock.calls.at(-1)![1];
  return (delta.updates ?? [])
    .flatMap((u) => ("values" in u ? u.values : []))
    .find((v) => v.path === path)?.value;
}

function publishedValues(app: ServerAPI): Record<string, unknown> {
  const delta = vi.mocked(app.handleMessage).mock.calls.at(-1)![1];
  return Object.fromEntries(
    (delta.updates ?? [])
      .flatMap((update) => ('values' in update ? (update.values ?? []) : []))
      .map(({ path, value }) => [path, value]),
  );
}

function publishedStationName(app: ServerAPI): unknown {
  return publishedValue(app, "environment.tide.stationName");
}

describe('plugin', () => {
  let plugin: Plugin | undefined;

  afterEach(() => {
    plugin?.stop?.();
    plugin = undefined;
    vi.clearAllMocks();
  });

  describe('schema', () => {
    it('offers only "auto" before a position is known', async () => {
      const { app } = buildApp();
      plugin = createPlugin(app);

      expect(await stationOptions(plugin)).toEqual([
        { const: 'auto', title: 'Closest station' },
      ]);
    });

    it('lists nearby stations once a position is known', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      const options = await stationOptions(plugin);
      const nearest = await nearestStation(SF);

      expect(options[0].const).toBe('auto');
      expect(options.length).toBeGreaterThan(1);
      expect(options.map((o) => o.const)).toContain(nearest.id);
      const nearestOption = options.find((o) => o.const === nearest.id)!;
      expect(nearestOption.title).toContain(nearest.name);
      expect(nearestOption.title).toMatch(/km$/);
    });

    it('keeps a saved station selectable when it is not nearby', async () => {
      const station = await nearestStation({ latitude: 42.35, longitude: -71.05 }); // Boston, far from SF
      const { app } = buildApp({ defaultStation: station.id });
      plugin = createPlugin(app);

      const options = await stationOptions(plugin);
      expect(options[0].const).toBe('auto');
      expect(options[1].const).toBe(station.id);
      expect(options[1].title).toContain(station.name);
    });

    it('omits stations with no tide model', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(HALIFAX);

      const halifax = await findStation(HALIFAX_CHS_ID);
      expect(halifax.harmonic_constituents).toHaveLength(0);

      const options = await stationOptions(plugin);
      expect(options.length).toBeGreaterThan(1);
      // The database may list the station under a newer ID than the saved one
      expect(options.map((o) => o.const)).not.toContain(HALIFAX_CHS_ID);
      expect(options.map((o) => o.const)).not.toContain(halifax.id);
    });

    it('labels a saved station with no tide model', async () => {
      const { app } = buildApp({ defaultStation: HALIFAX_CHS_ID });
      plugin = createPlugin(app);

      const options = await stationOptions(plugin);
      expect(options[1].const).toBe(HALIFAX_CHS_ID);
      expect(options[1].title).toContain('no tide predictions');
    });

    it('keeps a saved station with an unknown id selectable', async () => {
      const { app } = buildApp({ defaultStation: 'stale/id' });
      plugin = createPlugin(app);

      expect((await stationOptions(plugin))[1]).toEqual({
        const: 'stale/id',
        title: 'stale/id',
      });
    });

    it('still resolves when the nearby lookup rejects', async () => {
      const { app, sendPosition } = buildApp({ defaultStation: 'stale/id' });
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      vi.mocked(stationsNear).mockRejectedValueOnce(new Error('database failed to load'));

      expect(await stationOptions(plugin)).toEqual([
        { const: 'auto', title: 'Closest station' },
        { const: 'stale/id', title: 'stale/id' },
      ]);
      expect(app.error).toHaveBeenCalledWith(expect.stringContaining('database failed to load'));
    });
  });

  describe('deltas', () => {
    it('publishes the nearest station by default', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      expect(publishedStationName(app)).toBe((await nearestStation(SF)).name);
    });

    it('publishes how far away the nearest station is', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      const metres = publishedValue(app, 'environment.tide.stationDistance') as number;
      expect(metres).toBeGreaterThan(0);
      expect(metres).toBeLessThan(MAX_STATION_KM * 1000);
      expect(app.setPluginStatus).toHaveBeenLastCalledWith(expect.stringMatching(/ km away$/));
    });

    it('publishes no tide when no station is in range', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(MID_PACIFIC);

      expect(publishedStationName(app)).toBeNull();
      expect(publishedValue(app, 'environment.tide.heightNow')).toBeNull();
      expect(app.setPluginError).not.toHaveBeenCalled();
      expect(app.setPluginStatus).toHaveBeenCalledWith(`No tide station within ${MAX_STATION_KM} km of the vessel`);
    });

    it('looks for a station as far as the configured maximum distance', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ maxStationDistance: 5000 }, () => {});
      await sendPosition(MID_PACIFIC);

      expect(publishedStationName(app)).toBe((await nearestStation(MID_PACIFIC)).name);
      expect(publishedValue(app, 'environment.tide.stationDistance')).toBeGreaterThan(100_000);
      expect(publishedValue(app, 'environment.tide.heightNow')).toBeTypeOf('number');
    });

    it('publishes no tide from a station past a shorter maximum distance', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ maxStationDistance: 0.001 }, () => {});
      await sendPosition(SF);

      expect(publishedStationName(app)).toBeNull();
      expect(app.setPluginStatus).toHaveBeenCalledWith('No tide station within 0.001 km of the vessel');
    });

    it.each([0, -5, null, '250'])('keeps the default maximum distance for %j', async (maxStationDistance) => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ maxStationDistance }, () => {});
      await sendPosition(MID_PACIFIC);

      expect(app.setPluginStatus).toHaveBeenCalledWith('No tide station within 100 km of the vessel');
    });

    it('still publishes a configured station out of range, with no distance', async () => {
      const station = await nearestStation(SF);
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: station.id }, () => {});
      await sendPosition(MID_PACIFIC);

      expect(publishedStationName(app)).toBe(station.name);
      expect(publishedValue(app, 'environment.tide.stationDistance')).toBeNull();
    });

    it('keeps the error about a saved station when none is in range', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: HALIFAX_CHS_ID }, () => {});
      await sendPosition(MID_PACIFIC);

      expect(app.setPluginError).toHaveBeenCalledWith(expect.stringContaining('no tide predictions'));
      expect(app.setPluginStatus).not.toHaveBeenCalled();
    });

    it('clears the published tide when the vessel leaves range', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);
      await sendPosition(MID_PACIFIC);

      for (const path of ['stationName', 'stationDistance', 'datum', 'heightNow', 'state', 'timeHigh', 'heightLow']) {
        expect(publishedValue(app, `environment.tide.${path}`), path).toBeNull();
      }
      expect(publishedValue(app, 'environment.depth.belowChartDatum')).toBeNull();
      const sent = vi.mocked(app.handleMessage).mock.calls.length;
      await sendPosition(MID_PACIFIC);
      expect(app.handleMessage).toHaveBeenCalledTimes(sent);
    });

    describe('next high and low', () => {
      const T0 = new Date('2026-12-17T00:00:00Z');
      const at = (hours: number) => new Date(T0.getTime() + hours * 3600 * 1000);
      const extreme = (hours: number, level: number, high: boolean) => ({
        time: at(hours),
        level,
        high,
        low: !high,
        label: high ? 'High' : 'Low',
      });
      // A subordinate station's separate high and low offsets can put two lows in a row
      const extremes = [extreme(1, 0.07, false), extreme(2, 0.09, false), extreme(3, 0.11, true), extreme(9, 0.05, false)];
      const station = {
        id: 'test/fake',
        name: 'Fake Station',
        harmonic_constituents: [{}],
        getExtremesPrediction: () => ({ station: { name: 'Fake Station' }, datum: 'MLLW', extremes }),
        getWaterLevelAtTime: () => ({ level: 0.08 }),
      };

      async function runAt(hours: number, app: ServerAPI) {
        vi.setSystemTime(at(hours));
        await vi.advanceTimersByTimeAsync(60 * 1000);
        return publishedValues(app);
      }

      it('publishes the earliest of each kind, and null for a kind that has run out', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        vi.mocked(findStation).mockImplementation(async () => station as never);
        try {
          const { app, sendPosition } = buildApp();
          plugin = createPlugin(app);
          await plugin.start({ defaultStation: station.id }, () => {});
          await sendPosition(SF);

          // The first two extremes are both lows; the high comes third
          let values = publishedValues(app);
          expect(values['environment.tide.timeLow']).toBe(at(1).toISOString());
          expect(values['environment.tide.heightLow']).toBe(0.07);
          expect(values['environment.tide.timeHigh']).toBe(at(3).toISOString());
          expect(values['environment.tide.heightHigh']).toBe(0.11);
          const paths = vi.mocked(app.handleMessage).mock.calls.at(-1)![1].updates!
            .flatMap((u) => ('values' in u ? u.values : []))
            .map((v) => v.path);
          expect(paths.filter((path) => path === 'environment.tide.timeLow')).toHaveLength(1);

          // Only the last low is left
          values = await runAt(4, app);
          expect(values['environment.tide.timeHigh']).toBeNull();
          expect(values['environment.tide.heightHigh']).toBeNull();
          expect(values['environment.tide.timeLow']).toBe(at(9).toISOString());
          expect(values['environment.tide.heightLow']).toBe(0.05);
          expect(values['environment.tide.state']).toBe('falling');

          // The forecast has run out
          values = await runAt(10, app);
          for (const path of ['timeHigh', 'heightHigh', 'timeLow', 'heightLow', 'state', 'timeToNextExtreme']) {
            expect(values[`environment.tide.${path}`], path).toBeNull();
          }
          expect(values['environment.tide.heightNow']).toBe(0.08);
        } finally {
          vi.useRealTimers();
          vi.mocked(findStation).mockRestore();
        }
      });
    });

    it('publishes the configured default station', async () => {
      // A real station near but not nearest to the SF position
      const station = (await stationsNear({ ...SF, maxResults: 5 })).at(-1)!;
      expect(station.id).not.toBe((await nearestStation(SF)).id);

      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: station.id }, () => {});
      await sendPosition(SF);

      expect(publishedStationName(app)).toBe(station.name);
    });

    it('publishes the configured default station without a position', async () => {
      const station = await nearestStation(SF);
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: station.id }, () => {});
      await sendPosition(null as unknown as Position);

      expect(publishedStationName(app)).toBe(station.name);
    });

    it('skips a nearer station with no tide model', async () => {
      expect((await findStation(HALIFAX_CHS_ID)).harmonic_constituents).toHaveLength(0);

      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(HALIFAX);

      expect(publishedStationName(app)).toBe((await nearestStation(HALIFAX)).name);
      expect(publishedValue(app, 'environment.tide.heightNow')).toEqual(expect.any(Number));
      expect(publishedValue(app, 'environment.tide.heightNow')).not.toBe(0);
    });

    it('falls back to the nearest station when the configured one has no tide model', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: HALIFAX_CHS_ID }, () => {});
      await sendPosition(SF);

      expect(publishedStationName(app)).toBe((await nearestStation(SF)).name);
      expect(app.error).toHaveBeenCalledWith(expect.stringContaining('no tide predictions'));
      expect(app.setPluginError).toHaveBeenCalledWith(expect.stringContaining('no tide predictions'));
      expect(app.setPluginStatus).not.toHaveBeenCalledWith(expect.stringContaining('Updated tide forecast'));
    });

    it('does not reject when station lookups reject', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: 'noaa/9414290' }, () => {});

      vi.mocked(findStation).mockRejectedValueOnce(new Error('database failed to load'));
      vi.mocked(nearestStation).mockRejectedValueOnce(new Error('database failed to load'));
      await expect(sendPosition(SF)).resolves.toBeUndefined();

      expect(app.error).toHaveBeenCalledTimes(2);
      expect(app.setPluginError).toHaveBeenCalledWith(expect.stringContaining('database failed to load'));
      expect(publishedStationName(app)).toBeNull();
    });

    it('still publishes when the position cannot be cached', async () => {
      const { app, sendPosition } = buildApp();
      // A directory under a regular file can't be created on any OS.
      const file = join(mkdtempSync(join(tmpdir(), 'signalk-tides-test-')), 'file');
      writeFileSync(file, '');
      vi.mocked(app.getDataDirPath).mockReturnValue(join(file, 'unwritable'));
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      expect(app.error).toHaveBeenCalledWith(expect.stringContaining('cached position'));
      expect(publishedStationName(app)).toBe((await nearestStation(SF)).name);
    });

    it('saves the newest position when cache writes overlap', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      let finishFirstWrite!: () => void;
      const set = vi
        .spyOn(FileCache.prototype, 'set')
        .mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirstWrite = resolve)))
        .mockResolvedValue(undefined);
      const first = sendPosition({ latitude: 42.35, longitude: -71.05 });
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
      const second = sendPosition(SF);
      await new Promise((resolve) => setTimeout(resolve));
      expect(set).toHaveBeenCalledTimes(1);

      finishFirstWrite();
      await Promise.all([first, second]);
      expect(set).toHaveBeenLastCalledWith('position', SF);
      set.mockRestore();
    });

    it('reports no failure from a lookup that fails after stop', async () => {
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      let fail!: (error: Error) => void;
      vi.mocked(nearestStation).mockImplementationOnce(
        () => new Promise((_, reject) => (fail = reject)),
      );
      const update = sendPosition(SF);
      await vi.waitFor(() => expect(fail).toBeDefined());
      plugin.stop();
      fail(new Error('lookup failed'));
      await update;

      expect(app.setPluginError).not.toHaveBeenCalled();
    });

    it('does not let an older position overwrite a newer one', async () => {
      const older = await nearestStation({ latitude: 42.35, longitude: -71.05 }); // Boston
      const newer = await nearestStation(SF);
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      // Answer the older lookup only after the newer update has finished
      const lookup = holdNextLookup();
      const olderUpdate = sendPosition({ latitude: 42.35, longitude: -71.05 });
      await lookup.started;
      await sendPosition(SF);
      lookup.release(older);
      await olderUpdate;

      expect(publishedStationNames(app)).toEqual([newer.name]);
    });

    it('does not publish a lookup that finishes after stop', async () => {
      const station = await nearestStation(SF);
      const { app, sendPosition } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      const lookup = holdNextLookup();
      const update = sendPosition(SF);
      await lookup.started;
      plugin.stop();
      lookup.release(station);
      await update;

      expect(app.handleMessage).not.toHaveBeenCalled();
    });
  });

  describe('start', () => {
    it('throws synchronously so the server can roll back', () => {
      const { app } = buildApp();
      vi.mocked(app.registerResourceProvider).mockImplementation(() => {
        throw new Error('already registered');
      });
      plugin = createPlugin(app);

      expect(() => plugin!.start({}, () => {})).toThrow('already registered');
    });

    it('stops serving the API after a failed start', () => {
      const { app } = buildApp();
      vi.mocked(app.registerResourceProvider).mockImplementation(() => {
        throw new Error('already registered');
      });
      plugin = createPlugin(app);
      expect(() => plugin!.start({}, () => {})).toThrow();

      const forward = (app as unknown as { use: Mock }).use.mock.calls[0][1];
      const next = vi.fn();
      forward({}, {}, next);

      expect(next).toHaveBeenCalledOnce();
    });
  });

  describe('display units', () => {
    const heightPaths = [
      'environment.tide.heightHigh',
      'environment.tide.heightNow',
      'environment.tide.heightLow',
      'environment.depth.belowChartDatum',
    ];

    it('suggests the depth category for depths and tide heights', async () => {
      const { app } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      await vi.waitFor(() =>
        expect(app.setDefaultMetadata).toHaveBeenCalledTimes(heightPaths.length),
      );
      for (const path of heightPaths) {
        expect(app.setDefaultMetadata).toHaveBeenCalledWith(path, {
          displayUnits: { category: 'depth' },
        });
      }
    });

    it('suggests the remaining paths when one suggestion fails', async () => {
      const { app } = buildApp();
      vi.mocked(app.setDefaultMetadata).mockRejectedValueOnce(new Error('disk full'));
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      await vi.waitFor(() =>
        expect(app.setDefaultMetadata).toHaveBeenCalledTimes(heightPaths.length),
      );
      expect(app.error).toHaveBeenCalledWith(
        expect.stringMatching(/environment\.tide\.heightHigh.*disk full/),
      );
    });

    it('publishes tides on a server without setDefaultMetadata', async () => {
      const { app, sendPosition } = buildApp();
      delete (app as Partial<ServerAPI>).setDefaultMetadata;
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);

      expect(publishedStationName(app)).toBe((await nearestStation(SF)).name);
      expect(app.error).not.toHaveBeenCalled();
    });
  });

  describe('compensated depth', () => {
    it('subscribes to the depth below surface', async () => {
      const { app } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      const entries = vi
        .mocked(app.subscriptionmanager.subscribe)
        .mock.calls.flatMap(([subscription]) => subscription.subscribe);

      expect(entries.map((entry) => entry.path)).toContain('navigation.position');
      expect(entries).toContainEqual({
        path: 'environment.depth.belowSurface',
        policy: 'instant',
      });
    });

    it('publishes the depth below chart datum on a depth tick', async () => {
      const { app, sendPosition, sendDepth } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      await sendPosition(SF);
      await sendDepth(12);

      const values = publishedValues(app);
      const predictor = await nearestStation(SF);
      const now = new Date();

      expect(values['environment.depth.belowChartDatum']).toBeCloseTo(
        12 - predictor.getWaterLevelAtTime({ time: now }).level,
        3,
      );
    });

    it('replays a depth reading that arrived before the predictor', async () => {
      const { app, sendPosition, sendDepth } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      // No position or default station yet, so this tick cannot be published.
      await sendDepth(12);
      expect(app.handleMessage).not.toHaveBeenCalled();

      await sendPosition(SF);

      expect(publishedValue(app, 'environment.depth.belowChartDatum')).toBeTypeOf('number');
    });

    it.each([
      ['noaa/8414781', 'MLLW'], // Winterport
      ['kartverket/AES', 'CD'], // Ålesund
      ['noaa/8519024', 'MSL'], // Fort Wadsworth: no usable chart datum
    ])('names the datum of %s', async (station, datum) => {
      const { app, sendPosition } = buildApp({ defaultStation: station });
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: station }, () => {});
      await sendPosition(null as unknown as Position);

      expect(publishedValue(app, 'environment.tide.datum')).toBe(datum);
    });

    it('publishes null depth for a station without a chart datum', async () => {
      const station = 'noaa/8519024'; // Fort Wadsworth: heights are above MSL
      const { app, sendPosition, sendDepth } = buildApp({ defaultStation: station });
      plugin = createPlugin(app);
      await plugin.start({ defaultStation: station }, () => {});
      await sendPosition(null as unknown as Position);
      expect(publishedValue(app, 'environment.tide.datum')).toBe('MSL');

      const sent = vi.mocked(app.handleMessage).mock.calls.length;
      await sendDepth(10);

      expect(app.handleMessage).toHaveBeenCalledTimes(sent + 1);
      expect(publishedValue(app, 'environment.depth.belowChartDatum')).toBeNull();
    });
  });

  describe('plotter extension', () => {
    type ProviderMethods = {
      listResources: () => Promise<Record<string, unknown>>;
      getResource: (id: string) => Promise<unknown>;
    };

    function plotterExtensionProvider(app: ServerAPI): ProviderMethods {
      const registration = vi
        .mocked(app.registerResourceProvider)
        .mock.calls.find(([provider]) => provider.type === 'plotterExtensions');
      expect(registration, 'plotterExtensions provider registered').toBeDefined();
      return registration![0].methods as unknown as ProviderMethods;
    }

    it('offers the tide widget, whose tap opens the Tides app in a panel', async () => {
      const { app } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});

      const manifests = await plotterExtensionProvider(app).listResources();
      const manifest = manifests['signalk-tides'] as {
        apiVersion: string;
        requires: string[];
        widgets: { id: string; url: string; size: string }[];
        panels: { id: string; url: string }[];
      };
      expect(manifest.apiVersion).toBe('1');
      expect(manifest.requires).toEqual(['widgets']);
      expect(manifest.widgets).toEqual([
        expect.objectContaining({
          id: 'tides',
          url: '/signalk-tides/widget.html',
          size: '2x1',
        }),
      ]);
      expect(manifest.panels).toEqual([
        expect.objectContaining({ id: 'tides', url: '/signalk-tides/' }),
      ]);
    });

    it('returns the manifest by id and rejects any other id', async () => {
      const { app } = buildApp();
      plugin = createPlugin(app);
      await plugin.start({}, () => {});
      const provider = plotterExtensionProvider(app);

      expect(await provider.getResource('signalk-tides')).toEqual(
        (await provider.listResources())['signalk-tides'],
      );
      await expect(provider.getResource('other')).rejects.toThrow();
    });
  });
});
