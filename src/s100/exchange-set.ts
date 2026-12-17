/*
 * SPIKE: write an S-100 exchange set (datasets first, CATALOG.XML last) into a
 * folder signalk-charts-provider-simple already watches and serves.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { S111Result } from "./currents.js";

export interface SetEntry {
  result: S111Result;
  bbox: [number, number, number, number]; // west, south, east, north
}

/** Marks a folder this plugin owns, so it never replaces another exchange set's catalog. */
const MARKER = ".signalk-tides-s111";
/** Datasets the catalog stopped listing that stay, the newest first, for readers that fetched the catalog before it changed. */
const KEEP_PREVIOUS = 1;

export function writeExchangeSet(dir: string, entries: SetEntry[]): string {
  if (entries.length === 0) throw new Error("an exchange set needs at least one dataset");
  mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, MARKER);
  if (!existsSync(marker)) {
    if (readdirSync(dir).length > 0) {
      throw new Error(`${dir} is not empty and was not created by signalk-tides; use a folder of its own`);
    }
    writeFileSync(marker, "Written by signalk-tides (S-111 currents spike). Datasets named 111SKTD_* here are replaced on refresh.\n");
  }
  const root = path.join(dir, "S100_ROOT");
  const datasets = path.join(root, "datasets");
  mkdirSync(datasets, { recursive: true });
  for (const e of entries) {
    const tmp = path.join(datasets, `.${e.result.fileName}.tmp`);
    writeFileSync(tmp, e.result.bytes);
    renameSync(tmp, path.join(datasets, e.result.fileName));
  }
  const issueDate = new Date().toISOString().slice(0, 10);
  const meta = entries
    .map(
      (e) => `<S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/datasets/${e.result.fileName}</S100XC:fileName>
      <S100XC:purpose>newEdition</S100XC:purpose>
      <S100XC:notForNavigation>true</S100XC:notForNavigation>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
      <S100XC:issueDate>${issueDate}</S100XC:issueDate>
      <S100XC:boundingBox>
        <gex:westBoundLongitude><gco:Decimal>${e.bbox[0]}</gco:Decimal></gex:westBoundLongitude>
        <gex:eastBoundLongitude><gco:Decimal>${e.bbox[2]}</gco:Decimal></gex:eastBoundLongitude>
        <gex:southBoundLatitude><gco:Decimal>${e.bbox[1]}</gco:Decimal></gex:southBoundLatitude>
        <gex:northBoundLatitude><gco:Decimal>${e.bbox[3]}</gco:Decimal></gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:productSpecification><S100XC:productIdentifier>S-111</S100XC:productIdentifier></S100XC:productSpecification>
      <S100XC:temporalExtent><S100XC:timeInstantBegin>${e.result.begin}</S100XC:timeInstantBegin><S100XC:timeInstantEnd>${e.result.end}</S100XC:timeInstantEnd></S100XC:temporalExtent>
    </S100XC:S100_DatasetDiscoveryMetadata>`,
    )
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
  <S100XC:datasetDiscoveryMetadata>${meta}</S100XC:datasetDiscoveryMetadata>
</S100XC:S100_ExchangeCatalogue>`;
  const catalog = path.join(root, "CATALOG.XML");
  const tmp = `${catalog}.tmp`;
  writeFileSync(tmp, xml);
  renameSync(tmp, catalog); // catalog last: the provider rereads 2 s after it changes

  // Each refresh names its dataset anew; keep the generation before this one and drop older ones.
  const listed = new Set(entries.map((e) => e.result.fileName));
  const unlisted = readdirSync(datasets)
    .filter((name) => /^111SKTD_[0-9a-f]{16}\.h5$/.test(name) && !listed.has(name))
    .map((name) => ({ name, mtime: statSync(path.join(datasets, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const { name } of unlisted.slice(KEEP_PREVIOUS)) unlinkSync(path.join(datasets, name));
  return root;
}
