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
  const response = await handleRequest(request, secret, async (_url, init) => {
    assert.equal(init.headers.apikey, secret);
    return new Response(xml);
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(!body.includes(secret));
  assert.equal(JSON.parse(body).coverages.length, 3);
  assert.equal((await handleRequest(new Request(request, { method: "POST" }), secret)).status, 405);
});
