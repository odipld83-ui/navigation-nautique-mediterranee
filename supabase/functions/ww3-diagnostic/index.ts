import { DOMParser } from "npm:@xmldom/xmldom@0.9.12";

const endpoint = "https://public-api.meteofrance.fr/public/wavesmodels/1.0/wcs/MF-NWP-HIGHRES-WW3ARP-001-MED-WCS/GetCapabilities?service=WCS&version=2.0.1";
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
  return { key: prefix ? trimmed.slice(prefix[0].length) : trimmed, hadBearer: prefix !== null };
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
  if (cached && cached.expires > Date.now()) {
    return JSON.stringify(cached.value).includes(apiKey)
      ? reply(invalidCatalog, 502)
      : reply(cached.value, 200);
  }
  try {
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
    const value = parseCatalog(xml);
    if (JSON.stringify(value).includes(apiKey)) throw new Error("Réponse non exploitable");
    cached = { value, expires: Date.now() + cacheDuration };
    return reply(value, 200);
  } catch {
    return reply(invalidCatalog, 502);
  }
}

if (typeof Deno !== "undefined") {
  Deno.serve((request: Request) => handleRequest(request, Deno.env.get("METEO_FRANCE_API_KEY")));
}
