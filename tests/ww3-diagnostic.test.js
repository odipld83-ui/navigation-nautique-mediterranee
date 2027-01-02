const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { stripTypeScriptTypes } = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

const xml = `<?xml version="1.0"?>
<wcs:Capabilities xmlns:wcs="http://www.opengis.net/wcs/2.0" xmlns:ows="http://www.opengis.net/ows/2.0">
  <wcs:Contents>
    <wcs:CoverageSummary><ows:Title>Hauteur &amp; vagues</ows:Title><wcs:CoverageId>HAUTEUR__SURFACE___2027-01-02T06.00.00Z</wcs:CoverageId></wcs:CoverageSummary>
    <wcs:CoverageSummary><ows:Title>Direction</ows:Title><wcs:CoverageId>DIRECTION__SURFACE___2027-01-02T12.00.00Z</wcs:CoverageId></wcs:CoverageSummary>
    <wcs:CoverageSummary><ows:Title>Autre</ows:Title><wcs:CoverageId>UNIDENTIFIED</wcs:CoverageId></wcs:CoverageSummary>
  </wcs:Contents>
</wcs:Capabilities>`;

async function load() {
  const file = path.join(__dirname, "../supabase/functions/ww3-diagnostic/index.ts");
  const source = (await readFile(file, "utf8")).replace(
    "npm:@xmldom/xmldom@0.9.12",
    pathToFileURL(require.resolve("@xmldom/xmldom")).href
  );
  const js = stripTypeScriptTypes(source, { mode: "strip" });
  return import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
}

test("catalogue WCS : titres, couvertures et dernier réseau", async () => {
  const { parseCatalog } = await load();
  assert.deepEqual(parseCatalog(xml), {
    latest_run: "2027-01-02T12:00:00Z",
    coverages: [
      { id: "HAUTEUR__SURFACE___2027-01-02T06.00.00Z", title: "Hauteur & vagues", run: "2027-01-02T06:00:00Z" },
      { id: "DIRECTION__SURFACE___2027-01-02T12.00.00Z", title: "Direction", run: "2027-01-02T12:00:00Z" },
      { id: "UNIDENTIFIED", title: "Autre", run: null }
    ]
  });
  assert.equal(parseCatalog(xml.replace("2027-01-02T12.00.00Z", "2027-02-30T12.00.00Z")).latest_run, "2027-01-02T06:00:00Z");
});

test("refuse les documents incomplets, mal formés ou avec DTD", async () => {
  const { parseCatalog } = await load();
  for (const input of [
    "<wcs:Capabilities",
    '<!DOCTYPE x><x/>',
    xml.replace("<ows:Title>Direction</ows:Title>", ""),
    xml.replace("http://www.opengis.net/wcs/2.0", "http://invalid")
  ]) assert.throws(() => parseCatalog(input));
});

test("nettoie le secret et décrit la clé sans l'exposer", async () => {
  const { cleanApiKey, handleRequest } = await load();
  assert.deepEqual(cleanApiKey(" \r\n aaa.bbb.ccc \n"), { key: "aaa.bbb.ccc", hadBearer: false });
  assert.deepEqual(cleanApiKey("\nBearer aaa.bbb.ccc\r\n"), { key: "aaa.bbb.ccc", hadBearer: true });
  assert.deepEqual(cleanApiKey("Bearerabc"), { key: "Bearerabc", hadBearer: false });
  assert.deepEqual(cleanApiKey(undefined), { key: "", hadBearer: false });

  const original = console.error;
  console.error = () => {};
  try {
    const response = await handleRequest(new Request("https://example.test"), " Bearer aaa.bbb.ccc\n", async (_url, init) => {
      assert.equal(init.headers.apikey, "aaa.bbb.ccc");
      return new Response("Invalid Credentials", { status: 401 });
    });
    const body = await response.text();
    assert.ok(!body.includes("aaa.bbb.ccc"));
    const { key_length, bearer_prefix, jwt_format } = JSON.parse(body);
    assert.deepEqual({ key_length, bearer_prefix, jwt_format }, { key_length: 11, bearer_prefix: "oui", jwt_format: "oui" });
    const blank = await handleRequest(new Request("https://example.test"), " \n", async () => { throw Error("fetch inattendu"); });
    assert.equal(blank.status, 503);
  } finally {
    console.error = original;
  }
});

test("erreurs amont détaillées sans exposition du secret", async () => {
  const { handleRequest } = await load();
  const request = new Request("https://example.test/ww3-diagnostic");
  const secret = "secret-de-test&xyz";
  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args);
  try {
    const missing = await handleRequest(request, undefined, async () => { throw Error("fetch inattendu"); });
    assert.equal(missing.status, 503);
    assert.equal((await missing.json()).error, "Secret METEO_FRANCE_API_KEY absent");
    const failing = await handleRequest(request, secret, async (_url, init) => {
      assert.equal(init.headers.apikey, secret);
      return new Response(JSON.stringify({ message: "Invalid API Key", apikey: secret }), {
        status: 403, headers: { "content-type": "application/json; charset=utf-8" }
      });
    });
    assert.equal(failing.status, 502);
    const diagnostic = await failing.json();
    assert.deepEqual(diagnostic, {
      error: "Catalogue Météo-France indisponible", upstream_status: 403,
      content_type: "application/json", excerpt: "Invalid API Key",
      key_length: secret.length, bearer_prefix: "non", jwt_format: "non"
    });
    assert.deepEqual(logs.at(-1), ["Diagnostic WW3", diagnostic]);
    assert.ok(!JSON.stringify(logs).includes(secret));
    const reflected = await handleRequest(request, secret, async () =>
      new Response(`Unknown failure ${encodeURIComponent(secret)} apikey: ${secret}`, {
        status: 500, headers: { "content-type": `text/${secret}` }
      }));
    const result = await reflected.json();
    assert.equal(result.excerpt, "[contenu masqué]");
    assert.equal(result.content_type, null);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(logs).includes(secret));
  } finally {
    console.error = original;
  }
  const echoed = await handleRequest(request, secret, async () => new Response(xml.replace("Direction", secret)));
  assert.equal(echoed.status, 502);
  assert.ok(!(await echoed.text()).includes(secret));
  const encoded = await handleRequest(request, "a&b", async () => new Response(xml.replace("Direction", "a&amp;b")));
  assert.equal(encoded.status, 502);
  assert.equal((await handleRequest(new Request(request, { method: "POST" }), secret)).status, 405);
});

const latestRun = "2027-01-02T06.00.00Z";
const waveFields = [
  ["ACTUAL_HEIGHT_IDENTIFIER", "Significant height of combined wind waves and swell"],
  ["DIRECTION_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE", "Direction of combined wind waves and swell"],
  ["MEAN_PERIOD_OF_COMBINED_WIND_WAVES_AND_SWELL__WATER_SURFACE", "Mean period of combined wind waves and swell"]
];
const summary = (id, title, run = latestRun) => `<wcs:CoverageSummary><ows:Title>${title}</ows:Title><wcs:CoverageId>${id}___${run}</wcs:CoverageId></wcs:CoverageSummary>`;
const waveCatalog = `<wcs:Capabilities xmlns:wcs="http://www.opengis.net/wcs/2.0" xmlns:ows="http://www.opengis.net/ows/2.0"><wcs:Contents>
${waveFields.map(([id, title]) => summary(id, title)).join("")}
${summary("OLD_HEIGHT", waveFields[0][1], "2027-01-02T00.00.00Z")}
${summary("WIND_WAVE_HEIGHT", "Significant height of wind waves")}
</wcs:Contents></wcs:Capabilities>`;
function describe(id, { coefficients = "0 3600 7200", axis = "time" } = {}) {
  return `<wcs:CoverageDescriptions xmlns:wcs="http://www.opengis.net/wcs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:gmlrgrid="http://www.opengis.net/gml/3.3/rgrid" xmlns:swe="http://www.opengis.net/swe/2.0">
  <wcs:CoverageDescription><wcs:CoverageId>${id}</wcs:CoverageId>
  <gml:boundedBy><gml:EnvelopeWithTimePeriod axisLabels="Lat Long time" srsName="urn:ogc:def:crs:EPSG::4326"><gml:lowerCorner>40 0</gml:lowerCorner><gml:upperCorner>45 10</gml:upperCorner><gml:beginPosition>2027-01-02T06:00:00Z</gml:beginPosition><gml:endPosition>2027-01-02T08:00:00Z</gml:endPosition></gml:EnvelopeWithTimePeriod></gml:boundedBy>
  <gml:GridEnvelope><gml:low>0 0 0</gml:low><gml:high>100 200 2</gml:high></gml:GridEnvelope>
  <gmlrgrid:GeneralGridAxis><gml:axisLabels>${axis}</gml:axisLabels><gmlrgrid:coefficients>${coefficients}</gmlrgrid:coefficients><gml:offsetVector>0 0 1</gml:offsetVector></gmlrgrid:GeneralGridAxis>
  <swe:Quantity definition="wave"><swe:description>Provenance</swe:description><swe:uom code="m"/></swe:Quantity>
  </wcs:CoverageDescription></wcs:CoverageDescriptions>`;
}

test("sélectionne uniquement les titres mer totale du dernier réseau, sans inventer l'identifiant de hauteur", async () => {
  const { parseCatalog, selectFields } = await load();
  const catalog = parseCatalog(waveCatalog);
  const { fields } = selectFields(catalog);
  assert.equal(fields.height.id, `ACTUAL_HEIGHT_IDENTIFIER___${latestRun}`);
  assert.equal(fields.direction.title, waveFields[1][1]);
  assert.equal(fields.period.title, waveFields[2][1]);
  const ambiguous = parseCatalog(waveCatalog.replace("</wcs:Contents>", `${summary("OTHER_HEIGHT", waveFields[0][1])}</wcs:Contents>`));
  assert.equal(selectFields(ambiguous).fields.height, undefined);
  const onlyOldHeight = parseCatalog(waveCatalog.replace(summary(...waveFields[0]), ""));
  assert.equal(selectFields(onlyOldHeight).fields.height, undefined);
});

test("DescribeCoverage : dimensions, unités et échéances explicites sans supposer un axe", async () => {
  const { parseDescription } = await load();
  const parsed = parseDescription(describe("test"), "2027-01-02T06:00:00Z");
  assert.deepEqual(parsed.dimensions, ["Lat", "Long", "time"]);
  assert.deepEqual(parsed.units, ["m"]);
  assert.equal(parsed.extent.lower, "40 0");
  assert.deepEqual(parsed.available_times, ["2027-01-02T06:00:00.000Z", "2027-01-02T07:00:00.000Z", "2027-01-02T08:00:00.000Z"]);
  assert.equal(parsed.quantities[0].description, "Provenance");
  assert.deepEqual(parseDescription(describe("test", { axis: "height" }).replace("0 0 1</gml:offsetVector>", "1 0 0</gml:offsetVector>"), "2027-01-02T06:00:00Z").available_times, []);
  const mappedAxis = describe("test", { axis: "k" });
  assert.equal(parseDescription(mappedAxis, "2027-01-02T06:00:00Z").available_times.length, 3);
  assert.deepEqual(parseDescription(describe("test", { coefficients: "100 200" }), "2027-01-02T06:00:00Z").available_times, []);
  assert.throws(() => parseDescription("<!DOCTYPE x><x/>", "2027-01-02T06:00:00Z"));
});

test("requêtes WCS complètes : secret, axes, échéance, repli GRIB et aucun binaire renvoyé", async () => {
  const { handleRequest } = await load();
  const calls = [];
  const secret = "sample-secret-not-shared";
  const fetcher = async (input, init) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(init.headers.apikey, secret);
    assert.equal(init.redirect, "error");
    if (url.pathname.endsWith("/GetCapabilities")) return new Response(waveCatalog);
    const id = url.searchParams.get("coverageid");
    if (url.pathname.endsWith("/DescribeCoverage")) return new Response(describe(id));
    assert.equal(url.pathname.endsWith("/GetCoverage"), true);
    assert.deepEqual(url.searchParams.getAll("subset").slice(0, 2), ["Lat(43.03,43.07)", "Long(5.93,5.97)"]);
    assert.equal(url.searchParams.getAll("subset")[2], "time(3600)");
    if (url.searchParams.get("format") === "image/tiff") {
      return new Response("Unsupported format", { status: 400, headers: { "content-type": "text/plain" } });
    }
    return new Response(new Uint8Array([71, 82, 73, 66, 42, 43]), { headers: { "content-type": "application/wmo-grib", "content-length": "6" } });
  };
  const originalNow = Date.now;
  Date.now = () => Date.parse("2027-01-02T07:20:00Z");
  let response;
  try {
    response = await handleRequest(new Request("https://example.test"), ` Bearer ${secret} \n`, fetcher);
  } finally {
    Date.now = originalNow;
  }
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(!body.includes(secret));
  const result = JSON.parse(body);
  assert.equal(result.latest_run, "2027-01-02T06:00:00Z");
  assert.equal(Object.keys(result.fields).length, 3);
  assert.equal(calls.filter(url => url.pathname.endsWith("/DescribeCoverage")).length, 3);
  assert.equal(calls.filter(url => url.pathname.endsWith("/GetCoverage")).length, 6);
  for (const field of Object.values(result.fields)) {
    assert.equal(field.test.requests[0].status, 400);
    assert.equal(field.test.requests[1].bytes, 6);
    assert.equal(field.test.requests[1].signature_valid, true);
    assert.equal(field.test.requests[1].headers.content_length, 6);
  }
});

test("sans échéance reconnue, ne demande pas de binaire ; GeoTIFF valide évite GRIB", async () => {
  const { handleRequest } = await load();
  let coverages = 0;
  const response = await handleRequest(new Request("https://example.test"), "a-different-secret", async input => {
    const url = new URL(input), id = url.searchParams.get("coverageid");
    if (url.pathname.endsWith("/GetCapabilities")) return new Response(waveCatalog);
    if (url.pathname.endsWith("/DescribeCoverage")) {
      const description = describe(id, { axis: id.startsWith("ACTUAL_HEIGHT") ? "height" : "time" });
      return new Response(id.startsWith("ACTUAL_HEIGHT") ? description.replace("0 0 1</gml:offsetVector>", "1 0 0</gml:offsetVector>") : description);
    }
    coverages++;
    return new Response(new Uint8Array([73, 73, 42, 0, 1]), { headers: { "content-type": "image/tiff" } });
  });
  const result = await response.json();
  assert.equal(coverages, 2);
  assert.match(result.fields.height.test.skipped, /échéances/);
  assert.equal(result.fields.direction.test.requests.length, 1);
  assert.equal(result.fields.direction.test.requests[0].signature_valid, true);
});
