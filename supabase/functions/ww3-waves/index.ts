// Vagues WW3 (mer totale) Météo-France pour DSC Nav.
// Fichier volontairement autonome : il se colle tel quel dans l'éditeur Supabase.
import { DOMParser } from "npm:@xmldom/xmldom@0.9.12";
import type { Document, Element } from "npm:@xmldom/xmldom@0.9.12";
import { fromArrayBuffer } from "npm:geotiff@2.1.3";

const serviceBase = "https://public-api.meteofrance.fr/public/wavesmodels/1.0/wcs/MF-NWP-HIGHRES-WW3ARP-001-MED-WCS";
const wcsNamespace = "http://www.opengis.net/wcs/2.0";
// Ordre des champs : hauteur (m), direction de provenance (degrés), période moyenne (s).
const fieldPrefixes = [
  "SIGNIFICANT_HEIGHT_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE",
  "DIRECTION_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE",
  "MEAN_PERIOD_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE"
];
const limits = [30, 360, 60];
const domain = { west: 2.9, south: 40.7, east: 11.8, north: 44.5 };
const resolution = 0.01;
// Nombre de pixels voisins examinés quand le pixel visé est à terre.
const searchRadius = 2;
const attribution = "Météo-France · Licence Ouverte 2.0";
const maxCatalogBytes = 2 * 1024 * 1024;
const maxImageBytes = 8 * 1024 * 1024;

class UpstreamError extends Error {
  status: number;
  constructor(status: number) { super(`Météo-France ${status}`); this.status = status; }
}

type Cache<T> = Map<string, { expires: number; value: T }>;
type Network = { run: string; ids: string[] };
type TimeValue = { time: string; subset: string };
type Box = { west: number; south: number; east: number; north: number };
type Raster = { data: ArrayLike<number>; width: number; height: number; x: number; y: number; dx: number; dy: number; half: number; nodata: number | null };
type Query = Box & { cols: number; rows: number };

const catalogCache: Cache<Network> = new Map();
const timesCache: Cache<TimeValue[]> = new Map();
const valuesCache: Cache<(number[] | null)[]> = new Map();
const userCache: Cache<boolean> = new Map();

export function clearCaches() {
  for (const cache of [catalogCache, timesCache, valuesCache, userCache]) cache.clear();
}

async function cached<T>(cache: Cache<T>, key: string, duration: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await load();
  if (cache.size >= 100) cache.delete(cache.keys().next().value!);
  cache.set(key, { value, expires: Date.now() + duration });
  return value;
}

export function cleanApiKey(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^Bearer\s+/i, "").trim();
}

async function requestWcs(fetcher: typeof fetch, url: string, apiKey: string, maxBytes: number): Promise<Uint8Array> {
  const response = await fetcher(url, { headers: { apikey: apiKey, accept: "*/*" }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new UpstreamError(response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Réponse trop volumineuse");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function wcsUrl(operation: string, params: [string, string][]): string {
  const url = new URL(`${serviceBase}/${operation}`);
  url.searchParams.set("service", "WCS");
  url.searchParams.set("version", "2.0.1");
  for (const [key, value] of params) url.searchParams.append(key, value);
  return url.toString();
}

function parseXml(bytes: Uint8Array, rootName: string): Document {
  const xml = new TextDecoder().decode(bytes);
  if (/<!DOCTYPE/i.test(xml)) throw new Error("DTD non autorisée");
  let invalid = false;
  const doc = new DOMParser({ onError: () => { invalid = true; } }).parseFromString(xml, "application/xml");
  if (invalid || doc.documentElement?.localName !== rootName || doc.documentElement.namespaceURI !== wcsNamespace) {
    throw new Error("Réponse WCS invalide");
  }
  return doc;
}

function elements(node: Element | Document, name: string): Element[] {
  return Array.from(node.getElementsByTagNameNS("*", name));
}

function text(node: Element | Document, name: string): string {
  return elements(node, name)[0]?.textContent?.trim() || "";
}

// Réseau le plus récent pour lequel les trois champs sont publiés.
export function latestNetwork(doc: Document): Network {
  const ids = new Set(elements(doc, "CoverageId").map(item => item.textContent?.trim() || ""));
  const runs = [...ids]
    .map(id => id.match(/___(\d{4}-\d\d-\d\dT\d\d\.\d\d\.\d\dZ)$/)?.[1])
    .filter((run): run is string => !!run);
  for (const suffix of [...new Set(runs)].sort().reverse()) {
    const fields = fieldPrefixes.map(prefix => `${prefix}___${suffix}`);
    const run = suffix.replace(/\./g, ":");
    if (fields.every(id => ids.has(id)) && Number.isFinite(Date.parse(run))) return { run, ids: fields };
  }
  throw new Error("Aucun réseau complet");
}

function isoTime(value: string): string | null {
  const time = Date.parse(value.replace(/T(\d\d)\.(\d\d)\.(\d\d)Z$/, "T$1:$2:$3Z"));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Échéances explicites, ou coefficients en secondes depuis le réseau (même lecture que le diagnostic).
export function parseTimes(doc: Document, run: string): TimeValue[] {
  const explicit = elements(doc, "timePosition")
    .map(item => isoTime(item.textContent?.trim() || ""))
    .filter((time): time is string => !!time);
  if (explicit.length) {
    return [...new Set(explicit)].sort().map(time => ({ time, subset: `"${time.replace(".000Z", "Z")}"` }));
  }
  const envelope = elements(doc, "EnvelopeWithTimePeriod")[0] || elements(doc, "Envelope")[0];
  const axes = (envelope?.getAttribute("axisLabels") || "").trim().split(/\s+/);
  const timeIndex = axes.findIndex(axis => /^(time|ansi|t)$/i.test(axis));
  const grid = elements(doc, "GeneralGridAxis").filter(axis => {
    const labels = (text(axis, "axisLabels") || text(axis, "gridAxesSpanned")).split(/\s+/).filter(Boolean);
    if (labels.length === 1 && labels[0] === axes[timeIndex]) return true;
    const vector = text(axis, "offsetVector").split(/\s+/).map(Number);
    return timeIndex >= 0 && vector.length === axes.length && vector.every(Number.isFinite)
      && vector[timeIndex] !== 0 && vector.every((value, index) => index === timeIndex || value === 0);
  });
  if (grid.length !== 1) throw new Error("Échéances non reconnues");
  const begin = isoTime(text(doc, "beginPosition")), end = isoTime(text(doc, "endPosition"));
  const values = text(grid[0], "coefficients").split(/\s+/).filter(Boolean).map(subset => {
    const time = new Date(Date.parse(run) + Number(subset) * 1000);
    if (!Number.isFinite(time.getTime())) throw new Error("Échéances non reconnues");
    return { time: time.toISOString(), subset };
  });
  if (!begin || !end || values[0]?.time !== begin || values[values.length - 1]?.time !== end) {
    throw new Error("Échéances non reconnues");
  }
  return values;
}

// Mêmes positions que la grille météo de l'application (centres de cellules Web Mercator), puis le centre.
export function samplePoints({ west, south, east, north, cols, rows }: Query): { lat: number; lon: number }[] {
  const mercator = (lat: number) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const latitude = (ratio: number) =>
    (2 * Math.atan(Math.exp(mercator(north) + ratio * (mercator(south) - mercator(north)))) - Math.PI / 2) * 180 / Math.PI;
  const points = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      points.push({ lat: latitude((row + 0.5) / rows), lon: west + (col + 0.5) * (east - west) / cols });
    }
  }
  points.push({ lat: latitude(0.5), lon: (west + east) / 2 });
  return points;
}

const inDomain = (point: { lat: number; lon: number }) =>
  point.lon >= domain.west && point.lon <= domain.east && point.lat >= domain.south && point.lat <= domain.north;

function subsetBox(points: { lat: number; lon: number }[]): Box {
  const margin = (searchRadius + 1) * resolution;
  const lats = points.map(point => point.lat), lons = points.map(point => point.lon);
  const down = (value: number) => Math.floor((value - margin) / resolution) * resolution;
  const up = (value: number) => Math.ceil((value + margin) / resolution) * resolution;
  return {
    west: Math.max(domain.west, down(Math.min(...lons))), east: Math.min(domain.east, up(Math.max(...lons))),
    south: Math.max(domain.south, down(Math.min(...lats))), north: Math.min(domain.north, up(Math.max(...lats)))
  };
}

async function decodeTiff(bytes: Uint8Array): Promise<Raster> {
  const image = await (await fromArrayBuffer(bytes.buffer as ArrayBuffer)).getImage();
  const [x, y] = image.getOrigin();
  const [dx, dy] = image.getResolution();
  const rasters = await image.readRasters();
  return {
    data: rasters[0] as unknown as ArrayLike<number>, width: image.getWidth(), height: image.getHeight(), x, y, dx, dy,
    // GeoTIFF « PixelIsPoint » : l'origine désigne le centre du premier pixel.
    half: image.getGeoKeys()?.GTRasterTypeGeoKey === 2 ? 0.5 : 0,
    nodata: image.getGDALNoData()
  };
}

// Pixel natif le plus proche, sans interpolation ni moyenne.
export function readPoint(rasters: Raster[], lat: number, lon: number): number[] | null {
  const grid = rasters[0];
  if (rasters.some(r => r.width !== grid.width || r.height !== grid.height || r.x !== grid.x || r.y !== grid.y)) {
    throw new Error("Grilles GeoTIFF incohérentes");
  }
  const col = (lon - grid.x) / grid.dx + grid.half, row = (lat - grid.y) / grid.dy + grid.half;
  let best: number[] | null = null, bestDistance = Infinity;
  for (let r = Math.floor(row) - searchRadius; r <= Math.floor(row) + searchRadius; r++) {
    for (let c = Math.floor(col) - searchRadius; c <= Math.floor(col) + searchRadius; c++) {
      if (r < 0 || c < 0 || r >= grid.height || c >= grid.width) continue;
      const distance = Math.hypot(c + 0.5 - col, r + 0.5 - row);
      if (distance >= bestDistance) continue;
      const values = rasters.map(raster => Number(raster.data[r * raster.width + c]));
      if (values.some((value, index) => !Number.isFinite(value) || value === rasters[index].nodata || value < 0 || value > limits[index]) || values[2] === 0) continue;
      best = [Math.round(values[0] * 100) / 100, Math.round(values[1]) % 360, Math.round(values[2] * 10) / 10];
      bestDistance = distance;
    }
  }
  return best;
}

async function readValues(network: Network, time: TimeValue, query: Query, apiKey: string, fetcher: typeof fetch): Promise<(number[] | null)[]> {
  const points = samplePoints(query);
  const inside = points.filter(inDomain);
  if (!inside.length) return points.map(() => null);
  const box = subsetBox(inside);
  const rasters = await Promise.all(network.ids.map(async id => {
    const bytes = await requestWcs(fetcher, wcsUrl("GetCoverage", [
      ["coverageid", id], ["subset", `lat(${box.south.toFixed(2)},${box.north.toFixed(2)})`],
      ["subset", `long(${box.west.toFixed(2)},${box.east.toFixed(2)})`], ["subset", `time(${time.subset})`],
      ["format", "image/tiff"]
    ]), apiKey, maxImageBytes);
    return await decodeTiff(bytes);
  }));
  return points.map(point => inDomain(point) ? readPoint(rasters, point.lat, point.lon) : null);
}

export function parseQuery(params: URLSearchParams): (Query & { time: string }) | null {
  const number = (name: string) => params.get(name)?.trim() ? Number(params.get(name)) : NaN;
  const query = {
    west: number("west"), south: number("south"), east: number("east"), north: number("north"),
    cols: number("cols"), rows: number("rows")
  };
  const time = params.get("time") || "";
  const valid = Object.values(query).every(Number.isFinite)
    && query.west >= -180 && query.east <= 180 && query.west < query.east
    && query.south >= -85 && query.north <= 85 && query.south < query.north
    && [query.cols, query.rows].every(value => Number.isInteger(value) && value >= 1 && value <= 6)
    && /^\d{4}-\d\d-\d\dT\d\d:00:00(\.000)?Z$/.test(time) && Number.isFinite(Date.parse(time));
  return valid ? { ...query, time: new Date(time).toISOString() } : null;
}

type Environment = { apiKey: string | undefined; supabaseUrl: string | undefined };

async function signedIn(request: Request, supabaseUrl: string | undefined, fetcher: typeof fetch): Promise<boolean> {
  const authorization = request.headers.get("authorization") || "", apikey = request.headers.get("apikey") || "";
  if (!supabaseUrl || !apikey || !/^Bearer \S+$/.test(authorization)) return false;
  const hit = userCache.get(authorization);
  if (hit && hit.expires > Date.now()) return true;
  const response = await fetcher(`${supabaseUrl}/auth/v1/user`, { headers: { authorization, apikey }, signal: AbortSignal.timeout(10000) });
  await response.body?.cancel();
  if (!response.ok) return false;
  await cached(userCache, authorization, 60000, async () => true);
  return true;
}

export async function handleRequest(request: Request, env: Environment, fetcher: typeof fetch = fetch): Promise<Response> {
  const headers = {
    "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store",
    "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, apikey",
    "access-control-allow-methods": "GET, OPTIONS"
  };
  const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET") return reply({ error: "Méthode non autorisée" }, 405);
  const params = new URL(request.url).searchParams;
  // Seule requête sans connexion : une zone fixe de contrôle à Toulon.
  const test = params.get("test") === "toulon";
  const query = test
    ? { west: 5.93, south: 43.03, east: 5.97, north: 43.07, cols: 1, rows: 1, time: new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString() }
    : parseQuery(params);
  try {
    if (!test && !await signedIn(request, env.supabaseUrl, fetcher)) return reply({ error: "Connexion au compte requise" }, 401);
    if (!query) return reply({ error: "Paramètres invalides" }, 400);
    const apiKey = cleanApiKey(env.apiKey);
    if (!apiKey) return reply({ error: "Secret METEO_FRANCE_API_KEY absent" }, 503);

    const network = await cached(catalogCache, "latest", 5 * 60000, async () => latestNetwork(parseXml(
      await requestWcs(fetcher, wcsUrl("GetCapabilities", []), apiKey, maxCatalogBytes), "Capabilities")));
    const times = await cached(timesCache, network.run, 5 * 60000, async () => parseTimes(parseXml(
      await requestWcs(fetcher, wcsUrl("DescribeCoverage", [["coverageid", network.ids[0]]]), apiKey, maxCatalogBytes),
      "CoverageDescriptions"), network.run));
    const meta = { run: network.run, first: times[0].time, last: times[times.length - 1].time, attribution };
    const requested = test && query.time < meta.first ? meta.first : test && query.time > meta.last ? meta.last : query.time;
    const time = times.find(item => item.time === requested);
    if (!time) {
      const reason = requested > meta.last ? "beyond" : requested < meta.first ? "before" : "missing";
      return reply({ ...meta, available: false, reason, time: requested });
    }
    const key = JSON.stringify([network.run, time.time, query.west, query.south, query.east, query.north, query.cols, query.rows]);
    const points = await cached(valuesCache, key, 15 * 60000, () => readValues(network, time, query, apiKey, fetcher));
    if (test) {
      const value = points[points.length - 1];
      return reply({
        zone: "Toulon 43.05 N 5.95 E", reseau: network.run, echeance: time.time,
        hauteur_m: value?.[0] ?? null, direction_provenance_deg: value?.[1] ?? null, periode_moyenne_s: value?.[2] ?? null,
        convention: "direction de provenance (degrés vrais) ; flèche = sens de déplacement", attribution
      });
    }
    if (!samplePoints(query).some(inDomain)) return reply({ ...meta, available: false, reason: "outside", time: time.time });
    return reply({ ...meta, available: true, time: time.time, points });
  } catch (error) {
    const status = error instanceof UpstreamError ? error.status : null;
    console.error("WW3", status ?? (error instanceof Error ? error.name : "erreur"));
    return status === 429
      ? reply({ error: "Quota Météo-France atteint, réessayez dans une minute" }, 429)
      : reply({ error: "Vagues Météo-France indisponibles", ...(status ? { upstream_status: status } : {}) }, 502);
  }
}

if (typeof Deno !== "undefined") {
  Deno.serve((request: Request) => handleRequest(request, {
    apiKey: Deno.env.get("METEO_FRANCE_API_KEY"), supabaseUrl: Deno.env.get("SUPABASE_URL")
  }));
}
