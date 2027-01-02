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

test("seul l’amont reçoit la clé ; les erreurs restent génériques", async () => {
  const { handleRequest } = await load();
  const request = new Request("https://example.test/ww3-diagnostic");
  const secret = "secret-de-test";
  const failing = await handleRequest(request, secret, async (_url, init) => {
    assert.equal(init.headers.apikey, secret);
    return new Response(secret, { status: 403 });
  });
  assert.equal(failing.status, 502);
  assert.ok(!(await failing.text()).includes(secret));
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
