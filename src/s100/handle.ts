/*
 * SPIKE: a `tidalCurrentsS100`-style in-process handle, following the contract
 * discussed in marcelrv/signalk-tidal-currents#19. Not for merge as is.
 */
import { createHash } from "node:crypto";
import { BUDGET, DEPTH, SOURCE_ID, S100Error, buildS111, currentStationsIn, validateBbox } from "./currents.js";
import type { S100Bbox, S111Options, S111Result } from "./currents.js";

export const S100_API_PROPERTY = "tidalCurrentsS100";
export const S100_API_VERSION = 1;
export const PROVIDER_ID = "signalk-tides";

export interface TidesS100Api {
  readonly apiVersion: 1;
  readonly providerId: string;
  coverage(bbox: S100Bbox, opts?: { quantity?: "current" | "waterLevel" }): Promise<unknown>;
  s111(bbox: S100Bbox, opts?: S111Options & { source?: string; layout?: "stations" | "grid" }): Promise<S111Result>;
}

export function createS100Api(isRunning: () => boolean = () => true): TidesS100Api {
  const guard = () => {
    if (!isRunning()) throw new S100Error(503, `${PROVIDER_ID} is not running`);
  };
  return Object.freeze<TidesS100Api>({
    apiVersion: S100_API_VERSION,
    providerId: PROVIDER_ID,
    async coverage(bbox, opts) {
      guard();
      validateBbox(bbox);
      // Metadata only: no prediction runs here. Slackwater has no tide height grid, so waterLevel is empty.
      const stations = (opts?.quantity ?? "current") === "current" ? await currentStationsIn(bbox) : [];
      const crosses = bbox.west > bbox.east;
      const out = {
        bbox: { ...bbox, crosses },
        etag: "",
        budget: { ...BUDGET },
        files: [] as unknown[],
        sources: [] as unknown[],
      };
      if (stations.length > 0) {
        const lons = stations.map((s) => s.longitude);
        const lats = stations.map((s) => s.latitude);
        const sourceEtag = createHash("sha256").update(stations.map((s) => s.id).join()).digest("hex").slice(0, 16);
        out.sources.push({
          id: SOURCE_ID,
          rank: 0,
          kind: "harmonicPrediction",
          quantity: "current",
          dataDynamicity: 2,
          layout: "stations",
          dataCodingFormat: 1,
          // A box across +-180 reports the request's box; the stations' min/max would span the world.
          extent: crosses
            ? { west: bbox.west, south: Math.min(...lats), east: bbox.east, north: Math.max(...lats) }
            : { west: Math.min(...lons), south: Math.min(...lats), east: Math.max(...lons), north: Math.max(...lats) },
          resolution: null,
          depth: { ...DEPTH },
          time: { start: null, end: null, steps: ["PT30M"], defaultStep: "PT30M" },
          nodesInBox: stations.length,
          lastUpdated: null,
          etag: `"${sourceEtag}"`,
        });
        out.files.push({ product: "S-111", layout: "stations", dataCodingFormat: 1, depth: { ...DEPTH }, sources: [SOURCE_ID] });
      }
      out.etag = `"${createHash("sha256").update(JSON.stringify([out.bbox, out.sources])).digest("hex").slice(0, 16)}"`;
      return out;
    },
    async s111(bbox, opts) {
      guard();
      if (opts?.source && opts.source !== SOURCE_ID && opts.source !== "merged") throw new S100Error(404, `unknown source ${opts.source}`);
      if (opts?.layout && opts.layout !== "stations") throw new S100Error(400, "only layout=stations is available");
      return buildS111(bbox, opts);
    },
  });
}
