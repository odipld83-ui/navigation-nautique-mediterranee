import { DOMParser } from "npm:@xmldom/xmldom@0.9.12";
import type { Document, Element } from "npm:@xmldom/xmldom@0.9.12";

const endpoint = "https://public-api.meteofrance.fr/public/wavesmodels/1.0/wcs/MF-NWP-HIGHRES-WW3ARP-001-MED-WCS/GetCapabilities?service=WCS&version=2.0.1";
const serviceBase = endpoint.split("/GetCapabilities")[0];
const wcsNamespace = "http://www.opengis.net/wcs/2.0";
const owsNamespace = "http://www.opengis.net/ows/2.0";
const maxBytes = 2 * 1024 * 1024;
const cacheDuration = 5 * 60 * 1000;
let cached: { value: Catalog; expires: number } | null = null;

type Catalog = {
  latest_run: string | null;
  coverages: { id: string; title: string; run: string | null }[];
};

function runFromId(id: string): string | null {
  const match = id.match(/___(\d{4}-\d{2}-\d{2}T\d{2})[.:](\d{2})[.:](\d{2})Z(?:_|$)/);
  if (!match) return null;
  const run = `${match[1]}:${match[2]}:${match[3]}Z`;
  const parsed = new Date(run);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === run.replace("Z", ".000Z") ? run : null;
}

export function parseCatalog(xml: string): Catalog {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("DTD non autorisée");
  let invalid = false;
  const parser = new DOMParser({ onError: () => { invalid = true; } });
  const doc = parser.parseFromString(xml, "application/xml");
  if (invalid || doc.documentElement?.localName !== "Capabilities" || doc.documentElement.namespaceURI !== wcsNamespace) {
    throw new Error("Catalogue WCS invalide");
  }
  const summaries = doc.getElementsByTagNameNS(wcsNamespace, "CoverageSummary");
  const coverages: Catalog["coverages"] = [];
  let latestRun: string | null = null;
  for (let i = 0; i < summaries.length; i++) {
    const summary = summaries.item(i);
    if (!summary) continue;
    const id = summary.getElementsByTagNameNS(wcsNamespace, "CoverageId").item(0)?.textContent?.trim();
    const title = summary.getElementsByTagNameNS(owsNamespace, "Title").item(0)?.textContent?.trim();
    if (!id || !title) throw new Error("Couverture incomplète");
    const run = runFromId(id);
    if (run && (!latestRun || run > latestRun)) latestRun = run;
    coverages.push({ id, title, run });
  }
  if (!coverages.length) throw new Error("Catalogue WCS vide");
  return { latest_run: latestRun, coverages };
}

async function readLimited(response: Response): Promise<string> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) throw new Error("Catalogue trop volumineux");
  if (!response.body) throw new Error("Réponse vide");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Catalogue trop volumineux");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel();
  }
}

async function errorExcerpt(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    while (size < 4096) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, 4096 - size);
      size += chunk.length;
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel();
  }
  const known = /\b(?:invalid api key|invalid credentials|invalid token|missing authentication token|authentication failed|unauthorized|forbidden|not found|no matching resource found|too many requests|rate limit exceeded|service unavailable|internal server error|access denied|subscription not found|90\d{4})\b/gi;
  return [...text.matchAll(known)].slice(0, 3).map(match => match[0]).join(" · ") || "[contenu masqué]";
}

function safeContentType(value: string | null, apiKey: string): string | null {
  const type = value?.split(";", 1)[0].trim().toLowerCase() || "";
  if (!/^[a-z0-9!#$&^_.+-]{1,60}\/[a-z0-9!#$&^_.+-]{1,60}$/.test(type)
    || /apikey|authorization|token|secret/.test(type)
    || type.includes(apiKey.toLowerCase())) return null;
  return type;
}

export function cleanApiKey(raw: string | undefined): { key: string; hadBearer: boolean } {
  const trimmed = (raw ?? "").trim();
  const prefix = trimmed.match(/^Bearer\s+/i);
  return { key: (prefix ? trimmed.slice(prefix[0].length) : trimmed).trim(), hadBearer: prefix !== null };
}

type Coverage = Catalog["coverages"][number];
type Field = "height" | "direction" | "period";
const fieldNames: Field[] = ["height", "direction", "period"];

export function selectFields(catalog: Catalog): { fields: Partial<Record<Field, Coverage>>; candidates: Coverage[] } {
  const candidates = catalog.coverages.filter(item => item.run === catalog.latest_run && item.run);
  const fields: Partial<Record<Field, Coverage>> = {};
  for (const field of fieldNames) {
    const matches = candidates.filter(item => {
      const title = item.title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const total = (/wave|vague/.test(title) && /swell|houle/.test(title))
        || /mer totale|combined wind waves and swell/i.test(title);
      if (!total) return false;
      if (field === "height") return /significant|significative/.test(title) && /height|hauteur/.test(title);
      if (field === "direction") return /direction/.test(title) && !/period|periode|height|hauteur/.test(title);
      return /mean|moyenne?/.test(title) && /period|periode/.test(title);
    });
    if (matches.length === 1) fields[field] = matches[0];
  }
  return { fields, candidates: candidates.filter(item => /wave|vague|swell|houle|mer totale/i.test(item.title)) };
}

function elements(node: Element | Document, name: string): Element[] {
  return Array.from(node.getElementsByTagNameNS("*", name));
}

function text(node: Element | Document, name: string): string | null {
  return elements(node, name)[0]?.textContent?.trim().slice(0, 500) || null;
}

function isoDate(value: string): string | null {
  const normalized = value.replace(/T(\d{2})\.(\d{2})\.(\d{2})Z$/, "T$1:$2:$3Z");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(normalized)) return null;
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function parseDescription(xml: string, run: string) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("DTD non autorisée");
  let invalid = false;
  const doc = new DOMParser({ onError: () => { invalid = true; } }).parseFromString(xml, "application/xml");
  if (invalid || doc.documentElement?.localName !== "CoverageDescriptions"
    || doc.documentElement.namespaceURI !== wcsNamespace) throw new Error("Description WCS invalide");
  const descriptions = elements(doc, "CoverageDescription");
  if (descriptions.length !== 1) throw new Error("Description WCS ambiguë");
  const root = descriptions[0];
  const envelope = elements(root, "EnvelopeWithTimePeriod")[0] || elements(root, "Envelope")[0];
  const axes = (envelope?.getAttribute("axisLabels") || "").trim().split(/\s+/).filter(Boolean);
  const begin = text(root, "beginPosition");
  const end = text(root, "endPosition");
  const units = elements(root, "uom").map(item => item.getAttribute("code") || item.getAttribute("href") || item.textContent?.trim() || "").filter(Boolean);
  const gridAxes = elements(root, "GeneralGridAxis").map(axis => ({
    labels: (text(axis, "axisLabels") || text(axis, "gridAxesSpanned") || "").split(/\s+/).filter(Boolean),
    coefficients: (elements(axis, "coefficients")[0]?.textContent?.trim() || "").split(/\s+/).filter(Boolean).slice(0, 1000),
    offset: text(axis, "offsetVector")
  }));
  const timeAxis = axes.find(axis => /^(time|ansi|t)$/i.test(axis));
  const timeIndex = axes.indexOf(timeAxis || "");
  const timeGrid = gridAxes.filter(axis => {
    if (axis.labels.length === 1 && axis.labels[0] === timeAxis) return true;
    const vector = (axis.offset || "").split(/\s+/).map(Number);
    return timeIndex >= 0 && vector.length === axes.length && vector.every(Number.isFinite)
      && vector[timeIndex] !== 0 && vector.every((value, index) => index === timeIndex || value === 0);
  });
  const explicit = elements(root, "timePosition").map(item => isoDate(item.textContent?.trim() || "")).filter((value): value is string => !!value);
  let times = [...new Set(explicit)];
  let timeValues: { time: string; subset: string }[] = times.map(time => ({ time, subset: `"${time.replace(".000Z", "Z")}"` }));
  if (!timeValues.length && timeGrid.length === 1 && timeGrid[0].coefficients.length) {
    const start = Date.parse(run), first = begin && isoDate(begin), last = end && isoDate(end);
    const parsed = timeGrid[0].coefficients.map(value => {
      const seconds = Number(value);
      if (!Number.isFinite(seconds)) return null;
      const timestamp = start + seconds * 1000;
      if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8640000000000000) return null;
      const time = new Date(timestamp).toISOString();
      return { time, subset: value };
    });
    if (first && last && parsed.every(item => item && item.time >= first && item.time <= last)
      && parsed.some(item => item?.time === first) && parsed.some(item => item?.time === last)) {
      timeValues = parsed.filter((item): item is { time: string; subset: string } => !!item);
      times = timeValues.map(item => item.time);
    }
  }
  return {
    coverage_id: text(root, "CoverageId"),
    units: [...new Set(units)],
    quantities: elements(root, "Quantity").map(quantity => ({
      definition: quantity.getAttribute("definition")?.slice(0, 500) || null,
      label: text(quantity, "label"),
      description: text(quantity, "description")
    })),
    dimensions: axes,
    extent: { crs: envelope?.getAttribute("srsName") || null, lower: envelope ? text(envelope, "lowerCorner") : null, upper: envelope ? text(envelope, "upperCorner") : null, begin, end },
    grid: { low: text(root, "low"), high: text(root, "high"), axes: gridAxes },
    available_times: times,
    timeValues
  };
}

function wcsUrl(operation: string, params: [string, string][]): string {
  const url = new URL(`${serviceBase}/${operation}`);
  url.searchParams.set("service", "WCS");
  url.searchParams.set("version", "2.0.1");
  for (const [key, value] of params) url.searchParams.append(key, value);
  return url.toString();
}

async function requestWcs(fetcher: typeof fetch, url: string, apiKey: string): Promise<Response> {
  return await fetcher(url, { headers: { apikey: apiKey, accept: "*/*" }, redirect: "error", signal: AbortSignal.timeout(15000) });
}

async function binaryInfo(response: Response, apiKey: string) {
  let bytes = 0, truncated = false;
  const signature: number[] = [];
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const byte of value.subarray(0, Math.max(0, 4 - signature.length))) signature.push(byte);
        bytes += value.byteLength;
        if (bytes > 8 * 1024 * 1024) { truncated = true; break; }
      }
    } finally { await reader.cancel(); }
  }
  const length = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding");
  return {
    status: response.status, content_type: safeContentType(response.headers.get("content-type"), apiKey),
    bytes, truncated, signature,
    headers: {
      content_length: length && /^\d{1,12}$/.test(length) ? Number(length) : null,
      content_encoding: encoding && /^(gzip|deflate|br|identity)$/i.test(encoding) ? encoding : null
    }
  };
}

async function diagnoseCoverage(coverage: Coverage, run: string, apiKey: string, fetcher: typeof fetch) {
  const response = await requestWcs(fetcher, wcsUrl("DescribeCoverage", [["coverageid", coverage.id]]), apiKey);
  if (!response.ok) {
    await response.body?.cancel();
    return { id: coverage.id, title: coverage.title, describe_status: response.status, error: "DescribeCoverage indisponible" };
  }
  const xml = await readLimited(response);
  const description = parseDescription(xml, run);
  if (description.coverage_id !== coverage.id) throw new Error("Identifiant DescribeCoverage incohérent");
  const { timeValues, ...metadata } = description;
  const lat = metadata.dimensions.find(axis => /^(lat|latitude)$/i.test(axis));
  const lon = metadata.dimensions.find(axis => /^(lon|long|longitude)$/i.test(axis));
  const timeAxis = metadata.dimensions.find(axis => /^(time|ansi|t)$/i.test(axis));
  const nearest = [...timeValues].sort((a, b) => Math.abs(Date.parse(a.time) - Date.now()) - Math.abs(Date.parse(b.time) - Date.now()))[0];
  const requests = [];
  let skipped: string | null = null;
  if (!lat || !lon || !timeAxis || !nearest) {
    skipped = "Axes géographiques ou échéances explicites non reconnus";
  } else {
    const params: [string, string][] = [
      ["coverageid", coverage.id], ["subset", `${lat}(43.03,43.07)`],
      ["subset", `${lon}(5.93,5.97)`], ["subset", `${timeAxis}(${nearest.subset})`]
    ];
    for (const format of ["image/tiff", "application/wmo-grib"]) {
      try {
        const coverageResponse = await requestWcs(fetcher, wcsUrl("GetCoverage", [...params, ["format", format]]), apiKey);
        const info = await binaryInfo(coverageResponse, apiKey);
        const { signature, ...details } = info;
        const signatureValid = format === "image/tiff"
          ? signature.join(",") === "73,73,42,0" || signature.join(",") === "77,77,0,42"
          : signature.join(",") === "71,82,73,66";
        requests.push({ format, ...details, signature_valid: signatureValid });
        if (info.status >= 200 && info.status < 300 && !info.truncated
          && signatureValid && (format === "image/tiff" ? /^(image\/tiff|image\/geotiff)$/.test(info.content_type || "") : /^(application\/wmo-grib|application\/octet-stream)$/.test(info.content_type || ""))) break;
      } catch {
        requests.push({ format, error: "GetCoverage indisponible ou délai dépassé" });
      }
    }
  }
  return { id: coverage.id, title: coverage.title, describe_status: response.status, ...metadata,
    test: { zone: [5.93, 43.03, 5.97, 43.07], time: nearest?.time || null, requests, skipped } };
}

export async function handleRequest(request: Request, secret: string | undefined, fetcher: typeof fetch = fetch): Promise<Response> {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  const reply = (value: unknown, status: number) => new Response(JSON.stringify(value), { status, headers });
  if (request.method !== "GET") return reply({ error: "Méthode non autorisée" }, 405);
  const { key: apiKey, hadBearer } = cleanApiKey(secret);
  const parts = apiKey.split(".");
  const keyInfo = {
    key_length: apiKey.length,
    bearer_prefix: hadBearer ? "oui" : "non",
    jwt_format: parts.length === 3 && parts.every(Boolean) ? "oui" : "non"
  };
  const invalidCatalog = { error: "Catalogue Météo-France indisponible ou invalide", ...keyInfo };
  if (!apiKey) {
    const error = { error: "Secret METEO_FRANCE_API_KEY absent", ...keyInfo };
    console.error("Diagnostic WW3", error);
    return reply(error, 503);
  }
  try {
    let catalog = cached && cached.expires > Date.now() ? cached.value : null;
    if (!catalog) {
      const response = await fetcher(endpoint, {
        headers: { apikey: apiKey, accept: "application/xml" },
        redirect: "error",
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) {
        let excerpt = "[contenu illisible]";
        try {
          excerpt = await errorExcerpt(response);
        } catch {
          // The upstream status remains useful even when its body cannot be read.
        }
        if (excerpt.toLowerCase().includes(apiKey.toLowerCase())) excerpt = "[contenu masqué]";
        const error = {
          error: "Catalogue Météo-France indisponible",
          upstream_status: response.status,
          content_type: safeContentType(response.headers.get("content-type"), apiKey),
          excerpt,
          ...keyInfo
        };
        console.error("Diagnostic WW3", error);
        return reply(error, 502);
      }
      const xml = await readLimited(response);
      if (xml.includes(apiKey)) throw new Error("Réponse non exploitable");
      catalog = parseCatalog(xml);
      if (JSON.stringify(catalog).includes(apiKey)) throw new Error("Réponse non exploitable");
      cached = { value: catalog, expires: Date.now() + cacheDuration };
    }
    if (!catalog.latest_run) return reply({ error: "Aucun réseau reconnu" }, 502);
    const { fields, candidates } = selectFields(catalog);
    const missing = fieldNames.filter(field => !fields[field]);
    if (missing.length) {
      const result = { latest_run: catalog.latest_run, error: "Champs absents ou ambigus", missing, candidates };
      return JSON.stringify(result).includes(apiKey) ? reply(invalidCatalog, 502) : reply(result, 502);
    }
    const results = await Promise.all(fieldNames.map(async field => {
      try {
        return [field, await diagnoseCoverage(fields[field]!, catalog.latest_run!, apiKey, fetcher)] as const;
      } catch {
        return [field, { id: fields[field]!.id, title: fields[field]!.title, error: "Description ou requête WCS invalide ou indisponible" }] as const;
      }
    }));
    const result = { latest_run: catalog.latest_run, fields: Object.fromEntries(results) };
    if (JSON.stringify(result).includes(apiKey)) return reply(invalidCatalog, 502);
    return reply(result, 200);
  } catch {
    return reply(invalidCatalog, 502);
  }
}

if (typeof Deno !== "undefined") {
  Deno.serve((request: Request) => handleRequest(request, Deno.env.get("METEO_FRANCE_API_KEY")));
}
