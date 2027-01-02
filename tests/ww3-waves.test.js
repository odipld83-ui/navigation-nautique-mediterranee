const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { stripTypeScriptTypes } = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

async function load() {
  const file = path.join(__dirname, "../supabase/functions/ww3-waves/index.ts");
  const source = (await readFile(file, "utf8"))
    .replace("npm:@xmldom/xmldom@0.9.12", pathToFileURL(require.resolve("@xmldom/xmldom")).href)
    .replace("npm:geotiff@2.1.3", pathToFileURL(require.resolve("geotiff")).href);
  const js = stripTypeScriptTypes(source, { mode: "strip" });
  return import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
}

// GeoTIFF Float64 minimal, nord en haut, comme les pixels 0,01° du WCS.
function geotiff(west, north, width, height, value) {
  const tags = [[256, 3, [width]], [257, 3, [height]], [258, 3, [64]], [259, 3, [1]], [262, 3, [1]], [273, 4, [0]],
    [277, 3, [1]], [278, 3, [height]], [279, 4, [width * height * 8]], [339, 3, [3]],
    [33550, 12, [0.01, 0.01, 0]], [33922, 12, [0, 0, 0, west, north, 0]], [42113, 2, [..."9999\0"].map(c => c.charCodeAt(0))]];
  const sizes = { 2: 1, 3: 2, 4: 4, 12: 8 };
  let extra = 8 + 2 + tags.length * 12 + 4;
  const offsets = tags.map(([, type, values]) => {
    const size = sizes[type] * values.length;
    if (size <= 4) return null;
    const offset = extra;
    extra += size;
    return offset;
  });
  const view = new DataView(new ArrayBuffer(extra + width * height * 8));
  view.setUint16(0, 0x4949, true); view.setUint16(2, 42, true); view.setUint32(4, 8, true); view.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, values], index) => {
    const entry = 10 + index * 12;
    view.setUint16(entry, tag, true); view.setUint16(entry + 2, type, true); view.setUint32(entry + 4, values.length, true);
    let at = offsets[index] ?? entry + 8;
    if (offsets[index]) view.setUint32(entry + 8, at, true);
    for (const item of tag === 273 ? [extra] : values) {
      if (type === 12) view.setFloat64(at, item, true);
      else if (type === 4) view.setUint32(at, item, true);
      else if (type === 3) view.setUint16(at, item, true);
      else view.setUint8(at, item);
      at += sizes[type];
    }
  });
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      view.setFloat64(extra + (row * width + col) * 8, value(north - (row + 0.5) * 0.01, west + (col + 0.5) * 0.01), true);
    }
  }
  return new Uint8Array(view.buffer);
}

const prefixes = ["SIGNIFICANT_HEIGHT", "DIRECTION", "MEAN_PERIOD"].map(name => `${name}_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE`);
const run = new Date(Math.floor(Date.now() / 3600000) * 3600000 - 3 * 3600000);
const suffix = date => date.toISOString().replace(".000Z", "Z").replaceAll(":", ".");
const iso = hours => new Date(run.getTime() + hours * 3600000).toISOString();
// Le réseau suivant n'a qu'un champ publié : il doit être ignoré.
const ids = [...prefixes.map(prefix => `${prefix}___${suffix(run)}`), `${prefixes[0]}___${suffix(new Date(run.getTime() + 6 * 3600000))}`];
const capabilities = `<wcs:Capabilities xmlns:wcs="http://www.opengis.net/wcs/2.0">${ids.map(id => `<wcs:CoverageSummary><wcs:CoverageId>${id}</wcs:CoverageId></wcs:CoverageSummary>`).join("")}</wcs:Capabilities>`;
const hours = Array.from({ length: 73 }, (_, hour) => hour);
const description = `<wcs:CoverageDescriptions xmlns:wcs="http://www.opengis.net/wcs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:g="http://www.opengis.net/gml/3.3/rgrid">
<wcs:CoverageDescription><gml:EnvelopeWithTimePeriod axisLabels="long lat time"><gml:beginPosition>${iso(0)}</gml:beginPosition><gml:endPosition>${iso(72)}</gml:endPosition></gml:EnvelopeWithTimePeriod>
<g:GeneralGridAxis><g:gridAxesSpanned>time</g:gridAxesSpanned><g:coefficients>${hours.map(hour => hour * 3600).join(" ")}</g:coefficients></g:GeneralGridAxis>
</wcs:CoverageDescription></wcs:CoverageDescriptions>`;

const secret = "cle-secrete-de-test";
const env = { apiKey: ` Bearer ${secret}\n`, supabaseUrl: "https://projet.supabase.test" };

function mock(calls, coverageStatus = 200) {
  return async (input, init) => {
    const url = new URL(input);
    calls.push(url);
    if (url.hostname === "projet.supabase.test") return new Response("{}", { status: init.headers.authorization === "Bearer jeton" ? 200 : 401 });
    assert.equal(init.headers.apikey, secret);
    if (url.pathname.endsWith("/GetCapabilities")) return new Response(capabilities);
    if (url.pathname.endsWith("/DescribeCoverage")) return new Response(description);
    if (coverageStatus !== 200) return new Response(secret, { status: coverageStatus });
    const subsets = Object.fromEntries(url.searchParams.getAll("subset").map(item => item.match(/^(\w+)\((.*)\)$/).slice(1)));
    const [south, north] = subsets.lat.split(",").map(Number), [west, east] = subsets.long.split(",").map(Number);
    const field = prefixes.findIndex(prefix => url.searchParams.get("coverageid").startsWith(prefix));
    // Terre simulée à l'ouest de 5°E ; hauteur et période dépendent de la position du pixel.
    return new Response(geotiff(west, north, Math.round((east - west) * 100), Math.round((north - south) * 100),
      (lat, lon) => lon < 5 ? 9999 : [lat - 40, 240, lon][field]));
  };
}

function request(overrides = {}, token = "jeton") {
  const params = { west: 5.5, south: 42, east: 6.5, north: 43, cols: 2, rows: 3, time: iso(5), ...overrides };
  return new Request(`https://projet.supabase.test/functions/v1/ww3-waves?${new URLSearchParams(params)}`,
    { headers: { apikey: "publique", authorization: `Bearer ${token}` } });
}

test("dernier réseau complet, pixel le plus proche, même grille que la carte, sans secret exposé", async () => {
  const { handleRequest, samplePoints, clearCaches } = await load();
  clearCaches();
  const calls = [];
  const response = await handleRequest(request(), env, mock(calls));
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(!body.includes(secret));
  const data = JSON.parse(body);
  assert.equal(data.run, run.toISOString().replace(".000Z", "Z"));
  assert.equal(data.last, iso(72));
  const targets = samplePoints({ west: 5.5, south: 42, east: 6.5, north: 43, cols: 2, rows: 3 });
  assert.equal(data.points.length, 7);
  data.points.forEach(([height, direction, period], index) => {
    assert.ok(Math.abs(height + 40 - targets[index].lat) <= 0.011);
    assert.ok(Math.abs(period - targets[index].lon) <= 0.051);
    assert.equal(direction, 240);
  });
  const coverages = calls.filter(url => url.pathname.endsWith("/GetCoverage"));
  assert.equal(coverages.length, 3);
  assert.ok(coverages[0].searchParams.getAll("subset").includes("time(18000)"));
  const count = calls.length;
  await handleRequest(request(), env, mock(calls));
  assert.equal(calls.length, count, "réponse en cache");
});

test("terre, hors emprise et au-delà des échéances : indisponible sans valeur inventée", async () => {
  const { handleRequest, clearCaches } = await load();
  clearCaches();
  const calls = [];
  const land = await (await handleRequest(request({ west: 3, east: 4 }), env, mock(calls))).json();
  assert.ok(land.points.every(point => point === null));
  const before = calls.length;
  const outside = await (await handleRequest(request({ west: -5, east: 0 }), env, mock(calls))).json();
  assert.deepEqual([outside.available, outside.reason], [false, "outside"]);
  const beyond = await (await handleRequest(request({ time: iso(73) }), env, mock(calls))).json();
  assert.deepEqual([beyond.available, beyond.reason], [false, "beyond"]);
  assert.equal(calls.length, before);
});

test("connexion exigée sauf pour la zone de contrôle de Toulon", async () => {
  const { handleRequest, clearCaches } = await load();
  clearCaches();
  const calls = [];
  assert.equal((await handleRequest(request({}, "faux"), env, mock(calls))).status, 401);
  assert.ok(calls.every(url => url.hostname === "projet.supabase.test"));
  assert.equal((await handleRequest(request({ cols: 99 }), env, mock(calls))).status, 400);
  const toulon = await (await handleRequest(new Request("https://x.test/ww3-waves?test=toulon&west=3&cols=6"), env, mock(calls))).json();
  assert.ok(Math.abs(toulon.hauteur_m - 3.05) <= 0.011);
  assert.equal(toulon.direction_provenance_deg, 240);
  assert.ok(Math.abs(toulon.periode_moyenne_s - 5.95) <= 0.051);
  assert.equal(toulon.echeance, iso(3));
});

test("erreurs amont : quota signalé et secret jamais renvoyé ni journalisé", async () => {
  const { handleRequest, clearCaches } = await load();
  const original = console.error, logs = [];
  console.error = (...args) => logs.push(args);
  try {
    for (const [upstream, status] of [[429, 429], [500, 502]]) {
      clearCaches();
      const response = await handleRequest(request(), env, mock([], upstream));
      assert.equal(response.status, status);
      assert.ok(!(await response.text()).includes(secret));
    }
    assert.ok(!JSON.stringify(logs).includes(secret));
  } finally {
    console.error = original;
  }
});
