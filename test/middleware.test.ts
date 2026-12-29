import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Request, Response, Router } from 'express';
import type { Position } from '@signalk/server-api';
import { MAX_STATION_KM } from '../src/calculations.js';
import { withVesselPosition } from '../src/middleware.js';

// Mock Slackwater's station lookups — the middleware only reads `.id` and the tide model fields.
vi.mock('slackwater', () => ({ nearestStation: vi.fn(), findStation: vi.fn() }));
const { nearestStation, findStation } = await import('slackwater');

function mockNearest(id: string | null) {
  vi.mocked(nearestStation).mockResolvedValue((id ? { id } : null) as never);
}

function mockFind(id: string | null) {
  if (id) {
    vi.mocked(findStation).mockResolvedValue({ id, harmonic_constituents: [{}] } as never);
  } else {
    vi.mocked(findStation).mockRejectedValue(new Error(`Station not found`));
  }
}

describe('withVesselPosition middleware', () => {
  let mockRouter: Router;

  beforeEach(() => {
    mockRouter = express.Router();
    mockRouter.use((req: Request, res: Response) => {
      res.json({ path: req.path, params: req.params, query: req.query });
    });
    vi.clearAllMocks();
  });

  function buildApp(
    getPosition: () => Position | null,
    getDefaultStationId?: () => string | null,
  ) {
    const app = express();
    app.use(
      '/signalk/v2/api/tides',
      withVesselPosition(mockRouter, getPosition, getDefaultStationId),
    );
    return app;
  }

  const atSF = () => ({ latitude: 37.7749, longitude: -122.4194 } as Position);

  it.each(['/stations/vessel/default', '/extremes'])(
    'returns 404 for %s when no station is in range',
    async (path) => {
      vi.mocked(nearestStation).mockRejectedValue(new Error('No stations found with options: {}'));

      await request(buildApp(atSF)).get(`/signalk/v2/api/tides${path}`).expect(404);
    },
  );

  it('reports a failed database load rather than treating the saved id as stale', async () => {
    mockNearest('noaa/9414290');
    vi.mocked(findStation).mockRejectedValue(new Error('database failed to load'));

    const response = await request(buildApp(atSF, () => 'noaa/8443970')).get(
      '/signalk/v2/api/tides/stations/vessel/default',
    );

    expect(response.status).toBe(500);
    expect(nearestStation).not.toHaveBeenCalled();
  });

  describe('vessel/default station requests', () => {
    it('returns 303 redirect to nearest station', async () => {
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(nearestStation).toHaveBeenCalledWith({
        latitude: 37.7749,
        longitude: -122.4194,
        maxDistance: MAX_STATION_KM,
      });
      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290');
    });

    it('looks as far as the configured maximum distance', async () => {
      mockNearest('noaa/9414290');
      const app = express();
      app.use('/signalk/v2/api/tides', withVesselPosition(mockRouter, atSF, undefined, () => 250));
      await request(app).get('/signalk/v2/api/tides/stations/vessel/default').expect(303);

      expect(nearestStation).toHaveBeenCalledWith(expect.objectContaining({ maxDistance: 250 }));
    });

    it('preserves query parameters in redirect', async () => {
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default/extremes?start=2025-01-01&end=2025-01-08')
        .expect(303);

      expect(response.headers.location).toBe(
        '/signalk/v2/api/tides/stations/noaa/9414290/extremes?start=2025-01-01&end=2025-01-08',
      );
    });

    it('preserves path suffix in redirect', async () => {
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default/timeline')
        .expect(303);

      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290/timeline');
    });

    it('handles compound station IDs', async () => {
      mockNearest('worldtides/US/San_Francisco');
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/worldtides/US/San_Francisco');
    });

    it('returns 503 when vessel position unavailable', async () => {
      const response = await request(buildApp(() => null))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(503);

      expect(nearestStation).not.toHaveBeenCalled();
      expect(response.body).toEqual({ message: 'Vessel position not available' });
    });

    it('returns 500 when nearestStation rejects', async () => {
      vi.mocked(nearestStation).mockRejectedValue(new Error('boom'));
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(500);

      expect(response.body).toEqual({ message: 'Failed to find nearest station' });
    });
  });

  describe('default station', () => {
    it('redirects vessel/default to the configured station', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(findStation).toHaveBeenCalledWith('noaa/9410230');
      expect(nearestStation).not.toHaveBeenCalled();
      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9410230');
    });

    it('preserves path suffix and query parameters in redirect', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/stations/vessel/default/extremes?start=2025-01-01&end=2025-01-08')
        .expect(303);

      expect(response.headers.location).toBe(
        '/signalk/v2/api/tides/stations/noaa/9410230/extremes?start=2025-01-01&end=2025-01-08',
      );
    });

    it('resolves the configured station without a vessel position', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(() => null, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9410230');
    });

    it('uses the nearest station when set to "auto"', async () => {
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF, () => 'auto'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(findStation).not.toHaveBeenCalled();
      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290');
    });

    it('uses the nearest station when unset', async () => {
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF, () => null))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(findStation).not.toHaveBeenCalled();
      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290');
    });

    it('falls back to the nearest station when the configured station is not found', async () => {
      mockFind(null);
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF, () => 'stale/id'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290');
    });

    it('falls back to the nearest station when the configured station has no tide model', async () => {
      vi.mocked(findStation).mockResolvedValue({ id: 'chs-halifax', harmonic_constituents: [] } as never);
      mockNearest('noaa/9414290');
      const response = await request(buildApp(atSF, () => 'chs-halifax'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);

      expect(response.headers.location).toBe('/signalk/v2/api/tides/stations/noaa/9414290');
    });

    it('returns 503 when the configured station is not found and no position is available', async () => {
      mockFind(null);
      const response = await request(buildApp(() => null, () => 'stale/id'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(503);

      expect(response.body).toEqual({ message: 'Vessel position not available' });
    });
  });

  describe('location-based queries', () => {
    it('injects vessel position for /extremes endpoint', async () => {
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/extremes')
        .expect(200);

      expect(response.body.query.latitude).toBe('37.7749');
      expect(response.body.query.longitude).toBe('-122.4194');
    });

    it('injects vessel position for /timeline endpoint', async () => {
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/timeline')
        .expect(200);

      expect(response.body.query.latitude).toBe('37.7749');
      expect(response.body.query.longitude).toBe('-122.4194');
    });

    it('does not override existing latitude/longitude', async () => {
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/extremes?latitude=40.7128&longitude=-74.0060')
        .expect(200);

      expect(response.body.query.latitude).toBe('40.7128');
      expect(response.body.query.longitude).toBe('-74.0060');
    });

    it('skips injection when position unavailable', async () => {
      const response = await request(buildApp(() => null))
        .get('/signalk/v2/api/tides/extremes')
        .expect(200);

      expect(response.body.query.latitude).toBeUndefined();
      expect(response.body.query.longitude).toBeUndefined();
    });

    it('does not inject position for non-location endpoints', async () => {
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/noaa/9414290')
        .expect(200);

      expect(response.body.query.latitude).toBeUndefined();
      expect(response.body.query.longitude).toBeUndefined();
    });

    it('redirects /extremes to the configured station', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/extremes?start=2025-01-01&end=2025-01-08')
        .expect(303);

      expect(nearestStation).not.toHaveBeenCalled();
      expect(response.headers.location).toBe(
        '/signalk/v2/api/tides/stations/noaa/9410230/extremes?start=2025-01-01&end=2025-01-08',
      );
    });

    it('redirects /timeline to the configured station', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/timeline')
        .expect(303);

      expect(response.headers.location).toBe(
        '/signalk/v2/api/tides/stations/noaa/9410230/timeline',
      );
    });

    it('redirects /extremes to the configured station without a position', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(() => null, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/extremes')
        .expect(303);

      expect(response.headers.location).toBe(
        '/signalk/v2/api/tides/stations/noaa/9410230/extremes',
      );
    });

    it('injects position for /extremes when set to "auto"', async () => {
      const response = await request(buildApp(atSF, () => 'auto'))
        .get('/signalk/v2/api/tides/extremes')
        .expect(200);

      expect(findStation).not.toHaveBeenCalled();
      expect(response.body.query.latitude).toBe('37.7749');
      expect(response.body.query.longitude).toBe('-122.4194');
    });

    it('injects position for /extremes when the configured station is stale', async () => {
      mockFind(null);
      const response = await request(buildApp(atSF, () => 'stale/id'))
        .get('/signalk/v2/api/tides/extremes')
        .expect(200);

      expect(response.body.query.latitude).toBe('37.7749');
      expect(response.body.query.longitude).toBe('-122.4194');
    });

    it('injects position for /extremes when the configured station has no tide model', async () => {
      vi.mocked(findStation).mockResolvedValue({ id: 'chs-halifax', harmonic_constituents: [] } as never);
      const response = await request(buildApp(atSF, () => 'chs-halifax'))
        .get('/signalk/v2/api/tides/extremes')
        .expect(200);

      expect(response.body.query.latitude).toBe('37.7749');
    });

    it('does not redirect /extremes when explicit coordinates are given', async () => {
      mockFind('noaa/9410230');
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/extremes?latitude=40.7128&longitude=-74.0060')
        .expect(200);

      expect(findStation).not.toHaveBeenCalled();
      expect(response.body.query.latitude).toBe('40.7128');
      expect(response.body.query.longitude).toBe('-74.0060');
    });
  });

  describe('failures', () => {
    it('answers when both lookups reject', async () => {
      mockFind(null);
      vi.mocked(nearestStation).mockRejectedValue(new Error('database failed to load'));
      const response = await request(buildApp(atSF, () => 'noaa/9410230'))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(500);

      expect(response.body).toEqual({ message: 'Failed to find nearest station' });
    });

    // Called directly: Express 5 would forward a rejection, but signalk-server runs Express 4
    it('passes an unexpected failure to next', async () => {
      const error = new Error('position unavailable');
      const handler = withVesselPosition(mockRouter, () => {
        throw error;
      });
      const next = vi.fn();

      const req = { path: '/stations/vessel/default', url: '/stations/vessel/default', query: {} };
      await handler(req as never, {} as never, next);

      expect(next).toHaveBeenCalledWith(error);
    });
  });

  describe('path detection', () => {
    it('detects vessel/default at the root', async () => {
      mockNearest('noaa/9414290');
      await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default')
        .expect(303);
      expect(nearestStation).toHaveBeenCalledTimes(1);
    });

    it('detects vessel/default with trailing slash', async () => {
      mockNearest('noaa/9414290');
      await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default/')
        .expect(303);
      expect(nearestStation).toHaveBeenCalledTimes(1);
    });

    it('does not match partial vessel/default paths', async () => {
      const response = await request(buildApp(atSF))
        .get('/signalk/v2/api/tides/stations/vessel/default-not-this')
        .expect(200);

      expect(nearestStation).not.toHaveBeenCalled();
      expect(response.body.path).toBe('/stations/vessel/default-not-this');
    });
  });
});
