const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

test("connexion obligatoire, restauration hors ligne et déconnexion", { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, "..");
  const waveRequests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/supabase-config.js") {
      response.setHeader("Content-Type", "application/javascript");
      response.end(`window.SUPABASE_CONFIG = {url: ${JSON.stringify(`http://127.0.0.1:${server.address().port}/mock`)}, anonKey: "test-key"};`);
    } else if (url.pathname.startsWith("/mock/")) {
      response.setHeader("Content-Type", "application/json");
      if (url.pathname.endsWith("/token") || url.pathname.endsWith("/signup")) {
        let body = "";
        request.on("data", chunk => { body += chunk; });
        request.on("end", () => {
          if (JSON.parse(body).password === "incorrect") {
            response.writeHead(400).end(JSON.stringify({ message: "Identifiants invalides" }));
          } else {
            response.end(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600, user: { id: "user-1" } }));
          }
        });
      } else if (url.pathname.endsWith("/navigation_sessions")) {
        const session = { id: "session-1", name: "Ma session", data: { points: [], routes: [], tracks: [], zones: [] }, updated_at: "2027-01-01" };
        response.end(JSON.stringify([session]));
      } else if (url.pathname.endsWith("/ww3-waves")) {
        waveRequests.push(request.headers.authorization);
        const time = url.searchParams.get("time");
        const count = url.searchParams.get("cols") * url.searchParams.get("rows") + 1;
        const meta = { run: new Date(Date.now() - 6 * 3600000).toISOString(), first: new Date(Date.now() - 6 * 3600000).toISOString(), last: new Date(Date.now() + 66 * 3600000).toISOString(), time };
        response.end(JSON.stringify(Date.parse(time) > Date.parse(meta.last)
          ? { ...meta, available: false, reason: "beyond" }
          : { ...meta, available: true, points: Array(count).fill([1.2, 240, 6]) }));
      } else {
        response.end("{}");
      }
    } else {
      const file = path.join(root, url.pathname === "/" ? "index.html" : url.pathname);
      if (!file.startsWith(`${root}${path.sep}`)) {
        response.writeHead(403).end();
        return;
      }
      const contentType = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json" }[path.extname(file)];
      if (contentType) response.setHeader("Content-Type", contentType);
      fs.createReadStream(file).on("error", () => response.writeHead(404).end()).pipe(response);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dsc-nav-test-"));
  const chrome = spawn(process.env.CHROME_BIN || "google-chrome", [
    "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"
  ], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => {
    if (chrome.exitCode === null) {
      chrome.kill("SIGTERM");
      await once(chrome, "exit");
    }
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const browserUrl = await new Promise((resolve, reject) => {
    let output = "";
    chrome.stderr.on("data", chunk => {
      output += chunk;
      const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
    chrome.once("error", reject);
    chrome.once("exit", code => reject(new Error(`Chrome stopped (${code}): ${output}`)));
  });
  const socket = new WebSocket(browserUrl);
  await once(socket, "open");
  t.after(() => socket.close());
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      pending.set(requestId, { resolve, reject });
      socket.send(JSON.stringify({ id: requestId, method, params, sessionId }));
    });
  }
  const target = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async function waitFor(expression) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${expression}`);
  }
  async function navigate() {
    await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` }, sessionId);
    await waitFor('document.readyState === "complete" && !!document.querySelector("#account-dialog")');
  }
  async function submit(password) {
    await evaluate(`document.querySelector("#account-username").value = "marin";
      document.querySelector("#account-password").value = ${JSON.stringify(password)};
      document.querySelector("#account-form").requestSubmit();`);
  }

  await navigate();
  await waitFor('!!navigator.serviceWorker.controller');
  await new Promise(resolve => setTimeout(resolve, 750));
  await waitFor('document.querySelector("#account-dialog").open');
  assert.equal(await evaluate('document.querySelector("#app-shell").hidden'), true);
  assert.equal(await evaluate('document.querySelector("#account-dialog").dispatchEvent(new Event("cancel", {cancelable: true}))'), false);
  assert.equal(await evaluate('indexedDB.databases().then(databases => databases.length)'), 0);
  await submit("incorrect");
  await waitFor('document.querySelector("#account-message").textContent.includes("Identifiants invalides")');
  assert.equal(await evaluate('document.querySelector("#app-shell").hidden'), true);
  await submit("password123");
  await waitFor('!document.querySelector("#app-shell").hidden && !document.querySelector("#account-dialog").open');
  assert.equal(await evaluate('localStorage.getItem("cap-selected-session-user-1")'), "session-1");

  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }, sessionId);
  await send("Emulation.setAutoDarkModeOverride", { enabled: true }, sessionId);
  assert.deepEqual((await evaluate('getComputedStyle(document.querySelector("#overlay")).colorScheme')).split(" ").sort(), ["light", "only"]);
  assert.equal(await evaluate('getComputedStyle(document.documentElement).colorScheme'), "dark");
  await send("Emulation.setAutoDarkModeOverride", { enabled: false }, sessionId);
  await send("Emulation.setEmulatedMedia", { features: [] }, sessionId);

  await evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.open("cap-mediterranee-user-1-session-1");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("points", "readwrite");
      transaction.objectStore("points").put({id: "offline-point", name: "Point en mer", lat: 41, lon: 5});
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => reject(transaction.error);
    };
  })`);
  await evaluate(`const saved = JSON.parse(localStorage.getItem("cap-auth-session"));
    saved.expires_at = 0;
    localStorage.setItem("cap-auth-session", JSON.stringify(saved));`);
  await send("Network.enable", {}, sessionId);
  await send("Network.emulateNetworkConditions", {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0
  }, sessionId);
  await navigate();
  await waitFor('!document.querySelector("#app-shell").hidden');
  assert.equal(await evaluate('document.querySelector("#account-dialog").open'), false);
  assert.equal(await evaluate('document.querySelector("#session-select").value'), "session-1");
  assert.equal(await evaluate('document.body.textContent.includes("Point en mer")'), true);
  await evaluate('window.confirm = () => true; document.querySelector("#account-button").click(); document.querySelector("#logout-button").click()');
  await waitFor('document.querySelector("#app-shell").hidden && document.querySelector("#account-dialog").open');
  assert.equal(await evaluate('localStorage.getItem("cap-auth-session")'), null);
  await navigate();
  await waitFor('document.querySelector("#account-dialog").open');
  assert.equal(await evaluate('document.querySelector("#app-shell").hidden'), true);
  assert.equal(await evaluate('localStorage.getItem("cap-local-sessions")'), null);
  await submit("password123");
  await waitFor('document.querySelector("#account-message").textContent.startsWith("Impossible de se connecter")');
  assert.equal(await evaluate('document.querySelector("#app-shell").hidden'), true);

  await send("Network.emulateNetworkConditions", {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
  }, sessionId);
  await evaluate('document.querySelector("#account-mode-toggle").click()');
  await submit("password123");
  await waitFor('!document.querySelector("#app-shell").hidden && !document.querySelector("#account-dialog").open');

  await evaluate('document.querySelector("#weather-button").click()');
  await waitFor('document.querySelector("#wave-values").textContent.includes("Hs 1.2 m · période moyenne 6.0 s · de 240°")');
  assert.match(await evaluate('document.querySelector("#wave-run").textContent'), /^Modèle édité le .*UTC/);
  assert.equal(await evaluate('document.querySelector("#overlay .forecast-swell text").textContent'), "Hs 1.2 m · 6 s · de 240°");
  assert.match(await evaluate('document.querySelector("#overlay .forecast-swell path").getAttribute("transform")'), /rotate\(60\)/);
  assert.equal(waveRequests.at(-1), "Bearer access");
  assert.equal(await evaluate('performance.getEntriesByType("resource").some(entry => entry.name.includes("wave_height"))'), false);
  await evaluate(`const timeline = document.querySelector("#weather-timeline");
    timeline.value = "100"; timeline.dispatchEvent(new Event("input"));`);
  await waitFor('document.querySelector("#wave-values").textContent.includes("au-delà des échéances")');
  assert.equal(await evaluate('document.querySelector("#overlay .forecast-swell")'), null);
});
