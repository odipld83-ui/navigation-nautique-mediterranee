(() => {
  "use strict";

  const $ = selector => document.querySelector(selector);
  const map = $("#map");
  const svg = $("#overlay");
  const tileLayer = $("#tiles");
  const stores = ["points", "routes", "tracks", "zones"];
  const ais = { enabled: false, socket: null, vessels: new Map(), sources: { openwaters: new Map(), facha: new Map() }, names: new Map(), desired: "", subscribed: "", bounds: null, timer: null, retry: null, expiry: null, connectTimeout: null, openStatus: "", fachaStatus: "", fachaTimer: null, fachaController: null, fachaSequence: 0, fachaLastRequest: 0 };
  const weather = { wind: false, swell: false, marine: false, samples: [], layers: {}, marineData: {}, view: null, timer: null, controller: null, sequence: 0, timelineStart: 0, markerStart: null, playTimer: null, waves: { cache: new Map(), meta: null, timer: null, controller: null, sequence: 0, requestedAt: 0 } };
  const weatherColors = {
    wind: [{ value: 0, color: "#155f83" }, { value: 10, color: "#166a51" }, { value: 20, color: "#745912" }, { value: 30, color: "#8b420f" }, { value: 40, color: "#982b32" }],
    swell: [{ value: 0, color: "#155f83" }, { value: 1, color: "#166a51" }, { value: 2, color: "#745912" }, { value: 3, color: "#8b420f" }, { value: 5, color: "#982b32" }]
  };
  const parisTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parisOffset = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", timeZoneName: "shortOffset" });
  const parisDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" });
  const aisPositionTypes = new Set(["PositionReport", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "LongRangeAisBroadcastMessage"]);
  const aisMaxAge = 10 * 60 * 1000;
  const state = {
    center: { lat: 41.4, lon: 5.2 }, zoom: 7,
    points: [], routes: [], tracks: [], zones: [], zoneDraft: [], activeTarget: null, activeFeatureTarget: null,
    mode: "pan", routeStart: null, simulated: null, position: null,
    measurement: null, guideOrigin: null,
    heading: null, guide: false, compassMode: false, tracking: false, motionSamples: [],
    trackPoints: [], drag: null, pinch: null, pointers: new Map(), depthSamples: [],
    depthTimer: null, depthRequest: null, depthSequence: 0, lastDepthView: null,
    db: null, dbName: null, watchId: null, networkWatchId: null,
    locationCandidates: { gps: null, network: null }, locationErrors: { gps: null, network: null },
    account: null, authSession: null, sessions: [], sessionId: null,
    authMode: "login", syncTimer: null, syncStatus: new Map(), wrecks: [], selectedWreck: null
  };
  localStorage.removeItem("cap-pending-phone");
  const supabaseConfig = window.SUPABASE_CONFIG || { url: "", anonKey: "" };
  const settings = {
    format: localStorage.getItem("coordinate-format") || "decimal",
    unit: localStorage.getItem("distance-unit") || "nm",
    depth: true,
    seamarks: localStorage.getItem("seamark-toggle") !== "false",
    wrecks: localStorage.getItem("wreck-toggle") === "true"
  };

  function openDatabase(name = state.dbName) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 3);
      request.onupgradeneeded = () => {
        for (const store of stores) {
          if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store, { keyPath: "id" });
        }
        if (!request.result.objectStoreNames.contains("syncmeta")) request.result.createObjectStore("syncmeta", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function probeDepth(point) {
    $("#map-message").textContent = "Interrogation de la bathymétrie…";
    try {
      const sounding = await soundingAt(point);
      $("#map-message").textContent = sounding
        ? `EMODnet · ≈ ${sounding.depth.toFixed(1)} m sous LAT`
        : "Aucune profondeur sous LAT disponible ici.";
    } catch (error) {
      $("#map-message").textContent = error instanceof TypeError || error instanceof SyntaxError
        ? "Bathymétrie indisponible ou réponse illisible."
        : error.message;
    }
  }

  function dbRequest(store, mode, action) {
    return new Promise((resolve, reject) => {
      const transaction = state.db.transaction(store, mode);
      const request = action(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error || request.error || new Error("Erreur de stockage."));
    });
  }

  async function loadData() {
    state.db?.close();
    state.db = await openDatabase();
    [state.points, state.routes, state.tracks, state.zones] = await Promise.all(stores.map(store => dbRequest(store, "readonly", os => os.getAll())));
    renderAll();
  }

  const saveRecord = (store, item) => {
    const owner = state.account?.id;
    return dbRequest(store, "readwrite", os => os.put(item)).then(result => {
      if (owner && state.account?.id === owner) scheduleCloudSync();
      return result;
    });
  };
  const deleteRecord = (store, id) => {
    const owner = state.account?.id;
    return dbRequest(store, "readwrite", os => os.delete(id)).then(result => {
      if (owner && state.account?.id === owner) scheduleCloudSync();
      return result;
    });
  };

  function configuredSupabase() {
    const config = window.SUPABASE_CONFIG || supabaseConfig;
    return Boolean(config.url && config.anonKey);
  }

  function renderAccount() {
    $("#account-button").textContent = state.account
      ? state.account.user_metadata?.username || state.account.username || "Mon compte"
      : "Connexion";
    $("#logout-button").classList.toggle("hidden", !state.account);
    $("#account-username-label").classList.toggle("hidden", !!state.account);
    $("#account-title").textContent = state.account ? "Compte connecté" : state.authMode === "signup" ? "Créer un compte" : "Connexion";
    $("#account-submit").textContent = state.authMode === "signup" ? "Créer mon compte" : "Connexion";
    $("#account-mode-toggle").textContent = state.authMode === "signup" ? "J’ai déjà un compte" : "Créer un compte";
    $("#account-password-label").classList.toggle("hidden", !!state.account);
    $("#account-password").required = !state.account;
    $("#account-submit").classList.toggle("hidden", !!state.account);
    $("#account-mode-toggle").classList.toggle("hidden", !!state.account);
    const select = $("#session-select");
    select.replaceChildren();
    if (!state.sessions.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Aucune session";
      select.appendChild(option);
    }
    for (const session of state.sessions) {
      const option = document.createElement("option");
      option.value = session.id;
      option.textContent = session.name;
      select.appendChild(option);
    }
    select.value = state.sessionId || "";
    const sync = state.syncStatus.get(state.sessionId);
    $("#session-sync-state").textContent = sync?.message || "Session privée · synchronisation en attente";
    $("#sync-now").hidden = !state.account;
    $("#sync-conflict-notice").textContent = state.account ? sync?.notice || "" : "";
    $("#sync-conflict-dismiss").hidden = !state.account || !sync?.notice;
  }

  function saveAuthSession(session) {
    state.authSession = {
      ...session,
      expires_at: Date.now() + Number(session.expires_in || 3600) * 1000
    };
    state.account = session.user;
    state.authMode = "login";
    localStorage.setItem("cap-auth-session", JSON.stringify(state.authSession));
  }

  async function supabaseRequest(path, { method = "GET", body, authenticated = true, prefer } = {}) {
    if (!configuredSupabase()) throw new Error("Connexion indisponible : le projet Supabase n’est pas encore configuré.");
    const config = window.SUPABASE_CONFIG || supabaseConfig;
    if (authenticated && state.authSession?.expires_at < Date.now() + 60000) await refreshAuthSession();
    const headers = { apikey: config.anonKey };
    headers.Authorization = `Bearer ${authenticated ? state.authSession?.access_token || config.anonKey : config.anonKey}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (prefer) headers.Prefer = prefer;
    const response = await fetch(`${config.url.replace(/\/$/, "")}/${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let result = null;
    if (text) {
      try { result = JSON.parse(text); }
      catch { result = text; }
    }
    if (!response.ok) {
      const message = result?.msg || result?.message || result?.error_description || result?.error || `Erreur serveur (${response.status}).`;
      throw new Error(message);
    }
    return result;
  }

  async function refreshAuthSession() {
    if (!state.authSession?.refresh_token) throw new Error("Reconnectez-vous pour synchroniser votre compte.");
    const previousSession = state.authSession;
    const session = await supabaseRequest("auth/v1/token?grant_type=refresh_token", {
      method: "POST", authenticated: false, body: { refresh_token: state.authSession.refresh_token }
    });
    if (state.authSession !== previousSession) throw new Error("Compte modifié pendant la connexion.");
    saveAuthSession({ ...session, user: session.user || state.account });
  }

  function normalizeSnapshot(data) {
    if (!data || stores.some(store => !Array.isArray(data[store]) && !(store === "zones" && data.zones === undefined))) {
      throw new Error("Données de session invalides : synchronisation arrêtée.");
    }
    return Object.fromEntries(stores.map(store => {
      const items = data[store] || [];
      if (items.some(item => !item || typeof item.id !== "string" || !item.id) ||
          new Set(items.map(item => item.id)).size !== items.length) {
        throw new Error(`Données ${store} invalides : synchronisation arrêtée.`);
      }
      return [store, items];
    }));
  }

  function canonical(value) {
    if (value === undefined) return "null";
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }

  function sameRecord(a, b) {
    if (a === undefined || b === undefined) return a === b;
    return canonical(a) === canonical(b);
  }

  function conflictId(store, item) {
    const text = canonical(item);
    let first = 2166136261, second = 2246822519;
    for (let i = 0; i < text.length; i++) {
      first = Math.imul(first ^ text.charCodeAt(i), 16777619);
      second = Math.imul(second ^ text.charCodeAt(i), 3266489917);
    }
    return `conflit:${store}:${item.id}:${(first >>> 0).toString(16)}${(second >>> 0).toString(16).padStart(8, "0")}`;
  }

  function mergeSnapshots(base, local, remote) {
    const merged = {};
    let conflicts = 0;
    for (const store of stores) {
      const toMap = items => new Map(items.map(item => [item.id, item]));
      const before = toMap(base?.[store] || []), here = toMap(local[store]), there = toMap(remote[store]);
      const result = new Map(), occupied = new Map([...before, ...here, ...there]);
      for (const id of new Set([...before.keys(), ...here.keys(), ...there.keys()])) {
        const old = before.get(id), current = here.get(id), server = there.get(id);
        const localChanged = !sameRecord(current, old), remoteChanged = !sameRecord(server, old);
        if (!localChanged || sameRecord(current, server)) {
          if (server) result.set(id, server);
        } else if (!remoteChanged) {
          if (current) result.set(id, current);
        } else {
          conflicts++;
          if (server) result.set(id, server);
          if (current && !server) result.set(id, current);
          if (current && server) {
            const root = conflictId(store, current);
            let copyId = root, suffix = 1, copy;
            do {
              copy = { ...current, id: copyId, name: `${String(current.name || "Élément").slice(0, 70)} (conflit local)` };
              if (!occupied.has(copyId) || sameRecord(occupied.get(copyId), copy)) break;
              copyId = `${root}:${suffix++}`;
            } while (true);
            occupied.set(copyId, copy);
            result.set(copyId, copy);
          }
        }
      }
      merged[store] = [...result.values()];
    }
    return { data: merged, conflicts };
  }

  function readSyncSnapshot(database) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction([...stores, "syncmeta"], "readonly");
      const requests = Object.fromEntries(stores.map(store => [store, transaction.objectStore(store).getAll()]));
      const meta = transaction.objectStore("syncmeta").get("base");
      transaction.oncomplete = () => resolve({
        data: Object.fromEntries(stores.map(store => [store, requests[store].result])),
        base: meta.result?.data || null,
        notice: meta.result?.notice || ""
      });
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("Lecture locale impossible."));
    });
  }

  function commitSyncedSnapshot(database, initial, synced, notice, owner, sessionId) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction([...stores, "syncmeta"], "readwrite");
      const requests = Object.fromEntries(stores.map(store => [store, transaction.objectStore(store).getAll()]));
      const meta = transaction.objectStore("syncmeta").get("base");
      let remaining = stores.length + 1, result;
      const ready = () => {
        if (--remaining) return;
        try {
          ensureSyncReady(owner, sessionId);
          const current = Object.fromEntries(stores.map(store => [store, requests[store].result]));
          const combined = mergeSnapshots(initial, current, synced);
          result = combined;
          for (const store of stores) {
            const objectStore = transaction.objectStore(store);
            objectStore.clear();
            combined.data[store].forEach(item => objectStore.put(item));
          }
          const conflictNotice = combined.conflicts || notice
            ? "Conflit de synchronisation : des versions ont été conservées. Vérifiez les éléments nommés « conflit local » et les suppressions."
            : meta.result?.notice || "";
          transaction.objectStore("syncmeta").put({ key: "base", data: synced, notice: conflictNotice });
          result.notice = conflictNotice;
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
      for (const request of Object.values(requests)) request.onsuccess = ready;
      meta.onsuccess = ready;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("Mise à jour locale impossible."));
    });
  }

  async function activateSession(session) {
    state.sessionId = session.id;
    const owner = state.account.id;
    state.dbName = `cap-mediterranee-${owner}-${session.id}`;
    state.points = [];
    state.routes = [];
    state.tracks = [];
    state.zones = [];
    state.activeTarget = null;
    state.activeFeatureTarget = null;
    state.guide = false;
    state.guideOrigin = null;
    state.measurement = null;
    setMode("pan");
    renderAll();
    localStorage.setItem(`cap-selected-session-${owner}`, session.id);
    await loadData();
    if (state.account) await restoreSessionSyncStatus();
    $("#guide-button").textContent = "◎ Rejoindre ce point";
    renderAccount();
    if (state.account) scheduleCloudSync();
  }

  function cachedCloudSessions(owner) {
    try {
      const cached = JSON.parse(localStorage.getItem(`cap-cloud-sessions-${owner}`) || "[]");
      return Array.isArray(cached) ? cached.filter(session => typeof session?.id === "string" && typeof session?.name === "string") : [];
    } catch {
      return [];
    }
  }

  async function fetchCloudSessions(owner = state.account?.id) {
    const sessions = await supabaseRequest("rest/v1/navigation_sessions?select=id,name,data,updated_at&order=updated_at.desc");
    if (!Array.isArray(sessions) || sessions.some(session =>
      typeof session?.id !== "string" || !session.id || typeof session.name !== "string"
    )) throw new Error("Liste des sessions non reconnue.");
    if (state.account?.id !== owner) throw new Error("Compte modifié pendant la synchronisation.");
    localStorage.setItem(`cap-cloud-sessions-${owner}`, JSON.stringify(sessions.map(({ id, name }) => ({ id, name }))));
    return sessions;
  }

  async function createCloudSession(name) {
    const emptyData = { points: [], routes: [], tracks: [], zones: [] };
    const result = await supabaseRequest("rest/v1/navigation_sessions", {
      method: "POST", body: { name, data: emptyData }, prefer: "return=representation"
    });
    const session = Array.isArray(result) ? result[0] : result;
    if (!session?.id) throw new Error("Le serveur n’a pas renvoyé la nouvelle session.");
    state.sessions = [session, ...state.sessions];
    localStorage.setItem(`cap-cloud-sessions-${state.account.id}`, JSON.stringify(state.sessions.map(({ id, name }) => ({ id, name }))));
    await activateSession(session);
  }

  async function setupAccount(user) {
    state.db?.close();
    state.db = null;
    state.syncStatus.clear();
    state.account = user;
    state.sessions = [];
    state.sessionId = null;
    state.points = [];
    state.routes = [];
    state.tracks = [];
    state.zones = [];
    state.activeTarget = null;
    state.activeFeatureTarget = null;
    state.guide = false;
    state.guideOrigin = null;
    setMode("pan");
    renderAll();
    renderAccount();
    state.sessions = await fetchCloudSessions();
    if (!state.sessions.length) {
      await createCloudSession("Ma session");
    } else {
      const selected = localStorage.getItem(`cap-selected-session-${user.id}`);
      const session = state.sessions.find(item => item.id === selected) || state.sessions[0];
      await activateSession(session);
    }
    unlockApp();
    $("#account-dialog").close();
    $("#account-message").textContent = "";
  }

  function lockApp() {
    $("#app-shell").hidden = true;
    $("[data-close-account]").classList.add("hidden");
    if (!$("#account-dialog").open) $("#account-dialog").showModal();
  }

  function unlockApp() {
    $("#app-shell").hidden = false;
    $("[data-close-account]").classList.remove("hidden");
    updateTiles();
  }

  async function initializeSessions() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem("cap-auth-session") || "null"); }
    catch { saved = null; }
    if (!saved?.user?.id || !saved.access_token || !saved.refresh_token) {
      lockApp();
      return;
    }
    state.authSession = saved;
    state.account = saved.user;
    const selectedId = localStorage.getItem(`cap-selected-session-${saved.user.id}`) || "offline";
    state.sessions = cachedCloudSessions(saved.user.id);
    if (selectedId !== "offline" && !state.sessions.some(session => session.id === selectedId)) {
      state.sessions.push({ id: selectedId, name: "Session enregistrée" });
    }
    state.sessionId = selectedId;
    state.dbName = `cap-mediterranee-${saved.user.id}-${selectedId}`;
    await loadData();
    await restoreSessionSyncStatus();
    renderAccount();
    unlockApp();
    if (!configuredSupabase()) {
      $("#session-sync-state").textContent = "Hors ligne · données privées enregistrées sur cet appareil";
      return;
    }
    try {
      if (saved.expires_at < Date.now() + 60000) await refreshAuthSession();
      const cached = state.sessions;
      state.sessions = await fetchCloudSessions();
      if (!state.sessions.length && selectedId !== "offline") {
        state.sessions = cached;
        renderAccount();
        $("#session-sync-state").textContent = "Session absente du serveur · données locales conservées. Exportez-les.";
      } else if (!state.sessions.length) await createCloudSession("Ma session");
      else {
        const session = state.sessions.find(item => item.id === selectedId);
        if (!session && selectedId !== "offline") {
          state.sessions = [...state.sessions, ...cached.filter(item => item.id === selectedId)];
          renderAccount();
          $("#session-sync-state").textContent = "Session absente du serveur · données locales conservées. Exportez-les.";
          return;
        }
        await activateSession(session || state.sessions[0]);
      }
    } catch (error) {
      $("#session-sync-state").textContent = `Hors ligne · ${error.message}`;
    }
  }

  async function submitAccountForm(event) {
    event.preventDefault();
    const message = $("#account-message");
    if (!configuredSupabase()) {
      message.textContent = "L’authentification sera disponible après la configuration du projet Supabase.";
      return;
    }
    try {
      const username = $("#account-username").value.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username)) {
        throw new Error("Le pseudo doit contenir 3 à 32 caractères : lettres, chiffres, tiret ou soulignement.");
      }
      const password = $("#account-password").value;
      const email = `${username}@users.cap-mediterranee.invalid`;
      const endpoint = state.authMode === "signup" ? "auth/v1/signup" : "auth/v1/token?grant_type=password";
      message.textContent = state.authMode === "signup" ? "Création du compte…" : "Connexion…";
      const result = await supabaseRequest(endpoint, {
        method: "POST",
        authenticated: false,
        body: state.authMode === "signup"
          ? { email, password, data: { username } }
          : { email, password }
      });
      if (!result?.access_token || !result.user?.id) {
        message.textContent = state.authMode === "signup"
          ? "La création n’a pas ouvert de session. Désactivez la confirmation d’e-mail dans Supabase."
          : "Connexion impossible : vérifiez le pseudo et le mot de passe.";
        return;
      }
      saveAuthSession(result);
      try {
        await setupAccount(result.user);
      } catch (error) {
        console.warn("Chargement du compte :", error);
        await initializeSessions();
        $("#account-dialog").close();
      }
    } catch (error) {
      message.textContent = `Impossible de se connecter : ${error.message}`;
    }
  }

  async function logout() {
    if (state.account && state.db) {
      try {
        const snapshot = await readSyncSnapshot(state.db);
        if ((!snapshot.base || !snapshotsEqual(snapshot.data, snapshot.base)) &&
            !window.confirm("Des modifications ne sont peut-être pas synchronisées. Elles resteront sur cet appareil jusqu’à votre prochaine connexion à ce compte. Se déconnecter ?")) return;
      } catch (error) {
        alert(`Impossible de vérifier la synchronisation : ${error.message}`);
        return;
      }
    }
    clearTimeout(state.syncTimer);
    lockApp();
    const accessToken = state.authSession?.access_token;
    state.account = null;
    state.authSession = null;
    localStorage.removeItem("cap-auth-session");
    state.db?.close();
    state.db = null;
    state.points = [];
    state.routes = [];
    state.tracks = [];
    state.zones = [];
    state.sessions = [];
    state.sessionId = null;
    state.activeTarget = null;
    state.activeFeatureTarget = null;
    state.guide = false;
    state.guideOrigin = null;
    renderAll();
    state.syncStatus.clear();
    state.sessionId = null;
    state.sessions = [];
    state.guideOrigin = null;
    state.authMode = "login";
    $("#account-password").value = "";
    $("#account-message").textContent = "";
    renderAccount();
    if (accessToken && configuredSupabase()) {
      const config = window.SUPABASE_CONFIG || supabaseConfig;
      try {
        const response = await fetch(`${config.url.replace(/\/$/, "")}/auth/v1/logout`, {
          method: "POST", headers: { apikey: config.anonKey, Authorization: `Bearer ${accessToken}` }
        });
        if (!response.ok) throw new Error(`Erreur serveur (${response.status}).`);
      } catch (error) {
        console.warn("Déconnexion serveur :", error);
      }
    }
  }

  async function createSession() {
    const name = window.prompt("Nom de la nouvelle session privée :", "Nouvelle session");
    if (!name?.trim()) return;
    await createCloudSession(name.trim());
  }

  async function selectSession(id) {
    if (id === state.sessionId) return;
    const session = state.sessions.find(item => item.id === id);
    if (!session) return;
    try {
      await activateSession(session);
    } catch (error) {
      $("#session-sync-state").textContent = `Impossible d’ouvrir la session : ${error.message}`;
      $("#session-select").value = state.sessionId || "";
    }
  }

  const syncInFlight = new Map();

  function setSyncStatus(owner, sessionId, message, notice) {
    if (state.account?.id !== owner) return;
    state.syncStatus.set(sessionId, { message, notice: notice ?? state.syncStatus.get(sessionId)?.notice ?? "" });
    if (state.sessionId !== sessionId) return;
    $("#session-sync-state").textContent = message;
    $("#sync-conflict-notice").textContent = state.syncStatus.get(sessionId).notice;
    $("#sync-conflict-dismiss").hidden = !state.syncStatus.get(sessionId).notice;
  }

  async function restoreSessionSyncStatus() {
    const owner = state.account?.id, sessionId = state.sessionId, database = state.db;
    if (!owner || !sessionId || !database) return;
    const local = await readSyncSnapshot(database);
    const pending = !local.base || !snapshotsEqual(local.data, local.base);
    const message = !navigator.onLine
      ? "Hors ligne · données conservées sur cet appareil."
      : pending ? "Modifications locales · synchronisation en attente" : "Vérification de la session en attente";
    setSyncStatus(owner, sessionId, message, local.notice);
  }

  function sessionBeingEdited(owner, sessionId) {
    return state.account?.id === owner && state.sessionId === sessionId &&
      (!!state.drag || $("#edit-dialog").open || $("#zone-dialog").open || $("#route-from-point-dialog").open);
  }

  function ensureSyncReady(owner, sessionId) {
    if (state.account?.id !== owner) throw new Error("Compte modifié pendant la synchronisation.");
    if (sessionBeingEdited(owner, sessionId)) {
      const error = new Error("En attente de la fin de la modification.");
      error.retrySoon = true;
      throw error;
    }
  }

  function snapshotsEqual(a, b) {
    return stores.every(store => {
      const left = new Map(a[store].map(item => [item.id, item]));
      const right = new Map(b[store].map(item => [item.id, item]));
      return left.size === right.size && [...left].every(([id, item]) => sameRecord(item, right.get(id)));
    });
  }

  async function performSessionSync(owner, sessionId) {
    ensureSyncReady(owner, sessionId);
    const database = await openDatabase(`cap-mediterranee-${owner}-${sessionId}`);
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        ensureSyncReady(owner, sessionId);
        const local = await readSyncSnapshot(database);
        const rows = await supabaseRequest(`rest/v1/navigation_sessions?id=eq.${encodeURIComponent(sessionId)}&select=id,name,data,updated_at`);
        ensureSyncReady(owner, sessionId);
        const remote = Array.isArray(rows) ? rows[0] : null;
        if (!remote || typeof remote.updated_at !== "string") {
          throw new Error("Session absente ou réponse serveur incomplète. Les données locales sont conservées.");
        }
        const serverData = normalizeSnapshot(remote.data);
        const merged = mergeSnapshots(local.base, local.data, serverData);
        if (!snapshotsEqual(merged.data, serverData)) {
          const filter = `id=eq.${encodeURIComponent(sessionId)}&updated_at=eq.${encodeURIComponent(remote.updated_at)}&select=id`;
          const result = await supabaseRequest(`rest/v1/navigation_sessions?${filter}`, {
            method: "PATCH", body: { data: { ...remote.data, ...merged.data } }, prefer: "return=representation"
          });
          ensureSyncReady(owner, sessionId);
          if (!Array.isArray(result)) throw new Error("Réponse de synchronisation non reconnue.");
          if (!result.length) continue;
        }
        ensureSyncReady(owner, sessionId);
        const finalized = await commitSyncedSnapshot(database, local.data, merged.data, merged.conflicts, owner, sessionId);
        if (state.account?.id === owner && state.sessionId === sessionId && !sessionBeingEdited(owner, sessionId)) {
          [state.points, state.routes, state.tracks, state.zones] = stores.map(store => finalized.data[store]);
          renderAll();
        }
        const pending = !snapshotsEqual(finalized.data, merged.data);
        setSyncStatus(owner, sessionId, pending ? "Modifications locales · synchronisation en attente" : "Session privée · synchronisée", finalized.notice);
        return pending;
      }
      throw new Error("Session modifiée ailleurs pendant la synchronisation. Nouvelle tentative prévue.");
    } finally {
      database.close();
    }
  }

  function syncSession(owner, sessionId) {
    const key = `${owner}:${sessionId}`;
    if (syncInFlight.has(key)) return syncInFlight.get(key);
    const promise = performSessionSync(owner, sessionId).finally(() => syncInFlight.delete(key));
    syncInFlight.set(key, promise);
    return promise;
  }

  async function syncCloudSessions(owner) {
    const remoteSessions = await fetchCloudSessions(owner);
    if (state.account?.id !== owner) return;
    const known = new Set(remoteSessions.map(session => session.id));
    state.sessions = [...remoteSessions, ...state.sessions.filter(session => !known.has(session.id))];
    localStorage.setItem(`cap-cloud-sessions-${owner}`, JSON.stringify(state.sessions.map(({ id, name }) => ({ id, name }))));
    renderAccount();
    let retry = false, retrySoon = false;
    for (const session of [...state.sessions]) {
      if (state.account?.id !== owner) return;
      setSyncStatus(owner, session.id, "Synchronisation…");
      try {
        retrySoon = await syncSession(owner, session.id) || retrySoon;
      } catch (error) {
        retry = true;
        retrySoon = retrySoon || !!error.retrySoon;
        setSyncStatus(owner, session.id, `Non synchronisé · ${error.message}`);
      }
    }
    if (state.account?.id === owner && (retry || retrySoon)) scheduleCloudSync(retrySoon ? 2000 : 30000, retry);
  }

  function scheduleCloudSync(delay = 700, preserveStatus = false) {
    if (!state.account || !state.sessionId) return;
    clearTimeout(state.syncTimer);
    const owner = state.account.id;
    if (!configuredSupabase()) {
      setSyncStatus(owner, state.sessionId, "Non synchronisé · projet Supabase non configuré.");
      return;
    }
    if (!navigator.onLine) {
      setSyncStatus(owner, state.sessionId, "Hors ligne · modifications conservées sur cet appareil.");
      return;
    }

    if (!preserveStatus) setSyncStatus(owner, state.sessionId, "Synchronisation en attente…");
    state.syncTimer = setTimeout(() => {
      syncCloudSessions(owner).catch(error => {
        setSyncStatus(owner, state.sessionId, `Non synchronisé · ${error.message}`);
        if (state.account?.id === owner) scheduleCloudSync(30000, true);
      });
    }, delay);
  }

  async function dismissSyncConflict() {
    const database = state.db, owner = state.account?.id, sessionId = state.sessionId;
    if (!database || !owner || !sessionId) return;
    try {
      await new Promise((resolve, reject) => {
        const transaction = database.transaction("syncmeta", "readwrite");
        const store = transaction.objectStore("syncmeta");
        const request = store.get("base");
        request.onsuccess = () => {
          if (request.result) store.put({ ...request.result, notice: "" });
        };
        transaction.oncomplete = resolve;
        transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("Stockage indisponible."));
      });
      setSyncStatus(owner, sessionId, state.syncStatus.get(sessionId)?.message || "Session privée", "");
    } catch (error) {
      alert(`Impossible de confirmer les conflits : ${error.message}`);
    }
  }
  const uid = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const rad = degrees => degrees * Math.PI / 180;
  const deg = radians => radians * 180 / Math.PI;
  const normalizeBearing = bearing => (bearing % 360 + 360) % 360;

  function distanceMeters(a, b) {
    const p1 = rad(a.lat), p2 = rad(b.lat), dp = rad(b.lat - a.lat), dl = rad(b.lon - a.lon);
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 6371008.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  function bearingBetween(a, b) {
    const p1 = rad(a.lat), p2 = rad(b.lat), dl = rad(b.lon - a.lon);
    return normalizeBearing(deg(Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl))));
  }

  function crossTrackMeters(start, end, position) {
    const angularDistance = distanceMeters(start, position) / 6371008.8;
    const angleDifference = rad(((bearingBetween(start, position) - bearingBetween(start, end) + 540) % 360) - 180);
    return Math.asin(Math.sin(angularDistance) * Math.sin(angleDifference)) * 6371008.8;
  }

  function destination(start, bearing, meters) {
    const d = meters / 6371008.8, theta = rad(bearing), p1 = rad(start.lat), l1 = rad(start.lon);
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(theta));
    const l2 = l1 + Math.atan2(Math.sin(theta) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return { lat: deg(p2), lon: ((deg(l2) + 540) % 360) - 180 };
  }

  const metersToNm = meters => meters / 1852;
  function distanceLabel(meters, unit = settings.unit) {
    return unit === "nm" ? `${metersToNm(meters).toFixed(2)} NQ` : `${Math.round(meters).toLocaleString("fr-FR")} m`;
  }
  function dualDistanceLabel(meters) {
    return `${metersToNm(meters).toFixed(2)} NQ · ${Math.round(meters).toLocaleString("fr-FR")} m`;
  }
  function speedLabel(mps) {
    const knots = mps / 0.514444;
    return `${knots.toFixed(1)} nd`;
  }

  function parseCoordinate(raw) {
    const text = raw.trim().replace(",", ".");
    const match = text.match(/^(-?\d+(?:\.\d+)?)\s*°?\s*(?:(\d+(?:\.\d+)?)\s*['′]?\s*(?:(\d+(?:\.\d+)?)\s*(?:["″])?)?)?\s*([NSEWO])?$/i);
    if (!match) throw new Error("Coordonnée invalide.");
    if (Number(match[2]) >= 60 || Number(match[3]) >= 60) throw new Error("Les minutes et secondes doivent être inférieures à 60.");
    let value = Math.abs(Number(match[1]));
    if (match[2]) value += Number(match[2]) / 60;
    if (match[3]) value += Number(match[3]) / 3600;
    const hemisphere = match[4]?.toUpperCase();
    if (Number(match[1]) < 0 || hemisphere === "S" || hemisphere === "W" || hemisphere === "O") value *= -1;
    return value;
  }

  function formatCoordinate(value, latitude) {
    const hemi = latitude ? (value < 0 ? "S" : "N") : (value < 0 ? "W" : "E");
    const abs = Math.abs(value);
    if (settings.format === "decimal") return `${abs.toFixed(6)}° ${hemi}`;
    let totalSeconds = Math.round(abs * 36000) / 10;
    let degrees = Math.floor(totalSeconds / 3600);
    let remainder = totalSeconds - degrees * 3600;
    let minutes = Math.floor(remainder / 60);
    let seconds = remainder - minutes * 60;
    if (seconds >= 59.95) {
      seconds = 0;
      minutes += 1;
    }
    if (minutes >= 60) {
      minutes = 0;
      degrees += 1;
    }
    if (settings.format === "dm") {
      const minutesDecimal = minutes + seconds / 60;
      return `${degrees}° ${minutesDecimal.toFixed(3)}′ ${hemi}`;
    }
    return `${degrees}° ${minutes}′ ${seconds.toFixed(1)}″ ${hemi}`;
  }

  function project(point, zoom = state.zoom) {
    const scale = 256 * 2 ** zoom;
    const lat = Math.max(-85.05112878, Math.min(85.05112878, point.lat));
    return {
      x: (point.lon + 180) / 360 * scale,
      y: (1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * scale
    };
  }

  function unproject(pixel, zoom = state.zoom) {
    const scale = 256 * 2 ** zoom;
    return {
      lon: pixel.x / scale * 360 - 180,
      lat: deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * pixel.y / scale))))
    };
  }

  function screenPosition(point) {
    const center = project(state.center), p = project(point), rect = map.getBoundingClientRect();
    return { x: p.x - center.x + rect.width / 2, y: p.y - center.y + rect.height / 2 };
  }

  function pointAtScreen(x, y) {
    const center = project(state.center), rect = map.getBoundingClientRect();
    return unproject({ x: center.x + x - rect.width / 2, y: center.y + y - rect.height / 2 });
  }

  function aisStatus(message) {
    ais.openStatus = message;
    renderAisStatus();
  }

  function fachaStatus(message) {
    ais.fachaStatus = message;
    renderAisStatus();
  }

  function renderAisStatus() {
    const message = [ais.openStatus, ais.fachaStatus].filter(Boolean).join(" · ");
    $("#ais-status").textContent = message ? `${message} Ne pas utiliser pour éviter les collisions.` : "";
    $("#ais-status").hidden = !ais.enabled;
  }

  function refreshAisVessels() {
    ais.vessels.clear();
    for (const source of Object.values(ais.sources)) {
      for (const [id, vessel] of source) {
        if (Date.now() - vessel.time > aisMaxAge) {
          source.delete(id);
          continue;
        }
        const previous = ais.vessels.get(id);
        if ((!previous && ais.vessels.size < 500) || (previous && vessel.time > previous.time)) {
          ais.vessels.set(id, vessel);
        }
      }
    }
    if ($("#ais-dialog").open) {
      const id = $("#ais-dialog").dataset.mmsi;
      if (ais.vessels.has(id)) showAisVessel(id);
      else $("#ais-dialog").close();
    }
    renderOverlay();
  }

  function clearAisVessels() {
    Object.values(ais.sources).forEach(source => source.clear());
    ais.vessels.clear();
    ais.names.clear();
    if ($("#ais-dialog").open) $("#ais-dialog").close();
    renderOverlay();
  }

  function disconnectAis() {
    clearTimeout(ais.timer);
    ais.timer = null;
    clearTimeout(ais.retry);
    ais.retry = null;
    clearTimeout(ais.connectTimeout);
    ais.connectTimeout = null;
    clearTimeout(ais.fachaTimer);
    ais.fachaTimer = null;
    ais.fachaSequence++;
    ais.fachaController?.abort();
    ais.fachaController = null;
    ais.fachaView = "";
    ais.fachaStatus = "";
    const socket = ais.socket;
    ais.socket = null;
    ais.subscribed = "";
    if (socket) socket.close();
    clearAisVessels();
  }

  function aisViewBounds() {
    const rect = map.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const nw = pointAtScreen(0, 0), se = pointAtScreen(rect.width, rect.height);
    const bounds = [Math.floor(se.lat * 1000) / 1000, Math.floor(nw.lon * 1000) / 1000,
      Math.ceil(nw.lat * 1000) / 1000, Math.ceil(se.lon * 1000) / 1000];
    if (bounds[0] < -90 || bounds[2] > 90 || bounds[1] < -180 || bounds[3] > 180 ||
        (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) > 100) return null;
    return bounds;
  }

  function scheduleAisView() {
    if (!ais.enabled) return;
    const bounds = aisViewBounds();
    const key = bounds ? bounds.join(",") : "";
    if (key === ais.desired && (ais.socket || ais.retry || ais.timer)) return;
    if (key !== ais.desired) {
      clearTimeout(ais.fachaTimer);
      ais.fachaSequence++;
      ais.fachaController?.abort();
      ais.fachaController = null;
    }
    clearTimeout(ais.timer);
    ais.timer = null;
    ais.desired = key;
    ais.bounds = bounds;
    if (!bounds) {
      disconnectAis();
      aisStatus("AIS : zoomez sur une zone de moins de 100°², sans traverser le 180e méridien.");
      return;
    }
    if (!navigator.onLine) {
      disconnectAis();
      aisStatus("AIS indisponible hors ligne. Aucun bateau affiché.");
      return;
    }
    if (key !== ais.subscribed) {
      aisStatus("AIS : actualisation de la zone · dernières positions conservées temporairement.");
    }
    if (key !== ais.fachaView) {
      ais.fachaView = key;
      scheduleFacha();
    }
    ais.timer = setTimeout(() => { ais.timer = null; connectAis(); }, 1000);
  }

  function scheduleFacha(delay = 1000) {
    clearTimeout(ais.fachaTimer);
    if (!ais.enabled || !ais.bounds || !navigator.onLine) return;
    const bounds = ais.bounds;
    const center = { lat: (bounds[0] + bounds[2]) / 2, lon: (bounds[1] + bounds[3]) / 2 };
    const radius = Math.max(1, Math.ceil(Math.max(
      distanceMeters(center, { lat: bounds[0], lon: bounds[1] }),
      distanceMeters(center, { lat: bounds[2], lon: bounds[3] })
    ) / 1000));
    if (radius > 100) {
      fachaStatus("Facha : zoomez pour une zone de 100 km de rayon maximum.");
      return;
    }
    if (delay < 60000) fachaStatus("Facha : actualisation…");
    const wait = Math.max(delay, 5000 - (Date.now() - ais.fachaLastRequest));
    ais.fachaTimer = setTimeout(() => {
      ais.fachaTimer = null;
      fetchFacha(center, radius);
    }, wait);
  }

  async function fetchFacha(center, radius) {
    const sequence = ++ais.fachaSequence;
    const controller = new AbortController();
    ais.fachaController = controller;
    ais.fachaLastRequest = Date.now();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const url = `https://api.facha.dev/v1/ship/radius/${center.lat.toFixed(4)}/${center.lon.toFixed(4)}/${radius}`;
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("réponse inattendue");
      if (sequence !== ais.fachaSequence || !ais.enabled) return;
      const bounds = ais.bounds, next = new Map();
      let limited = false, received = 0;
      for (const item of data) {
        if (!item || typeof item !== "object") continue;
        const mmsi = String(item.mmsi), time = Date.parse(item.timestamp);
        if (!/^\d{9}$/.test(mmsi) || !Number.isFinite(time) || time > Date.now() + 30000 ||
            Date.now() - time > aisMaxAge || !Number.isFinite(item.latitude) || !Number.isFinite(item.longitude) ||
            item.latitude < bounds[0] || item.latitude > bounds[2] ||
            item.longitude < bounds[1] || item.longitude > bounds[3]) continue;
        const previous = next.get(mmsi) || ais.sources.facha.get(mmsi);
        if (!next.has(mmsi) && next.size >= 500) { limited = true; continue; }
        if (!next.has(mmsi)) received++;
        if (!previous || time > previous.time) {
          next.set(mmsi, { mmsi, lat: item.latitude, lon: item.longitude, time, source: "Facha" });
        } else {
          next.set(mmsi, previous);
        }
        const name = typeof item.name === "string" ? item.name.replace(/[\x00-\x1f\x7f]/g, "").replace(/[@ ]+$/g, "").trim().slice(0, 100) : "";
        const previousName = ais.names.get(mmsi);
        if (name && (!previousName || time > previousName.time) && (previousName || ais.names.size < 1000)) {
          ais.names.set(mmsi, { name, time });
        }
      }
      for (const [mmsi, vessel] of ais.sources.facha) {
        if (next.size >= 500) break;
        if (!next.has(mmsi) && Date.now() - vessel.time <= aisMaxAge) next.set(mmsi, vessel);
      }
      ais.sources.facha = next;
      fachaStatus(`Facha : ${received} position(s) récente(s) reçue(s)${limited ? " · limité à 500" : ""}`);
      refreshAisVessels();
    } catch (error) {
      if (sequence !== ais.fachaSequence || !ais.enabled) return;
      fachaStatus(`Facha indisponible (${error.name === "AbortError" ? "délai dépassé" : error.message}) ; nouvel essai prévu`);
    } finally {
      clearTimeout(timeout);
      if (sequence === ais.fachaSequence) {
        ais.fachaController = null;
        scheduleFacha(60000);
      }
    }
  }

  function connectAis() {
    if (!ais.enabled || !ais.desired || !navigator.onLine) return;
    if (ais.socket?.readyState === WebSocket.OPEN) {
      ais.subscribed = ais.desired;
      ais.socket.send(JSON.stringify({ type: "subscribe", bbox: [ais.bounds], snapshot: true }));
      aisStatus("Open Waters connecté · couverture partielle.");
      return;
    }
    if (ais.socket) return;
    aisStatus("AIS : connexion à Open Waters…");
    const socket = new WebSocket("wss://ais.openwaters.io/v1/stream");
    ais.socket = socket;
    ais.connectTimeout = setTimeout(() => {
      if (ais.socket === socket && socket.readyState !== WebSocket.OPEN) socket.close();
    }, 15000);
    socket.onopen = () => {
      if (ais.socket !== socket) return;
      clearTimeout(ais.connectTimeout);
      ais.connectTimeout = null;
      connectAis();
    };
    socket.onmessage = event => {
      if (ais.socket !== socket) return;
      let data;
      try { data = JSON.parse(event.data); }
      catch {
        aisStatus("AIS : réponse illisible ; nouvelle tentative prévue.");
        socket.close();
        return;
      }
      if (data.type === "error") {
        aisStatus("AIS : abonnement refusé par le fournisseur ; nouvelle tentative prévue.");
        socket.close();
        return;
      }
      if (data.type !== "event" || ais.desired !== ais.subscribed ||
          typeof data.source !== "string" || !data.source.startsWith("station:")) return;
      const mmsi = String(data.mmsi), time = Date.parse(data.time);
      if (!/^\d{9}$/.test(mmsi) || !Number.isFinite(time) || time > Date.now() + 30000) return;
      if (data.msg_type === "ShipStaticData" || data.msg_type === "StaticDataReport") {
        const payload = data.message?.[data.msg_type] || data.message;
        const rawName = data.msg_type === "ShipStaticData" ? payload?.Name : payload?.ReportA?.Name;
        const name = typeof rawName === "string" ? rawName.replace(/[\x00-\x1f\x7f]/g, "").replace(/[@ ]+$/g, "").trim().slice(0, 100) : "";
        const previous = ais.names.get(mmsi);
        if (name && (!previous || time > previous.time) && (previous || ais.names.size < 1000)) {
          ais.names.set(mmsi, { name, time });
          if (ais.vessels.has(mmsi)) {
            if ($("#ais-dialog").open && $("#ais-dialog").dataset.mmsi === mmsi) showAisVessel(mmsi);
            renderOverlay();
          }
        }
        return;
      }
      if (!aisPositionTypes.has(data.msg_type) || !Number.isFinite(data.lat) || !Number.isFinite(data.lon) ||
          Date.now() - time > aisMaxAge ||
          data.lat < ais.bounds[0] || data.lat > ais.bounds[2] || data.lon < ais.bounds[1] || data.lon > ais.bounds[3]) return;
      const previous = ais.sources.openwaters.get(mmsi);
      if (previous && previous.time >= time) return;
      if (!ais.vessels.has(mmsi) && ais.vessels.size >= 500) {
        aisStatus("AIS : affichage limité à 500 bateaux · couverture partielle.");
        return;
      }
      ais.sources.openwaters.set(mmsi, { mmsi, lat: data.lat, lon: data.lon, time, source: "Open Waters" });
      refreshAisVessels();
    };
    socket.onerror = () => {
      if (ais.socket === socket) {
        aisStatus("AIS : connexion impossible ; nouvelle tentative prévue.");
        socket.close();
      }
    };
    socket.onclose = () => {
      if (ais.socket !== socket) return;
      clearTimeout(ais.connectTimeout);
      ais.connectTimeout = null;
      ais.socket = null;
      ais.subscribed = "";
      ais.sources.openwaters.clear();
      refreshAisVessels();
      if (ais.enabled && navigator.onLine) {
        aisStatus("Open Waters déconnecté · nouvel essai prévu.");
        ais.retry = setTimeout(() => { ais.retry = null; scheduleAisView(); }, 15000);
      }
    };
  }

  function toggleAis() {
    ais.enabled = !ais.enabled;
    $("#ais-button").classList.toggle("active", ais.enabled);
    $("#ais-button").setAttribute("aria-pressed", String(ais.enabled));
    $("#ais-credit").hidden = !ais.enabled;
    clearTimeout(ais.timer);
    clearInterval(ais.expiry);
    if (!ais.enabled) {
      ais.desired = "";
      ais.fachaView = "";
      disconnectAis();
      aisStatus("");
      return;
    }
    ais.expiry = setInterval(() => {
      refreshAisVessels();
    }, 30000);
    scheduleAisView();
  }

  function showAisVessel(id) {
    const vessel = ais.vessels.get(id);
    if (!vessel || Date.now() - vessel.time > aisMaxAge) return;
    $("#ais-dialog").dataset.mmsi = id;
    $("#ais-vessel-title").textContent = ais.names.get(id)?.name || "Nom indisponible";
    $("#ais-vessel-details").textContent = `MMSI ${vessel.mmsi}\n${formatCoordinate(vessel.lat, true)} · ${formatCoordinate(vessel.lon, false)}\nSignalement : ${new Date(vessel.time).toLocaleString("fr-FR")}\nSource : ${vessel.source}`;
    if (!$("#ais-dialog").open) $("#ais-dialog").showModal();
  }

  function tileUrl(z, x, y) {
    const max = 2 ** z;
    if (y < 0 || y >= max) return null;
    x = ((x % max) + max) % max;
    return { x, y, max };
  }

  function emodnetUrl(z, x, y) {
    const size = 2 ** z;
    const bounds = tileUrl(z, x, y);
    if (!bounds) return null;
    const world = 20037508.342789244, span = world * 2 / size;
    const minX = -world + bounds.x * span, maxX = minX + span;
    const maxY = world - bounds.y * span, minY = maxY - span;
    const layers = "emodnet:mean,emodnet:contours";
    return `https://ows.emodnet-bathymetry.eu/wms?service=WMS&version=1.1.1&request=GetMap&layers=${encodeURIComponent(layers)}&styles=atlas_land,&srs=EPSG:3857&bbox=${minX},${minY},${maxX},${maxY}&width=256&height=256&format=image/png&transparent=true`;
  }

  function updateTiles() {
    const rect = map.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const center = project(state.center), left = center.x - rect.width / 2, top = center.y - rect.height / 2;
    const firstX = Math.floor(left / 256), lastX = Math.floor((left + rect.width) / 256);
    const firstY = Math.floor(top / 256), lastY = Math.floor((top + rect.height) / 256);
    const frag = document.createDocumentFragment(), z = state.zoom, max = 2 ** z;
    for (let y = firstY; y <= lastY; y++) {
      if (y < 0 || y >= max) continue;
      for (let x = firstX; x <= lastX; x++) {
        const bounds = tileUrl(z, x, y);
        if (!bounds) continue;
        const tile = document.createElement("img");
        tile.className = "tile";
        tile.alt = "";
        tile.draggable = false;
        tile.loading = "lazy";
        tile.style.left = `${x * 256 - left}px`;
        tile.style.top = `${y * 256 - top}px`;
        tile.src = `https://tile.openstreetmap.org/${z}/${bounds.x}/${bounds.y}.png`;
        frag.appendChild(tile);
        if (settings.depth) {
          const depth = document.createElement("img");
          depth.className = "tile";
          depth.alt = "";
          depth.draggable = false;
          depth.style.left = tile.style.left;
          depth.style.top = tile.style.top;
          depth.style.opacity = "0.35";
          depth.src = emodnetUrl(z, x, y);
          frag.appendChild(depth);
        }
        if (settings.seamarks) {
          const sea = document.createElement("img");
          sea.className = "tile";
          sea.alt = "";
          sea.draggable = false;
          sea.style.left = tile.style.left;
          sea.style.top = tile.style.top;
          sea.src = `https://t1.openseamap.org/seamark/${z}/${bounds.x}/${bounds.y}.png`;
          frag.appendChild(sea);
        }
      }
    }
    tileLayer.replaceChildren(frag);
    renderOverlay();
    scheduleSoundings();
    scheduleAisView();
    scheduleWeather();
  }

  function weatherTimestamp(value) {
    const time = new Date(value);
    const offset = parisOffset.formatToParts(time).find(part => part.type === "timeZoneName").value.replace("GMT", "UTC");
    return `${parisTime.format(time)} ${offset}`;
  }

  function weatherColor(layer, value) {
    const stops = weatherColors[layer], last = stops[stops.length - 1];
    if (value >= last.value) return last.color;
    const upperIndex = stops.findIndex(stop => stop.value >= value);
    if (upperIndex <= 0) return stops[0].color;
    const lower = stops[upperIndex - 1], upper = stops[upperIndex];
    const ratio = (value - lower.value) / (upper.value - lower.value);
    const channels = [1, 3, 5].map(index => {
      const start = parseInt(lower.color.slice(index, index + 2), 16);
      const end = parseInt(upper.color.slice(index, index + 2), 16);
      return Math.round(start + (end - start) * ratio).toString(16).padStart(2, "0");
    });
    return `#${channels.join("")}`;
  }

  function initWeatherLegend() {
    for (const layer of ["wind", "swell"]) {
      const stops = weatherColors[layer], max = stops[stops.length - 1].value;
      const legend = $(`#weather-${layer}-scale`);
      legend.style.background = `linear-gradient(to right, ${stops.map(stop => `${stop.color} ${stop.value / max * 100}%`).join(", ")})`;
      $(`#weather-${layer}-ticks`).replaceChildren(...stops.map((stop, index) => {
        const label = document.createElement("span");
        label.textContent = `${stop.value.toLocaleString("fr-FR")}${index === stops.length - 1 ? "+" : ""}`;
        label.style.left = `${stop.value / max * 100}%`;
        return label;
      }));
    }
  }

  function weatherTime() {
    return weather.timelineStart + Number($("#weather-timeline").value) * 3600000;
  }

  function updateWeatherTimeline() {
    const hour = Number($("#weather-timeline").value), time = weatherTime();
    const calendarDay = value => {
      const parts = Object.fromEntries(parisDate.formatToParts(value).map(part => [part.type, part.value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86400000;
    };
    const elapsedDay = calendarDay(time) - calendarDay(weather.timelineStart);
    const dayLabel = elapsedDay === 0 ? "Aujourd’hui" : elapsedDay === 1 ? "Demain" : `Dans ${elapsedDay} jours`;
    $("#weather-timeline-time").textContent = `${dayLabel} · ${weatherTimestamp(time)}${hour === 0 ? " · maintenant" : ""}`;
    $("#weather-timeline").setAttribute("aria-valuetext", `${dayLabel}, ${weatherTimestamp(time)}`);
    if (weather.markerStart !== weather.timelineStart) {
      weather.markerStart = weather.timelineStart;
      $("#weather-day-markers").replaceChildren(...Array.from({ length: 6 }, (_, index) => {
        const label = document.createElement("span");
        const date = new Date(weather.timelineStart + index * 86400000);
        label.textContent = index === 0 ? "Aujourd’hui" : date.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", weekday: "short", day: "numeric", month: "short" });
        return label;
      }));
    }
    $("#weather-play").textContent = weather.playTimer ? "❚❚ Pause" : "▶ Play";
    $("#weather-play").setAttribute("aria-label", weather.playTimer ? "Mettre en pause les prévisions" : "Lire l’évolution des prévisions");
  }

  function weatherValue(sample, layer) {
    const series = sample[layer], hour = weatherTime();
    if (!series) return null;
    const index = series.time.findIndex(time => Date.parse(`${time}Z`) === hour);
    const value = series.value[index], direction = series.direction[index];
    if (index < 0 || !Number.isFinite(value) || value < 0 || !Number.isFinite(direction) || direction < 0 || direction > 360) return null;
    return { value, direction, period: series.period?.[index] };
  }

  function updateWaveReadout() {
    $("#wave-readout").hidden = !weather.swell;
    $("#wave-credit").hidden = !weather.swell;
    if (!weather.swell) return;
    const data = weather.layers.swell;
    const center = data?.time && Date.parse(data.time) === weatherTime() ? data.center : null;
    $("#wave-values").textContent = !data || data.loading ? "Vagues WW3 : chargement…"
      : data.error ? `Vagues WW3 : ${data.error}`
        : center ? `Vagues WW3 au centre : Hs ${center[0].toFixed(1)} m · période moyenne ${center[2].toFixed(1)} s · de ${center[1]}°`
          : "Vagues WW3 au centre : indisponible (terre ou hors emprise)";
    $("#wave-run").textContent = data?.run ? `Modèle édité le ${weatherTimestamp(data.run)}` : "Date d’édition du modèle : non reçue";
  }

  function applyWaves(data) {
    const count = weather.samples.length;
    weather.samples.forEach((sample, index) => {
      const point = data.available && data.points[index];
      if (point) sample.swell = { time: [data.time.replace(/(\.000)?Z$/, "")], value: [point[0]], direction: [point[1]], period: [point[2]] };
      else delete sample.swell;
    });
    const reasons = { outside: "indisponible hors emprise Méditerranée", beyond: "indisponible au-delà des échéances du modèle" };
    weather.layers.swell = data.available
      ? { fetchedAt: data.fetchedAt, run: data.run, time: data.time, center: data.points[count] }
      : { fetchedAt: data.fetchedAt, run: data.run, error: reasons[data.reason] || "indisponible à cette heure" };
    updateWeatherStatus();
    renderOverlay();
  }

  function cancelWaves() {
    clearTimeout(weather.waves.timer);
    weather.waves.controller?.abort();
    weather.waves.sequence++;
  }

  // Les vagues sont chargées pour la seule zone visible et l'échéance affichée (économie de données).
  function loadWaves(delay = 0) {
    const view = weather.view;
    if (!weather.swell || !view || !weather.samples.length) return;
    cancelWaves();
    const sequence = weather.waves.sequence, time = weatherTime(), cols = view.width < 500 ? 2 : 3, rows = 3;
    const northWest = unproject({ x: view.x - view.width / 2, y: view.y - view.height / 2 }, view.zoom);
    const southEast = unproject({ x: view.x + view.width / 2, y: view.y + view.height / 2 }, view.zoom);
    const params = new URLSearchParams({
      west: northWest.lon.toFixed(5), south: southEast.lat.toFixed(5), east: southEast.lon.toFixed(5), north: northWest.lat.toFixed(5),
      cols, rows, time: new Date(time).toISOString()
    }).toString();
    const fresh = entry => entry && Date.now() - entry.fetchedAt < 600000;
    const hit = weather.waves.cache.get(params);
    if (fresh(hit)) return applyWaves(hit);
    const meta = weather.waves.meta;
    if (fresh(meta) && (time > Date.parse(meta.last) || time < Date.parse(meta.first))) {
      return applyWaves({ ...meta, available: false, reason: time > Date.parse(meta.last) ? "beyond" : "before" });
    }
    for (const sample of weather.samples) delete sample.swell;
    weather.layers.swell = { loading: true };
    updateWeatherStatus();
    renderOverlay();
    weather.waves.timer = setTimeout(async () => {
      const controller = new AbortController();
      weather.waves.controller = controller;
      weather.waves.requestedAt = Date.now();
      const timeout = setTimeout(() => controller.abort(), 30000);
      try {
        const config = window.SUPABASE_CONFIG || supabaseConfig;
        if (!configuredSupabase()) throw new Error("service non configuré");
        if (state.authSession?.expires_at < Date.now() + 60000) await refreshAuthSession();
        const response = await fetch(`${config.url.replace(/\/$/, "")}/functions/v1/ww3-waves?${params}`, {
          headers: { apikey: config.anonKey, Authorization: `Bearer ${state.authSession?.access_token}` }, signal: controller.signal
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(response.status === 404 ? "fonction Supabase ww3-waves non déployée" : data?.error || `service indisponible (${response.status})`);
        if (!data || !Number.isFinite(Date.parse(data.run)) || (data.available && (!Array.isArray(data.points) || data.points.length !== cols * rows + 1))) throw new Error("réponse incomplète");
        if (sequence !== weather.waves.sequence) return;
        const entry = { ...data, fetchedAt: Date.now() };
        if (weather.waves.cache.size >= 150) weather.waves.cache.clear();
        weather.waves.cache.set(params, entry);
        weather.waves.meta = { run: data.run, first: data.first, last: data.last, fetchedAt: entry.fetchedAt };
        applyWaves(entry);
      } catch (error) {
        if (sequence !== weather.waves.sequence) return;
        weather.layers.swell = { error: controller.signal.aborted ? "délai dépassé ou réseau indisponible" : error instanceof TypeError ? "réseau ou accès au service indisponible" : error.message || "réseau indisponible" };
        updateWeatherStatus();
        renderOverlay();
      } finally {
        clearTimeout(timeout);
      }
    }, delay);
  }

  function updateWeatherStatus() {
    const enabled = ["wind", "swell"].filter(layer => weather[layer]);
    const active = enabled.length || weather.marine;
    $("#weather-timeline").disabled = !active;
    $("#weather-refresh").disabled = !active;
    $("#weather-play").disabled = !active || (!weather.samples.length && !weather.marineData.current && !weather.marineData.tide);
    updateMarineReadout();
    updateWaveReadout();
    if (!enabled.length) {
      $("#weather-status").textContent = weather.marine
        ? `${marineLayerStatus("current")} · ${marineLayerStatus("tide")} · prévision ${weatherTimestamp(weatherTime())}.`
        : "Activez une couche pour charger les prévisions.";
      $("#weather-map-status").textContent = weather.marine ? `${marineLayerStatus("current")} | ${marineLayerStatus("tide")}` : "";
      $("#weather-map-status").hidden = !weather.marine;
      return;
    }
    const names = { wind: "Vent Open-Meteo", swell: "Vagues WW3" };
    const run = weather.swell && weather.layers.swell?.run;
    const runText = run ? ` · modèle vagues édité le ${weatherTimestamp(run)}` : "";
    const parts = enabled.map(layer => {
      const name = names[layer], data = weather.layers[layer];
      if (!data || data.loading) return `${name} : chargement…`;
      if (data.error) return `${name} : ${data.error}`;
      const count = weather.samples.filter(sample => weatherValue(sample, layer)).length;
      return `${name} : ${count}/${weather.samples.length} points disponibles · chargé ${weatherTimestamp(data.fetchedAt)}${Date.now() - data.fetchedAt > 3600000 ? " · données anciennes, actualisez" : ""}`;
    });
    const time = weatherTime();
    if (weather.marine) parts.push(marineLayerStatus("current"), marineLayerStatus("tide"));
    const status = `${parts.join(" | ")}. Prévision ${weatherTimestamp(time)}${time < Date.now() - 3600000 ? " · échéance passée" : ""}${runText}.${weather.wind ? " Heure du modèle de vent non fournie." : ""}`;
    $("#weather-status").textContent = status;
    const shortStatus = enabled.map(layer => {
      const name = names[layer], data = weather.layers[layer];
      if (!data || data.loading) return `${name} : chargement…`;
      if (data.error) return `${name} : ${data.error}`;
      const count = weather.samples.filter(sample => weatherValue(sample, layer)).length;
      return `${name} : ${count}/${weather.samples.length}${Date.now() - data.fetchedAt > 3600000 ? " ancien" : ""}`;
    });
    if (weather.marine) shortStatus.push(marineLayerStatus("current"), marineLayerStatus("tide"));
    const fetchTimes = enabled.map(layer => weather.layers[layer]?.fetchedAt).filter(Number.isFinite);
    const oldestFetch = fetchTimes.length ? ` · plus ancien chargement ${weatherTimestamp(Math.min(...fetchTimes))}` : "";
    $("#weather-map-status").textContent = `${shortStatus.join(" | ")}${oldestFetch}${time < Date.now() - 3600000 ? " · échéance passée" : ""}${runText}`;
    $("#weather-map-status").hidden = false;
  }

  function marineLayerStatus(kind) {
    const data = weather.marineData[kind];
    const label = kind === "current" ? "Courant" : "Marée";
    if (!data || data.loading) return `${label} : chargement…`;
    if (data.error) return `${label} : ${data.error}`;
    if (kind === "current") {
      const value = weatherValue({ current: data.series }, "current");
      const count = weather.samples.filter(sample => weatherValue(sample, "current")).length;
      return value
        ? `Courant centre : ${(value.value / 1.852).toFixed(1)} nd vers ${Math.round(value.direction) % 360}° · carte ${count}/${weather.samples.length}`
        : `Courant centre indisponible · carte ${count}/${weather.samples.length}`;
    }
    const entry = data.timeline.find(item => item && Date.parse(item.time) === weatherTime());
    const level = entry && Number.isFinite(entry.level) ? `${entry.level.toFixed(2)} m` : "indisponible";
    const position = screenPosition(data), rect = map.getBoundingClientRect();
    const outside = position.x < 0 || position.y < 0 || position.x > rect.width || position.y > rect.height;
    return `Marée ${data.station} : ${level} · réf. ${data.datum}${outside ? " · station hors carte" : ""}`;
  }

  function updateMarineReadout() {
    $("#marine-readout").hidden = !weather.marine;
    if (!weather.marine) return;
    const current = weather.marineData.current;
    const tide = weather.marineData.tide;
    const status = data => !data || data.loading ? "chargement…" : data.error || null;
    const age = data => ` · chargé ${weatherTimestamp(data.fetchedAt)}${Date.now() - data.fetchedAt > 3600000 ? " · données anciennes, actualisez" : ""}`;
    if (status(current)) {
      $("#marine-current").textContent = `Courant Open-Meteo : ${marineLayerStatus("current").replace(/^Courant : /, "")}`;
    } else {
      const value = weatherValue({ current: current.series }, "current");
      $("#marine-current").textContent = value
        ? `Courant Open-Meteo · près du centre ${current.lat.toFixed(3)}°, ${current.lon.toFixed(3)}° : ${(value.value / 1.852).toFixed(1)} nd · vers ${Math.round(value.direction) % 360}° vrai${age(current)}`
        : `Courant Open-Meteo : indisponible à cette heure${age(current)}`;
    }
    if (status(tide)) {
      $("#marine-tide").textContent = `Marée Open Waters · ${marineLayerStatus("tide").replace(/^Marée(?: : )?/, "")}`;
    } else {
      const entry = tide.timeline.find(item => item && Date.parse(item.time) === weatherTime());
      const level = entry && Number.isFinite(entry.level) ? `${entry.level.toFixed(2)} m` : "indisponible à cette heure";
      $("#marine-tide").textContent = `Marée Open Waters · ${tide.station} · à ${tide.distance.toFixed(1)} km du centre : ${level} · référence ${tide.datum}${tide.attribution ? ` · ${tide.attribution}` : ""}${age(tide)}`;
    }
  }

  function stopWeatherPlayback() {
    clearInterval(weather.playTimer);
    weather.playTimer = null;
    $("#weather-play").textContent = "▶ Play";
    $("#weather-play").setAttribute("aria-label", "Lire l’évolution des prévisions");
  }

  function scheduleWeather(force = false) {
    const enabled = weather.wind || weather.swell || weather.marine;
    if (!enabled) {
      cancelWaves();
      clearTimeout(weather.timer);
      weather.controller?.abort();
      weather.sequence++;
      stopWeatherPlayback();
      weather.view = null;
      weather.layers = {};
      weather.samples = [];
      weather.marineData = {};
      updateWeatherTimeline();
      updateWeatherStatus();
      renderOverlay();
      return;
    }
    const rect = map.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const center = project(state.center);
    const view = { x: center.x, y: center.y, zoom: state.zoom, width: rect.width, height: rect.height };
    const old = weather.view;
    if (!force && old && old.zoom === view.zoom && old.width === view.width && old.height === view.height
      && Math.hypot(old.x - view.x, old.y - view.y) < 100) return;
    cancelWaves();
    clearTimeout(weather.timer);
    weather.controller?.abort();
    weather.sequence++;
    weather.view = view;
    weather.samples = [];
    weather.layers = {};
    weather.marineData = {};
    if (!navigator.onLine) {
      for (const layer of ["wind", "swell"]) if (weather[layer]) weather.layers[layer] = { error: "indisponible hors ligne" };
      if (weather.marine) weather.marineData = { current: { error: "indisponible hors ligne" }, tide: { error: "indisponible hors ligne" } };
      updateWeatherStatus();
      renderOverlay();
      return;
    }
    for (const layer of ["wind", "swell"]) if (weather[layer]) weather.layers[layer] = { loading: true };
    if (weather.marine) weather.marineData = { current: { loading: true }, tide: { loading: true } };
    updateWeatherStatus();
    renderOverlay();
    weather.timer = setTimeout(() => loadWeather(view), 700);
  }

  async function loadWeather(view) {
    const controller = new AbortController(), sequence = ++weather.sequence;
    weather.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    const columns = view.width < 500 ? 2 : 3, rows = 3;
    const samples = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const pixel = { x: view.x + (column + 0.5) * view.width / columns - view.width / 2, y: view.y + (row + 0.5) * view.height / rows - view.height / 2 };
        const point = unproject(pixel, view.zoom);
        samples.push({ lat: Math.max(-85, Math.min(85, point.lat)), lon: ((point.lon + 180) % 360 + 360) % 360 - 180 });
      }
    }
    weather.samples = samples;
    const loadWind = async () => {
      const params = new URLSearchParams({
        latitude: samples.map(point => point.lat.toFixed(5)).join(","),
        longitude: samples.map(point => point.lon.toFixed(5)).join(","),
        hourly: "wind_speed_10m,wind_direction_10m",
        forecast_days: "6", timezone: "GMT", cell_selection: "sea", wind_speed_unit: "kn"
      });
      try {
        const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error(`service indisponible (${response.status})`);
        const result = await response.json();
        if (!Array.isArray(result) || result.length !== samples.length) throw new Error("réponse incomplète");
        for (const [index, item] of result.entries()) {
          const hourly = item.hourly;
          if (!hourly || !Array.isArray(hourly.time) || !Array.isArray(hourly.wind_speed_10m) || !Array.isArray(hourly.wind_direction_10m)) throw new Error("réponse incomplète");
          samples[index].wind = { time: hourly.time, value: hourly.wind_speed_10m, direction: hourly.wind_direction_10m };
        }
        if (sequence !== weather.sequence) return;
        weather.layers.wind = { fetchedAt: Date.now() };
      } catch (error) {
        if (sequence !== weather.sequence) return;
        for (const sample of samples) delete sample.wind;
        weather.layers.wind = { error: controller.signal.aborted ? "délai dépassé ou réseau indisponible" : error.message || "réseau indisponible" };
      }
      if (sequence === weather.sequence) {
        updateWeatherStatus();
        renderOverlay();
      }
    };
    const loadMarine = async kind => {
      const point = unproject({ x: view.x, y: view.y }, view.zoom);
      const lat = Math.max(-85, Math.min(85, point.lat));
      const lon = ((point.lon + 180) % 360 + 360) % 360 - 180;
      const currentPoints = [...samples, { lat, lon }];
      const params = kind === "current"
        ? new URLSearchParams({ latitude: currentPoints.map(point => point.lat.toFixed(5)).join(","), longitude: currentPoints.map(point => point.lon.toFixed(5)).join(","), hourly: "ocean_current_velocity,ocean_current_direction", forecast_days: "6", timezone: "GMT", cell_selection: "sea" })
        : new URLSearchParams({ latitude: lat.toFixed(5), longitude: lon.toFixed(5), start: new Date(weather.timelineStart).toISOString(), end: new Date(weather.timelineStart + 121 * 3600000).toISOString(), units: "meters" });
      try {
        const url = kind === "current" ? "https://marine-api.open-meteo.com/v1/marine" : "https://api.openwaters.io/tides/timeline";
        const response = await fetch(`${url}?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error(`service indisponible (${response.status})`);
        const data = await response.json();
        let parsed;
        if (kind === "current") {
          if (!Array.isArray(data) || data.length !== currentPoints.length) throw new Error("réponse incomplète");
          const series = data.map(item => {
            const h = item.hourly;
            if (!h || !Array.isArray(h.time) || !Array.isArray(h.ocean_current_velocity) || !Array.isArray(h.ocean_current_direction) || item.hourly_units?.ocean_current_velocity !== "km/h" || item.hourly_units?.ocean_current_direction !== "°") throw new Error("données ou unités non reconnues");
            return { time: h.time, value: h.ocean_current_velocity, direction: h.ocean_current_direction };
          });
          if (sequence !== weather.sequence) return;
          samples.forEach((sample, index) => { sample.current = series[index]; });
          parsed = { lat, lon, series: series[series.length - 1] };
        } else {
          if (!data.station || typeof data.station.name !== "string" || !data.station.name || !Number.isFinite(data.station.latitude) || Math.abs(data.station.latitude) > 85 || !Number.isFinite(data.station.longitude) || Math.abs(data.station.longitude) > 180 || !Number.isFinite(data.distance) || data.distance < 0 || data.units !== "meters" || typeof data.datum !== "string" || !data.datum || !Array.isArray(data.timeline)) throw new Error("données ou référence non reconnues");
          parsed = { station: data.station.name, lat: data.station.latitude, lon: data.station.longitude, distance: data.distance, datum: data.datum, attribution: typeof data.station.attribution === "string" ? data.station.attribution : "", timeline: data.timeline };
        }
        if (sequence !== weather.sequence) return;
        weather.marineData[kind] = { ...parsed, fetchedAt: Date.now() };
      } catch (error) {
        if (sequence !== weather.sequence) return;
        weather.marineData[kind] = { error: controller.signal.aborted ? "délai dépassé ou réseau indisponible" : error instanceof TypeError ? "réseau ou accès au service indisponible" : error.message || "réseau indisponible" };
      }
      if (sequence === weather.sequence) {
        updateWeatherStatus();
        renderOverlay();
      }
    };
    loadWaves();
    await Promise.all([...(weather.wind ? [loadWind()] : []), ...(weather.marine ? ["current", "tide"].map(loadMarine) : [])]);
    clearTimeout(timeout);
  }

  async function soundingAt(point, signal) {
    const lon = ((point.lon + 180) % 360 + 360) % 360 - 180;
    const delta = 0.001;
    if (Math.abs(lon) > 180 - delta || Math.abs(point.lat) > 90 - delta) return null;
    const params = new URLSearchParams({
      service: "WMS", version: "1.1.1", request: "GetFeatureInfo",
      layers: "emodnet:mean", query_layers: "emodnet:mean",
      styles: "", srs: "EPSG:4326",
      bbox: `${lon - delta},${point.lat - delta},${lon + delta},${point.lat + delta}`,
      width: "101", height: "101", x: "50", y: "50",
      info_format: "application/json", feature_count: "1", format: "image/png"
    });
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 12000);
    try {
      const response = await fetch(`https://ows.emodnet-bathymetry.eu/wms?${params}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`Service bathymétrique indisponible (${response.status}).`);
      const result = await response.json();
      const value = result.features?.[0]?.properties?.Depth;
      return typeof value === "number" && Number.isFinite(value) && value < 0 && value >= -11000 && value !== -9999
        ? { ...point, depth: -value }
        : null;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  function scheduleSoundings() {
    if (!settings.depth || state.zoom < 5) {
      clearTimeout(state.depthTimer);
      state.depthRequest?.abort();
      state.depthSequence++;
      state.lastDepthView = null;
      state.depthSamples = [];
      $("#depth-legend").textContent = "Profondeurs estimées dès le zoom 5";
      renderOverlay();
      return;
    }
    const center = project(state.center), rect = map.getBoundingClientRect();
    const view = { zoom: state.zoom, x: center.x, y: center.y, width: rect.width, height: rect.height };
    const previous = state.lastDepthView;
    if (previous && previous.zoom === view.zoom && previous.width === view.width && previous.height === view.height
      && Math.hypot(previous.x - view.x, previous.y - view.y) < 110) return;
    clearTimeout(state.depthTimer);
    state.depthRequest?.abort();
    state.depthSequence++;
    state.lastDepthView = null;
    state.depthSamples = [];
    renderOverlay();
    state.depthTimer = setTimeout(() => loadSoundings(view), 650);
  }

  async function loadSoundings(view) {
    state.depthRequest?.abort();
    const controller = new AbortController();
    state.depthRequest = controller;
    const sequence = ++state.depthSequence;
    state.lastDepthView = view;
    state.depthSamples = [];
    $("#depth-legend").textContent = "Chargement des profondeurs…";
    renderOverlay();
    const stepX = Math.max(180, view.width / 5), stepY = Math.max(180, view.height / 4);
    const samples = [];
    for (let x = stepX / 2; x < view.width; x += stepX) {
      for (let y = stepY / 2; y < view.height; y += stepY) {
        samples.push(pointAtScreen(x, y));
      }
    }
    const requests = samples.map(point => soundingAt(point, controller.signal).then(sounding => {
      if (sounding && sequence === state.depthSequence && !controller.signal.aborted) {
        state.depthSamples.push(sounding);
        $("#depth-legend").textContent = `EMODnet · ${state.depthSamples.length} estimations · m sous LAT`;
        renderOverlay();
      }
      return sounding;
    }));
    await Promise.allSettled(requests);
    if (sequence !== state.depthSequence || controller.signal.aborted) return;
    if (!state.depthSamples.length) {
      state.lastDepthView = null;
      $("#depth-legend").textContent = "Aucune profondeur reçue · vérifiez le réseau";
    }
    renderOverlay();
  }

  function svgElement(name, attrs = {}) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  }

  function renderOverlay() {
    const rect = map.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
    svg.replaceChildren();
    // Anchor text on physical pixels so that glyphs are not smeared across two of them.
    const ratio = window.devicePixelRatio || 1;
    const snap = value => Math.round(value * ratio) / ratio;
    const snapPosition = position => ({ x: snap(position.x), y: snap(position.y) });
    for (const sample of weather.samples) {
      const pos = snapPosition(screenPosition(sample));
      if (pos.x < 0 || pos.y < 0 || pos.x > rect.width || pos.y > rect.height) continue;
      let offset = 0;
      for (const layer of ["wind", "swell", "current"]) {
        if (!(layer === "current" ? weather.marine : weather[layer])) continue;
        const data = weatherValue(sample, layer);
        if (!data) continue;
        const group = svgElement("g", { transform: `translate(${pos.x} ${pos.y + offset})`, "pointer-events": "none" });
        group.setAttribute("class", `forecast-${layer}`);
        group.appendChild(svgElement("rect", { x: "-18", y: "-13", width: layer === "current" ? "150" : layer === "swell" ? "160" : "130", height: "23", rx: "5", fill: layer === "current" ? "#205681" : weatherColor(layer, data.value) }));
        const arrow = svgElement("path", { d: "M0,-8 L-5,4 L0,1 L5,4 Z", fill: "#fff", transform: `rotate(${(data.direction + (layer === "current" ? 0 : 180)) % 360})` });
        group.appendChild(arrow);
        const label = svgElement("text", { x: "12", y: "4", fill: "#fff", "font-size": "10", "font-weight": "700" });
        label.textContent = layer === "wind"
          ? `Vent ${data.value.toFixed(0)} nd · de ${Math.round(data.direction) % 360}°`
          : layer === "swell"
            ? `Hs ${data.value.toFixed(1)} m · ${data.period.toFixed(0)} s · de ${Math.round(data.direction) % 360}°`
            : `Courant ${(data.value / 1.852).toFixed(1)} nd · vers ${Math.round(data.direction) % 360}°`;
        group.appendChild(label);
        svg.appendChild(group);
        offset += 25;
      }
    }
    const tide = weather.marine && weather.marineData.tide;
    if (tide && !tide.loading && !tide.error) {
      const position = screenPosition(tide);
      const entry = tide.timeline.find(item => item && Date.parse(item.time) === weatherTime());
      if (Number.isFinite(entry?.level) && position.x >= 0 && position.y >= 0 && position.x <= rect.width && position.y <= rect.height) {
        const marker = svgElement("g", { class: "forecast-tide", "pointer-events": "none" });
        marker.appendChild(svgElement("circle", { cx: position.x, cy: position.y, r: "5", fill: "#fff", stroke: "#683996", "stroke-width": "3" }));
        const text = `Marée ${tide.station} : ${entry.level.toFixed(2)} m · ${tide.datum}`;
        const width = Math.min(rect.width, Math.max(150, text.length * 6 + 16));
        const x = Math.max(0, Math.min(rect.width - width, position.x + 8));
        const y = Math.max(0, Math.min(rect.height - 23, position.y - 28));
        marker.appendChild(svgElement("rect", { x, y, width, height: "23", rx: "5", fill: "#683996" }));
        const label = svgElement("text", { x: snap(x + 7), y: snap(y + 15), fill: "#fff", "font-size": "10", "font-weight": "700" });
        label.textContent = text;
        marker.appendChild(label);
        svg.appendChild(marker);
      }
    }
    const drawZone = (vertices, zone = null) => {
      const positions = vertices.map(screenPosition);
      if (positions.length > 1) {
        svg.appendChild(svgElement(zone || vertices.length >= 3 ? "polygon" : "polyline", {
          points: positions.map(pos => `${pos.x},${pos.y}`).join(" "),
          fill: vertices.length >= 3 ? "#eb398933" : "none",
          stroke: "#d51b70", "stroke-width": "3",
          "stroke-dasharray": zone ? "" : "7 5", class: zone ? "zone-polygon" : "zone-draft"
        }));
      }
      positions.forEach((pos, index) => {
        svg.appendChild(svgElement("circle", {
          cx: pos.x, cy: pos.y, r: "8", fill: "#fff2f8", stroke: "#be145e", "stroke-width": "3",
          class: zone ? "interactive zone-handle" : "zone-draft-handle",
          ...(zone ? { "data-type": "zone", "data-id": zone.id, "data-end": index } : {})
        }));
      });
    };
    for (const zone of state.zones) {
      if (!zone.hidden) drawZone(zone.vertices, zone);
    }
    if (state.mode === "zone") drawZone(state.zoneDraft);
    for (const sounding of state.depthSamples) {
      const pos = screenPosition(sounding);
      if (pos.x < 0 || pos.y < 0 || pos.x > rect.width || pos.y > rect.height) continue;
      const label = svgElement("text", {
        x: snap(pos.x), y: snap(pos.y), fill: "#ffffff", "font-size": "12", "font-weight": "800",
        "text-anchor": "middle", "dominant-baseline": "central", stroke: "#073441",
        "stroke-width": "2", "stroke-linejoin": "round", "paint-order": "stroke", class: "sounding-label"
      });
      label.textContent = `≈${sounding.depth.toFixed(1)} m`;
      svg.appendChild(label);
    }
    if (state.measurement) {
      const start = screenPosition(state.measurement.start), end = screenPosition(state.measurement.end);
      svg.appendChild(svgElement("line", {
        x1: start.x, y1: start.y, x2: end.x, y2: end.y,
        stroke: "#db6c32", "stroke-width": "3", "stroke-dasharray": "7 5"
      }));
      for (const [index, point] of [start, end].entries()) {
        svg.appendChild(svgElement("circle", {
          cx: point.x, cy: point.y, r: "8", fill: "#fff5ea", stroke: "#db6c32", "stroke-width": "3",
          class: "interactive measure-handle", "data-type": "measure-handle", "data-end": index
        }));
      }
    }
    for (const route of state.routes) {
      if (route.hidden) continue;
      const a = screenPosition(route.start), b = screenPosition(route.end);
      const line = svgElement("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: "route-line", stroke: "#087a85", "stroke-width": "3", "stroke-dasharray": "8 5" });
      line.addEventListener("dblclick", event => { event.stopPropagation(); editRoute(route); });
      svg.appendChild(line);
      for (const [index, pos] of [[0, a], [1, b]]) {
        const handle = svgElement("circle", { cx: pos.x, cy: pos.y, r: "7", fill: "#ecfff9", stroke: "#087a85", "stroke-width": "3", class: "interactive route-handle", "data-type": "route", "data-id": route.id, "data-end": index });
        svg.appendChild(handle);
      }
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const label = svgElement("text", { x: snap(middle.x + 7), y: snap(middle.y - 7), fill: "#073c45", "font-size": "11", "font-weight": "700", stroke: "#fff", "stroke-width": "1.5", "stroke-linejoin": "round", "paint-order": "stroke" });
      label.textContent = `${route.name} · ${route.bearing.toFixed(0)}° · ${dualDistanceLabel(route.length)}`;
      svg.appendChild(label);
    }
    if (ais.enabled) {
      for (const vessel of ais.vessels.values()) {
        if (Date.now() - vessel.time > aisMaxAge) continue;
        const pos = screenPosition(vessel);
        if (pos.x < -10 || pos.y < -10 || pos.x > rect.width + 10 || pos.y > rect.height + 10) continue;
        const marker = svgElement("g", { class: "interactive ais-marker", "data-type": "ais", "data-id": vessel.mmsi, transform: `translate(${pos.x} ${pos.y})` });
        marker.appendChild(svgElement("circle", { r: "16", fill: "transparent" }));
        marker.appendChild(svgElement("path", { d: "M0,-10 L9,8 L-9,8 Z", fill: "#1859d1", stroke: "#fff", "stroke-width": "2" }));
        const title = svgElement("title");
        title.textContent = `${ais.names.get(vessel.mmsi)?.name || "Nom indisponible"} · MMSI ${vessel.mmsi}`;
        marker.appendChild(title);
        svg.appendChild(marker);
      }
    }
    if (settings.wrecks && state.zoom >= 9) {
      const saved = new Set(state.points.map(point => point.id));
      for (const wreck of state.wrecks) {
        if (saved.has(`wreck:${wreck.id}`)) continue;
        const pos = screenPosition(wreck);
        if (pos.x < -10 || pos.y < -10 || pos.x > rect.width + 10 || pos.y > rect.height + 10) continue;
        const marker = svgElement("g", { class: "interactive wreck-marker", "data-type": "wreck", "data-id": wreck.id, transform: `translate(${pos.x} ${pos.y})` });
        marker.appendChild(svgElement("circle", { r: "8", fill: "#943ca1", stroke: "#fff", "stroke-width": "2" }));
        const title = svgElement("title");
        title.textContent = wreck.name;
        marker.appendChild(title);
        svg.appendChild(marker);
      }
    }
    for (const point of state.points) {
      if (point.hidden) continue;
      const pos = snapPosition(screenPosition(point));
      const selected = point.id === state.activeTarget;
      const marker = svgElement("g", { class: "interactive", "data-type": "point", "data-id": point.id, transform: `translate(${pos.x} ${pos.y})` });
      marker.appendChild(svgElement("circle", { r: selected ? "10" : "8", fill: selected ? "#f09b47" : "#08a38d", stroke: "#fff", "stroke-width": "2" }));
      const label = svgElement("text", { x: "12", y: "4", fill: "#10343e", "font-size": "11", "font-weight": "700", stroke: "#fff", "stroke-width": "1.5", "stroke-linejoin": "round", "paint-order": "stroke", "pointer-events": "none" });
      label.textContent = point.name;
      marker.appendChild(label);
      svg.appendChild(marker);
    }
    if (state.position) {
      const pos = screenPosition(state.position);
      const location = svgElement("g", { transform: `translate(${pos.x} ${pos.y})`, "pointer-events": "none" });
      location.appendChild(svgElement("circle", { r: "13", fill: "#258bff", opacity: ".2" }));
      location.appendChild(svgElement("circle", { r: "6", fill: "#258bff", stroke: "#fff", "stroke-width": "2" }));
      if (state.heading !== null) {
        const arrow = svgElement("path", { d: "M0,-19 L-5,-7 L0,-10 L5,-7 Z", fill: "#176bc7", transform: `rotate(${state.heading})` });
        location.appendChild(arrow);
      }
      svg.appendChild(location);
    }
  }

  function renderAll() {
    updateTiles();
    renderLists();
    updateNavigation();
  }

  function safeLink(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  }

  function showWreck(wreck) {
    state.selectedWreck = wreck;
    $("#wreck-title").textContent = wreck.name;
    $("#wreck-coordinates").textContent = `${formatCoordinate(wreck.lat, true)} · ${formatCoordinate(wreck.lon, false)}`;
    $("#wreck-depth").textContent = Number.isFinite(wreck.clearance_m)
      ? `SHOM : brassiage ${wreck.clearance_m} m (${wreck.clearance_quality || "qualité non précisée"}), au-dessus du point haut, pas profondeur du fond.`
      : Number.isFinite(wreck.max_depth_m)
        ? `Profondeur indiquée par la source : ${wreck.max_depth_m} m · à vérifier`
        : "Profondeur non indiquée dans ce catalogue.";
    $("#wreck-position-note").textContent = wreck.position_note || "";
    $("#wreck-reference").textContent = wreck.source_id ? `${wreck.source} · ${wreck.source_id}` : `Source : ${wreck.source}`;
    const url = safeLink(wreck.source_ref) || safeLink(wreck.website);
    const source = $("#wreck-source");
    source.classList.toggle("hidden", !url);
    if (url) source.href = url;
    const infoUrl = safeLink(wreck.website);
    const info = $("#wreck-info");
    info.classList.toggle("hidden", !infoUrl || infoUrl === url);
    if (infoUrl) info.href = infoUrl;
    const saved = state.points.some(point => point.id === `wreck:${wreck.id}`);
    $("#save-wreck").disabled = saved || !state.db;
    $("#save-wreck").textContent = saved ? "Déjà dans mes points" : "Ajouter à mes points";
    if (!$("#wreck-dialog").open) $("#wreck-dialog").showModal();
  }

  function renderWreckList() {
    const list = $("#wreck-list");
    list.replaceChildren();
    const query = $("#wreck-search").value.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const matches = state.wrecks.filter(wreck => wreck.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().includes(query));
    for (const wreck of matches.slice(0, 30)) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = wreck.name;
      button.addEventListener("click", () => showWreck(wreck));
      list.appendChild(button);
    }
    if (state.wrecks.length) $("#wreck-status").textContent = matches.length > 30
      ? `${matches.length} résultats · affinez la recherche pour voir les autres.`
      : `${matches.length} résultat(s) · touchez un nom pour le situer ou l’ajouter.`;
  }

  async function loadWrecks() {
    const files = ["./wrecks-mediterranean.json", "./wrecks-shom-mediterranean.json"];
    const results = await Promise.allSettled(files.map(async file => {
      const response = await fetch(file);
      if (!response.ok) throw new Error(`${file} : erreur ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.sites)) throw new Error(`${file} : catalogue non reconnu`);
      return data.sites;
    }));
    const loaded = results.filter(result => result.status === "fulfilled");
    if (!loaded.length) throw new Error("Aucun catalogue disponible.");
    state.wrecks = loaded.flatMap(result => result.value);
    const missing = results.flatMap((result, index) => {
      if (result.status === "fulfilled") return [];
      console.error(`Catalogue ${files[index]} indisponible :`, result.reason);
      return [index === 0 ? "Submersion" : "SHOM"];
    });
    $("#wreck-warning").textContent = missing.length ? `Catalogue incomplet : ${missing.join(", ")} indisponible. Rechargez en ligne.` : "";
    $("#wreck-count").textContent = String(state.wrecks.length);
    renderWreckList();
    renderOverlay();
  }

  async function saveWreck() {
    const wreck = state.selectedWreck;
    if (!wreck || !state.db) return;
    const id = `wreck:${wreck.id}`;
    if (state.points.some(point => point.id === id)) return;
    const button = $("#save-wreck");
    button.disabled = true;
    try {
      const point = { id, name: wreck.name, lat: wreck.lat, lon: wreck.lon,
        sourceUrl: safeLink(wreck.source_ref) || safeLink(wreck.website),
        infoUrl: safeLink(wreck.website), sourceName: wreck.source, sourceId: wreck.source_id,
        wreckDepth: wreck.max_depth_m, clearance: wreck.clearance_m,
        clearanceQuality: wreck.clearance_quality, positionNote: wreck.position_note };
      await saveRecord("points", point);
      state.points.push(point);
      $("#wreck-dialog").close();
      renderAll();
    } catch (error) {
      button.disabled = false;
      alert(`Impossible d’ajouter ce point : ${error.message}`);
    }
  }

  async function toggleVisibility(store, item, button) {
    button.disabled = true;
    try {
      const updated = { ...item, hidden: !item.hidden };
      await saveRecord(store, updated);
      item.hidden = updated.hidden;
      renderOverlay();
      renderLists();
    } catch (error) {
      button.disabled = false;
      alert(`Impossible de modifier la visibilité : ${error.message}`);
    }
  }

  function renderLists() {
    $("#points-count").textContent = state.points.length;
    const pointsList = $("#points-list");
    pointsList.replaceChildren();
    if (!state.points.length) pointsList.innerHTML = '<p class="muted small">Aucun point enregistré.</p>';
    for (const point of state.points) {
      const row = document.createElement("div");
      row.className = "data-row";
      row.innerHTML = `<div class="data-name"><strong></strong><small></small></div><button class="tiny-button visibility-button"></button><button class="tiny-button edit-button">Éditer</button><button class="tiny-button delete-button" aria-label="Supprimer le point">×</button>`;
      row.querySelector("strong").textContent = point.name;
      row.querySelector("small").textContent = `${formatCoordinate(point.lat, true)} · ${formatCoordinate(point.lon, false)}`;
      row.querySelector(".data-name").addEventListener("click", () => { state.center = { lat: point.lat, lon: point.lon }; state.zoom = Math.max(state.zoom, 9); selectTarget(point); updateTiles(); });
      const visibility = row.querySelector(".visibility-button");
      visibility.textContent = point.hidden ? "Afficher" : "Masquer";
      visibility.setAttribute("aria-label", `${point.hidden ? "Afficher" : "Masquer"} le point ${point.name} sur la carte`);
      visibility.addEventListener("click", () => toggleVisibility("points", point, visibility));
      row.querySelector(".edit-button").addEventListener("click", () => editPoint(point));
      row.querySelector(".delete-button").addEventListener("click", () => removePoint(point.id));
      pointsList.appendChild(row);
    }
    $("#zones-count").textContent = state.zones.length;
    const zonesList = $("#zones-list");
    zonesList.replaceChildren();
    if (!state.zones.length) zonesList.innerHTML = '<p class="muted small">Aucune zone enregistrée.</p>';
    for (const zone of state.zones) {
      const row = document.createElement("div");
      row.className = "data-row";
      row.innerHTML = '<div class="data-name"><strong></strong><small></small></div><button class="tiny-button visibility-button"></button><button class="tiny-button edit-button">Éditer</button><button class="tiny-button delete-button" aria-label="Supprimer la zone">×</button>';
      row.querySelector("strong").textContent = zone.name;
      row.querySelector("small").textContent = `${zone.vertices.length} sommets`;
      row.querySelector(".data-name").addEventListener("click", () => {
        state.center = zone.vertices[0];
        state.zoom = Math.max(state.zoom, 9);
        updateTiles();
      });
      const visibility = row.querySelector(".visibility-button");
      visibility.textContent = zone.hidden ? "Afficher" : "Masquer";
      visibility.setAttribute("aria-label", `${zone.hidden ? "Afficher" : "Masquer"} la zone ${zone.name} sur la carte`);
      visibility.addEventListener("click", () => toggleVisibility("zones", zone, visibility));
      row.querySelector(".edit-button").addEventListener("click", () => editZone(zone));
      row.querySelector(".delete-button").addEventListener("click", () => deleteZone(zone));
      zonesList.appendChild(row);
    }
    const routesList = $("#routes-list");
    routesList.replaceChildren();
    if (!state.routes.length) {
      routesList.innerHTML = '<div class="list-empty">Aucun rail créé pour le moment.</div>';
    } else {
      for (const route of state.routes) {
        const row = document.createElement("div");
        row.className = "route-row";
        row.innerHTML = `<div class="route-name"><strong></strong><small></small></div><button class="tiny-button visibility-button"></button><button class="tiny-button edit-button">Éditer</button><button class="tiny-button delete-button">×</button>`;
        row.querySelector("strong").textContent = route.name;
        row.querySelector("small").textContent = `${route.bearing.toFixed(1)}° · ${dualDistanceLabel(route.length)}`;
        row.querySelector(".route-name").addEventListener("click", () => { state.center = { lat: (route.start.lat + route.end.lat) / 2, lon: (route.start.lon + route.end.lon) / 2 }; state.zoom = Math.max(state.zoom, 9); updateTiles(); });
        const visibility = row.querySelector(".visibility-button");
        visibility.textContent = route.hidden ? "Afficher" : "Masquer";
        visibility.setAttribute("aria-label", `${route.hidden ? "Afficher" : "Masquer"} le rail ${route.name} sur la carte`);
        visibility.addEventListener("click", () => toggleVisibility("routes", route, visibility));
        row.querySelector(".edit-button").addEventListener("click", () => editRoute(route));
        const remove = row.querySelector(".delete-button");
        remove.setAttribute("aria-label", `Supprimer le rail ${route.name}`);
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          if (!await removeRoute(route.id)) remove.disabled = false;
        });
        routesList.appendChild(row);
      }
    }
    const tracksList = $("#tracks-list");
    tracksList.replaceChildren();
    for (const track of state.tracks) {
      const row = document.createElement("div");
      row.className = "data-row";
      row.innerHTML = `<div class="data-name"><strong></strong><small></small></div><button class="tiny-button delete-button">×</button>`;
      row.querySelector("strong").textContent = track.name;
      row.querySelector("small").textContent = `${track.points.length} positions · ${new Date(track.createdAt).toLocaleString("fr-FR")}`;
      row.querySelector(".delete-button").addEventListener("click", async () => {
        await deleteRecord("tracks", track.id);
        state.tracks = state.tracks.filter(item => item.id !== track.id);
        renderLists();
      });
      tracksList.appendChild(row);
    }
    renderOverlay();
  }

  function activeDestination() {
    const target = state.activeFeatureTarget;
    if (target?.kind === "route") {
      const route = state.routes.find(item => item.id === target.id);
      return route ? { ...(target.index === 0 ? route.start : route.end), name: `${route.name} · ${target.index === 0 ? "départ" : "sortie"}` } : null;
    }
    if (target?.kind === "zone") {
      const zone = state.zones.find(item => item.id === target.id);
      return zone?.vertices[target.index] ? { ...zone.vertices[target.index], name: `${zone.name} · sommet ${target.index + 1}` } : null;
    }
    if (target?.kind === "measure") {
      return { ...target.position, name: `Azimut · ${target.index === 0 ? "départ" : "arrivée"}` };
    }
    return state.points.find(point => point.id === state.activeTarget);
  }

  function updateNavigation() {
    const position = state.position;
    $("#position-readout").textContent = position ? `${formatCoordinate(position.lat, true)} ${formatCoordinate(position.lon, false)}` : "Position indisponible";
    $("#motion-readout").textContent = position ? `${position.speed != null ? speedLabel(position.speed) : "—"} / ${position.heading != null ? `${position.heading.toFixed(0)}°` : "—"}` : "—";
    const target = activeDestination();
    if (!target && (state.activeTarget || state.activeFeatureTarget)) {
      state.activeTarget = null;
      state.activeFeatureTarget = null;
      state.guide = false;
      state.guideOrigin = null;
    }
    $("#target-empty").classList.toggle("hidden", !!target);
    $("#target-details").classList.toggle("hidden", !target);
    $("#guide-button").textContent = state.guide ? "✓ Ouvrir le guidage" : "◎ Démarrer le guidage";
    $("#guidance-target-name").textContent = target?.name || "Choisissez un point";
    $("#guidance-rose").style.transform = `rotate(${-state.heading || 0}deg)`;
    $("#guidance-heading").textContent = state.heading == null
      ? "Orientation du téléphone indisponible · flèche nord-haut"
      : `Cap du bateau ${state.heading.toFixed(0)}°`;
    if (target) {
      $("#target-name").textContent = target.name;
      if (position) {
        const bearing = bearingBetween(position, target), meters = distanceMeters(position, target);
        $("#target-bearing").textContent = `${bearing.toFixed(1)}°`;
        $("#target-distance").textContent = dualDistanceLabel(meters);
        $("#guide-bearing").textContent = `${bearing.toFixed(0)}°`;
        $("#guide-distance").textContent = dualDistanceLabel(meters);
        $("#guide-arrow").style.transform = `rotate(${bearing}deg)`;
        $("#guidance-needle").style.transform = `rotate(${bearing - (state.heading || 0)}deg)`;
        $("#guidance-bearing").textContent = `${bearing.toFixed(0)}°`;
        $("#guidance-distance").textContent = dualDistanceLabel(meters);
        $("#guidance-speed").textContent = position.speed == null ? "—" : speedLabel(position.speed);
        if (state.guide && !state.guideOrigin) state.guideOrigin = { lat: position.lat, lon: position.lon };
        const error = state.guideOrigin ? crossTrackMeters(state.guideOrigin, target, position) : null;
        $("#guidance-cross-track").textContent = error == null
          ? state.guide ? "En attente du GPS" : "Lancez le guidage"
          : `${dualDistanceLabel(Math.abs(error))} ${Math.abs(error) < 1 ? "" : error > 0 ? "à droite" : "à gauche"}`.trim();
        $("#guide-state").textContent = state.guide ? "Guidage actif" : "Prêt";
        $("#guidance-state").textContent = state.guide ? "Guidage actif" : "Destination sélectionnée";
      } else {
        $("#target-bearing").textContent = "—";
        $("#target-distance").textContent = "GPS requis";
        $("#guide-bearing").textContent = "—°";
        $("#guide-distance").textContent = "Activez le GPS";
        $("#guidance-bearing").textContent = "—°";
        $("#guidance-distance").textContent = "GPS requis";
        $("#guidance-speed").textContent = "—";
        $("#guidance-cross-track").textContent = "GPS requis";
        $("#guidance-needle").style.transform = "rotate(0deg)";
        $("#guide-state").textContent = state.guide ? "Guidage actif · GPS requis" : "GPS requis";
        $("#guidance-state").textContent = state.guide ? "Guidage actif · GPS requis" : "Activez le GPS pour commencer";
      }
    } else {
      $("#guide-bearing").textContent = "—°";
      $("#guide-distance").textContent = "Choisissez une destination";
      $("#guide-state").textContent = "Inactif";
      $("#guidance-bearing").textContent = "—°";
      $("#guidance-distance").textContent = "—";
      $("#guidance-speed").textContent = position?.speed == null ? "—" : speedLabel(position.speed);
      $("#guidance-cross-track").textContent = "—";
      $("#guidance-needle").style.transform = "rotate(0deg)";
      $("#guidance-state").textContent = "Sélectionnez un point sur la carte";
    }
    renderOverlay();
  }

  function selectTarget(point) {
    state.activeTarget = point.id;
    state.activeFeatureTarget = null;
    state.guide = false;
    state.guideOrigin = null;
    $("#guide-button").textContent = "◎ Démarrer le guidage";
    $("#map-message").textContent = `Destination : ${point.name}`;
    renderAll();
  }

  function requestCompassPermission() {
    state.compassMode = true;
    $("#compass-button").classList.add("active");
    if (window.DeviceOrientationEvent && typeof window.DeviceOrientationEvent.requestPermission === "function") {
      window.DeviceOrientationEvent.requestPermission().then(result => {
        if (result !== "granted") $("#guidance-heading").textContent = "Accès à la boussole refusé · flèche nord-haut";
      }).catch(error => console.warn("Permission boussole :", error));
    }
  }

  function showGuidance(start = false, requestPermission = true) {
    const target = activeDestination();
    if (start && target && !state.guide) {
      state.guide = true;
      state.guideOrigin = state.position ? { lat: state.position.lat, lon: state.position.lon } : null;
    }
    if (requestPermission) requestCompassPermission();
    renderAll();
    if (!$("#guidance-dialog").open) $("#guidance-dialog").showModal();
  }

  function updateMeasureReadout() {
    const readout = $("#measure-readout");
    const visible = state.mode === "measure" && !!state.measurement;
    readout.classList.toggle("hidden", !visible);
    if (!visible) return;
    const meters = distanceMeters(state.measurement.start, state.measurement.end);
    $("#measure-bearing").textContent = `${bearingBetween(state.measurement.start, state.measurement.end).toFixed(1)}°`;
    $("#measure-distance").textContent = dualDistanceLabel(meters);
    $("#create-measure-point").disabled = meters < 1;
  }

  async function createMeasuredPoint() {
    if (!state.measurement || distanceMeters(state.measurement.start, state.measurement.end) < 1) return;
    const point = {
      id: uid(), name: `Point ${state.points.length + 1}`,
      lat: state.measurement.end.lat, lon: state.measurement.end.lon
    };
    state.points.push(point);
    await saveRecord("points", point);
    state.activeTarget = point.id;
    state.activeFeatureTarget = null;
    state.guide = true;
    state.guideOrigin = state.position ? { lat: state.position.lat, lon: state.position.lon } : null;
    state.measurement = null;
    $("#guide-button").textContent = "✓ Ouvrir le guidage";
    setMode("pan");
    renderAll();
    showGuidance(true);
  }

  async function createPoint(latlon) {
    const point = { id: uid(), name: `Point ${state.points.length + 1}`, lat: latlon.lat, lon: latlon.lon };
    state.points.push(point);
    await saveRecord("points", point);
    state.activeTarget = point.id;
    state.activeFeatureTarget = null;
    setMode("pan");
    renderAll();
    editPoint(point);
  }

  async function markCurrentPosition() {
    const button = $("#quick-point-button");
    const status = $("#quick-point-status");
    const feedback = $("#quick-point-feedback");
    const pressedAt = Date.now();
    const database = state.db;
    const sessionId = state.sessionId;
    const owner = state.account?.id;
    const simulated = state.simulated ? { ...state.simulated } : null;
    let saved = false;
    button.disabled = true;
    button.textContent = simulated ? "Enregistrement…" : "Recherche…";
    feedback.hidden = false;
    status.textContent = simulated ? "Enregistrement de la position simulée…" : "Recherche d’une nouvelle position…";
    try {
      if (!database || !sessionId) throw new Error("Stockage de la session indisponible : aucun point enregistré.");
      let latitude, longitude, accuracy;
      if (simulated) {
        latitude = simulated.lat;
        longitude = simulated.lon;
      } else {
        if (!navigator.geolocation) throw new Error("Localisation indisponible sur cet appareil : aucun point enregistré.");
        const position = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, error => {
            reject(new Error(error.code === 1
              ? "Accès à la localisation refusé : aucun point enregistré."
              : "Position indisponible ou délai dépassé : aucun point enregistré."));
          }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
        });
        ({ latitude, longitude, accuracy } = position.coords);
        if (!Number.isFinite(position.timestamp) || Date.now() - position.timestamp > 30000) {
          throw new Error("Position reçue trop ancienne : aucun point enregistré. Réessayez.");
        }
        if (state.simulated) throw new Error("La position simulée a été activée : aucun point enregistré. Réessayez.");
      }
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        throw new Error("Position reçue invalide : aucun point enregistré.");
      }
      if (state.db !== database || state.sessionId !== sessionId) {
        throw new Error("La session a changé : aucun point enregistré. Réessayez.");
      }
      const point = {
        id: uid(), name: `Position${simulated ? " simulée" : ""} ${new Date(pressedAt).toLocaleString("fr-FR")}`,
        lat: latitude, lon: longitude
      };
      await new Promise((resolve, reject) => {
        const transaction = database.transaction("points", "readwrite");
        transaction.objectStore("points").put(point);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error("Erreur de stockage."));
        transaction.onabort = () => reject(transaction.error || new Error("Enregistrement annulé."));
      });
      saved = true;
      if (owner && state.account?.id === owner) scheduleCloudSync();
      if (state.db !== database || state.sessionId !== sessionId) {
        status.textContent = "Point enregistré dans la session précédente sur cet appareil.";
      } else {
        state.points.push(point);
        renderAll();
        const precision = simulated ? "Position simulée, pas une position GPS réelle." : Number.isFinite(accuracy) && accuracy >= 0
          ? `Précision estimée : ±${Math.ceil(accuracy)} m.`
          : "Précision inconnue.";
        status.textContent = `Point enregistré : ${point.name}. ${precision}`;
      }
    } catch (error) {
      status.textContent = saved
        ? "Point enregistré, mais son affichage a échoué. Rechargez la page."
        : error?.message?.includes("aucun point enregistré")
          ? error.message
          : `Aucun point enregistré : ${error?.message || "erreur inconnue."}`;
    } finally {
      button.disabled = false;
      button.textContent = "● Marquer";
    }
  }

  function editPoint(point) {
    $("#dialog-title").textContent = "Modifier le point";
    $("#point-fields").classList.remove("hidden");
    $("#route-fields").classList.add("hidden");
    $("#point-name").required = true;
    $("#point-lat").required = true;
    $("#point-lon").required = true;
    $("#route-name").required = false;
    $("#route-start-lat").required = false;
    $("#route-start-lon").required = false;
    $("#route-end-lat").required = false;
    $("#route-end-lon").required = false;
    $("#point-name").value = point.name;
    $("#point-lat").value = formatCoordinate(point.lat, true);
    $("#point-lon").value = formatCoordinate(point.lon, false);
    $("#point-fields").dataset.originalCoordinates = JSON.stringify({ lat: $("#point-lat").value, lon: $("#point-lon").value });
    const source = $("#point-source"), url = safeLink(point.sourceUrl);
    source.classList.toggle("hidden", !url);
    if (url) source.href = url;
    const info = $("#point-info"), infoUrl = safeLink(point.infoUrl);
    info.classList.toggle("hidden", !infoUrl || infoUrl === url);
    if (infoUrl) info.href = infoUrl;
    $("#point-position-note").textContent = point.positionNote || "";
    $("#delete-item").classList.remove("hidden");
    $("#edit-dialog").dataset.kind = "point";
    $("#edit-dialog").dataset.id = point.id;
    $("#edit-dialog").showModal();
  }

  function editRoute(route, index = 1) {
    $("#dialog-title").textContent = "Modifier le rail";
    $("#point-fields").classList.add("hidden");
    $("#route-fields").classList.remove("hidden");
    $("#point-name").required = false;
    $("#point-lat").required = false;
    $("#point-lon").required = false;
    $("#route-name").required = true;
    $("#route-start-lat").required = true;
    $("#route-start-lon").required = true;
    $("#route-end-lat").required = true;
    $("#route-end-lon").required = true;
    $("#route-name").value = route.name;
    $("#route-bearing-input").value = route.bearing.toFixed(1);
    $("#route-length-input").value = metersToNm(route.length).toFixed(2);
    $("#route-start-lat").value = formatCoordinate(route.start.lat, true);
    $("#route-start-lon").value = formatCoordinate(route.start.lon, false);
    $("#route-end-lat").value = formatCoordinate(route.end.lat, true);
    $("#route-end-lon").value = formatCoordinate(route.end.lon, false);
    $("#route-fields").dataset.originalEndpoints = JSON.stringify({
      startLat: $("#route-start-lat").value,
      startLon: $("#route-start-lon").value,
      endLat: $("#route-end-lat").value,
      endLon: $("#route-end-lon").value,
      bearing: $("#route-bearing-input").value,
      length: $("#route-length-input").value
    });
    $("#delete-item").classList.remove("hidden");
    $("#edit-dialog").dataset.kind = "route";
    $("#edit-dialog").dataset.id = route.id;
    $("#edit-dialog").dataset.targetEnd = index;
    $("#navigate-route").textContent = `Enregistrer et rejoindre ${index === 0 ? "le départ" : "la sortie"}`;
    $("#edit-dialog").showModal();
  }

  function startRouteFromPoint() {
    const point = state.points.find(item => item.id === $("#edit-dialog").dataset.id);
    if (!point) return;
    const dialog = $("#route-from-point-dialog");
    dialog.dataset.pointId = point.id;
    dialog.dataset.sessionId = state.sessionId;
    dialog.dataset.dbName = state.dbName;
    $("#route-from-point-origin").textContent = `Départ : ${point.name} · ${formatCoordinate(point.lat, true)} · ${formatCoordinate(point.lon, false)} (coordonnées enregistrées)`;
    $("#new-route-name").value = `Rail ${state.routes.length + 1}`;
    $("#new-route-bearing").value = "";
    $("#new-route-length").value = "";
    $("#new-route-unit").value = settings.unit === "m" ? "m" : "nm";
    $("#route-from-point-error").textContent = "";
    $("#edit-dialog").close();
    dialog.showModal();
  }

  async function saveRouteFromPoint(event) {
    event.preventDefault();
    const dialog = $("#route-from-point-dialog"), error = $("#route-from-point-error");
    const button = event.submitter;
    button.disabled = true;
    try {
      if (state.sessionId !== dialog.dataset.sessionId || state.dbName !== dialog.dataset.dbName) throw new Error("La session a changé. Recommencez depuis le point.");
      const point = state.points.find(item => item.id === dialog.dataset.pointId);
      if (!point) throw new Error("Le point de départ n’existe plus.");
      const bearing = Number($("#new-route-bearing").value), distance = Number($("#new-route-length").value);
      const length = distance * ($("#new-route-unit").value === "nm" ? 1852 : 1);
      const name = $("#new-route-name").value.trim();
      if (!name || !Number.isFinite(bearing) || bearing < 0 || bearing >= 360 || !Number.isFinite(length) || length <= 0 || length >= Math.PI * 6371008.8) {
        throw new Error("Indiquez un nom, un cap entre 0 et moins de 360° et une longueur valide inférieure à 20 015 km.");
      }
      const start = { lat: point.lat, lon: point.lon };
      const route = { id: uid(), name, start, end: destination(start, bearing, length), bearing, length };
      await saveRecord("routes", route);
      if (state.sessionId === dialog.dataset.sessionId && state.dbName === dialog.dataset.dbName) {
        state.routes.push(route);
        renderAll();
      }
      dialog.close();
    } catch (reason) {
      error.textContent = reason.message || "Impossible d’enregistrer le rail.";
    } finally {
      button.disabled = false;
    }
  }

  async function removePoint(id) {
    state.points = state.points.filter(point => point.id !== id);
    await deleteRecord("points", id);
    if (state.activeTarget === id) {
      state.activeTarget = null;
      state.guide = false;
      state.guideOrigin = null;
    }
    renderAll();
  }

  function updateZoneControls() {
    const count = state.zoneDraft.length;
    $("#zone-count").textContent = `${count} sommet${count > 1 ? "s" : ""}`;
    $("#zone-undo").disabled = count === 0;
    $("#zone-finish").disabled = count < 3;
  }

  function editZone(zone = null, selectedIndex = null) {
    const dialog = $("#zone-dialog");
    const vertices = zone ? zone.vertices : state.zoneDraft;
    dialog.dataset.id = zone?.id || "";
    $("#zone-name").value = zone?.name || `Zone ${state.zones.length + 1}`;
    $("#delete-zone").hidden = !zone;
    $("#zone-error").textContent = "";
    const container = $("#zone-vertices");
    container.replaceChildren();
    vertices.forEach((point, index) => {
      const field = document.createElement("div");
      field.className = "zone-vertex";
      field.innerHTML = '<span class="eyebrow"></span><div class="coordinate-fields"><label>Latitude<input class="zone-lat" required></label><label>Longitude<input class="zone-lon" required></label></div>';
      field.querySelector(".eyebrow").textContent = `SOMMET ${index + 1}`;
      const latitude = field.querySelector(".zone-lat"), longitude = field.querySelector(".zone-lon");
      latitude.value = formatCoordinate(point.lat, true);
      longitude.value = formatCoordinate(point.lon, false);
      latitude.dataset.original = latitude.value;
      longitude.dataset.original = longitude.value;
      if (index === selectedIndex) {
        const button = document.createElement("button");
        button.type = "submit";
        button.value = "navigate";
        button.dataset.index = index;
        button.className = "button button-primary full-width";
        button.textContent = `Enregistrer et rejoindre le sommet ${index + 1}`;
        field.appendChild(button);
      }
      container.appendChild(field);
    });
    dialog.showModal();
  }

  async function saveZone(event) {
    event.preventDefault();
    try {
      const navigate = event.submitter?.value === "navigate";
      const selectedIndex = Number(event.submitter?.dataset.index);
      const id = $("#zone-dialog").dataset.id;
      const existing = state.zones.find(zone => zone.id === id);
      const original = existing ? existing.vertices : state.zoneDraft;
      const name = $("#zone-name").value.trim();
      if (!name) throw new Error("Indiquez un nom pour la zone.");
      const vertices = [...document.querySelectorAll(".zone-vertex")].map((field, index) => {
        const latitude = field.querySelector(".zone-lat"), longitude = field.querySelector(".zone-lon");
        const lat = latitude.value.trim() === latitude.dataset.original ? original[index].lat : parseCoordinate(latitude.value);
        const lon = longitude.value.trim() === longitude.dataset.original ? original[index].lon : parseCoordinate(longitude.value);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          throw new Error(`Coordonnées du sommet ${index + 1} hors limites.`);
        }
        return { lat, lon };
      });
      if (vertices.length < 3 || new Set(vertices.map(point => `${point.lat},${point.lon}`)).size < 3) {
        throw new Error("Une zone nécessite au moins trois sommets différents.");
      }
      if (navigate) requestCompassPermission();
      const zone = { ...(existing || {}), id: existing?.id || uid(), name, vertices };
      await saveRecord("zones", zone);
      if (existing) Object.assign(existing, zone);
      else state.zones.push(zone);
      $("#zone-dialog").close();
      if (!existing) setMode("pan");
      if (navigate) {
        state.activeTarget = null;
        state.activeFeatureTarget = { kind: "zone", id: zone.id, index: selectedIndex };
        state.guide = false;
        state.guideOrigin = null;
        showGuidance(true, false);
      }
      renderAll();
    } catch (error) {
      $("#zone-error").textContent = error.message || "Impossible d’enregistrer la zone.";
    }
  }

  async function deleteZone(zone) {
    try {
      await deleteRecord("zones", zone.id);
      state.zones = state.zones.filter(item => item.id !== zone.id);
      if ($("#zone-dialog").open) $("#zone-dialog").close();
      renderAll();
    } catch (error) {
      alert(`Impossible de supprimer la zone : ${error.message}`);
    }
  }

  function setMode(mode) {
    if (state.mode === "measure" && mode !== "measure") state.measurement = null;
    if (state.mode === "zone" && mode !== "zone") state.zoneDraft = [];
    state.mode = mode;
    state.routeStart = null;
    $("#pan-button").classList.toggle("active", mode === "pan");
    $("#add-point-button").classList.toggle("active", mode === "point");
    $("#route-button").classList.toggle("active", mode === "route");
    $("#zone-button").classList.toggle("active", mode === "zone");
    $("#zone-controls").classList.toggle("hidden", mode !== "zone");
    svg.classList.toggle("drawing-zone", mode === "zone");
    $("#depth-button").classList.toggle("active", mode === "depth");
    $("#simulate-button").classList.toggle("active", mode === "simulate");
    $("#measure-button").classList.toggle("active", mode === "measure");
    $("#map-message").textContent = mode === "point" ? "Touchez la carte pour ajouter un point" : mode === "route" ? "Touchez la carte pour définir le départ du rail" : mode === "zone" ? "Touchez la carte pour placer les sommets de la zone" : mode === "depth" ? "Touchez la carte pour interroger la profondeur" : mode === "simulate" ? "Touchez la carte pour simuler le GPS" : mode === "measure" ? state.measurement ? "Appuyez-glissez pour ajuster l’extrémité de la mesure" : "Touchez la carte pour choisir l’origine de la mesure" : "Déplacement libre · choisissez un outil pour ajouter un point ou un rail";
    updateMeasureReadout();
    updateZoneControls();
    renderOverlay();
  }

  async function createRoute(start, end) {
    const route = { id: uid(), name: `Rail ${state.routes.length + 1}`, start, end, bearing: bearingBetween(start, end), length: distanceMeters(start, end) };
    state.routes.push(route);
    await saveRecord("routes", route);
    setMode("pan");
    renderAll();
    editRoute(route);
  }

  function pointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    if (event.target.closest?.("button, .map-tools, #weather-menu")) return;
    state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    map.setPointerCapture(event.pointerId);
    if (state.pointers.size === 2) {
      const [first, second] = [...state.pointers.values()];
      const midpoint = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      const rect = map.getBoundingClientRect();
      state.pinch = {
        startDistance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
        startZoom: state.zoom,
        startMidpoint: { x: midpoint.x - rect.left, y: midpoint.y - rect.top },
        lastMidpoint: { x: midpoint.x - rect.left, y: midpoint.y - rect.top },
        anchor: pointAtScreen(midpoint.x - rect.left, midpoint.y - rect.top)
      };
      state.pinch.zoom = state.zoom;
      state.drag = null;
      return;
    }
    if (state.pointers.size > 2) {
      state.drag = null;
      return;
    }
    const target = state.mode === "zone" ? null : event.target.closest?.("[data-type]");
    if (state.mode === "measure" && state.measurement && !target) {
      const rect = map.getBoundingClientRect();
      const end = pointAtScreen(event.clientX - rect.left, event.clientY - rect.top);
      state.measurement.end = end;
      state.drag = {
        pointerId: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY,
        moved: false, type: "measure", id: null, end: null, startCenter: project(state.center)
      };
      updateMeasureReadout();
      renderOverlay();
      return;
    }
    state.drag = {
      pointerId: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY,
      moved: false, type: target?.dataset.type || null, id: target?.dataset.id || null,
      end: Number(target?.dataset.end), startCenter: project(state.center)
    };
    if (target) event.stopPropagation();
  }

  function pointerMove(event) {
    if (state.pointers.has(event.pointerId)) state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (state.pinch && state.pointers.size >= 2) {
      const [first, second] = [...state.pointers.values()];
      const distance = Math.max(1, Math.hypot(first.x - second.x, first.y - second.y));
      const midpoint = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      const rect = map.getBoundingClientRect();
      const previewZoom = Math.max(2, Math.min(18, state.pinch.startZoom + Math.log2(distance / state.pinch.startDistance)));
      const zoom = Math.round(previewZoom);
      const scale = 2 ** (previewZoom - state.pinch.startZoom);
      state.pinch.lastMidpoint = { x: midpoint.x - rect.left, y: midpoint.y - rect.top };
      state.pinch.zoom = zoom;
      const dx = state.pinch.lastMidpoint.x - state.pinch.startMidpoint.x;
      const dy = state.pinch.lastMidpoint.y - state.pinch.startMidpoint.y;
      for (const layer of [tileLayer, svg]) {
        layer.style.transformOrigin = `${state.pinch.startMidpoint.x}px ${state.pinch.startMidpoint.y}px`;
        layer.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
      }
      map.classList.add("pinching");
      return;
    }
    if (!state.drag || state.drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.drag.lastX, dy = event.clientY - state.drag.lastY;
    if (Math.hypot(event.clientX - state.drag.x, event.clientY - state.drag.y) > 5) state.drag.moved = true;
    if (state.drag.moved) {
      if (state.drag.type === "point") {
        const point = state.points.find(item => item.id === state.drag.id);
        if (point) Object.assign(point, pointAtScreen(event.clientX - map.getBoundingClientRect().left, event.clientY - map.getBoundingClientRect().top));
        renderOverlay();
      } else if (state.drag.type === "measure") {
        const rect = map.getBoundingClientRect();
        state.measurement.end = pointAtScreen(event.clientX - rect.left, event.clientY - rect.top);
        updateMeasureReadout();
        renderOverlay();
      } else if (state.drag.type === "measure-handle") {
        const rect = map.getBoundingClientRect();
        const key = state.drag.end === 0 ? "start" : "end";
        state.measurement[key] = pointAtScreen(event.clientX - rect.left, event.clientY - rect.top);
        updateMeasureReadout();
        renderOverlay();
      } else if (state.drag.type === "route") {
        const route = state.routes.find(item => item.id === state.drag.id);
        if (route) {
          const pos = pointAtScreen(event.clientX - map.getBoundingClientRect().left, event.clientY - map.getBoundingClientRect().top);
          if (state.drag.end === 0) route.start = pos;
          else route.end = pos;
          route.bearing = bearingBetween(route.start, route.end);
          route.length = distanceMeters(route.start, route.end);
          renderOverlay();
        }
      } else if (state.drag.type === "zone") {
        const zone = state.zones.find(item => item.id === state.drag.id);
        if (zone) {
          const rect = map.getBoundingClientRect();
          zone.vertices[state.drag.end] = pointAtScreen(event.clientX - rect.left, event.clientY - rect.top);
          renderOverlay();
        }
      } else {
        const scale = 256 * 2 ** state.zoom;
        state.center = unproject({ x: state.drag.startCenter.x - (event.clientX - state.drag.x), y: state.drag.startCenter.y - (event.clientY - state.drag.y) });
        updateTiles();
      }
    }
    state.drag.lastX = event.clientX;
    state.drag.lastY = event.clientY;
  }

  async function pointerUp(event) {
    if (state.pointers.has(event.pointerId)) state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (state.pinch) {
      const pinch = state.pinch;
      state.pinch = null;
      state.pointers.delete(event.pointerId);
      map.classList.remove("pinching");
      for (const layer of [tileLayer, svg]) {
        layer.style.transform = "";
        layer.style.transformOrigin = "";
      }
      state.zoom = pinch.zoom ?? pinch.startZoom;
      const anchorPixel = project(pinch.anchor, state.zoom);
      const rect = map.getBoundingClientRect();
      state.center = unproject({
        x: anchorPixel.x - pinch.lastMidpoint.x + rect.width / 2,
        y: anchorPixel.y - pinch.lastMidpoint.y + rect.height / 2
      }, state.zoom);
      updateTiles();
      if (state.pointers.size === 1) {
        const [pointerId, pointer] = [...state.pointers.entries()][0];
        state.drag = {
          pointerId, x: pointer.x, y: pointer.y, lastX: pointer.x, lastY: pointer.y,
          moved: true, type: null, id: null, startCenter: project(state.center)
        };
      } else {
        state.drag = null;
      }
      return;
    }
    state.pointers.delete(event.pointerId);
    if (!state.drag || state.drag.pointerId !== event.pointerId) return;
    const drag = state.drag;
    state.drag = null;
    if (drag.moved) {
      if (drag.type === "point") {
        const point = state.points.find(item => item.id === drag.id);
        if (point) await saveRecord("points", point);
      } else if (drag.type === "measure" || drag.type === "measure-handle") {
        updateMeasureReadout();
      } else if (drag.type === "route") {
        const route = state.routes.find(item => item.id === drag.id);
        if (route) await saveRecord("routes", route);
      } else if (drag.type === "zone") {
        const zone = state.zones.find(item => item.id === drag.id);
        if (zone) {
          try { await saveRecord("zones", zone); }
          catch (error) {
            alert(`Impossible d’enregistrer le déplacement : ${error.message}`);
            await loadData();
          }
        }
      }
      renderAll();
      return;
    }
    if (drag.type === "wreck") {
      const wreck = state.wrecks.find(item => item.id === drag.id);
      if (wreck) showWreck(wreck);
      return;
    }
    if (drag.type === "ais") {
      showAisVessel(drag.id);
      return;
    }
    if (drag.type === "point") {
      const point = state.points.find(item => item.id === drag.id);
      if (!point) return;
      editPoint(point);
      return;
    }
    if (drag.type === "route") {
      const route = state.routes.find(item => item.id === drag.id);
      if (route) editRoute(route, drag.end);
      return;
    }
    if (drag.type === "zone") {
      const zone = state.zones.find(item => item.id === drag.id);
      if (zone) editZone(zone, drag.end);
      return;
    }
    if (drag.type === "measure-handle" && state.measurement) {
      const position = state.measurement[drag.end === 0 ? "start" : "end"];
      const dialog = $("#measure-point-dialog");
      dialog.dataset.end = drag.end;
      $("#measure-point-title").textContent = `Azimut · ${drag.end === 0 ? "départ" : "arrivée"}`;
      $("#measure-point-coordinates").textContent = `${formatCoordinate(position.lat, true)} · ${formatCoordinate(position.lon, false)}`;
      dialog.showModal();
      return;
    }
    if (drag.type) return;
    const rect = map.getBoundingClientRect(), point = pointAtScreen(event.clientX - rect.left, event.clientY - rect.top);
    if (state.mode === "point") await createPoint(point);
    else if (state.mode === "zone") {
      state.zoneDraft.push(point);
      updateZoneControls();
      renderOverlay();
    }
    else if (state.mode === "simulate") {
      state.simulated = point;
      stopLocationWatch();
      state.position = { ...point, speed: 0, heading: null, accuracy: null, source: "simulation", timestamp: Date.now() };
      $("#gps-status").classList.add("on");
      $("#gps-status").innerHTML = "<i></i> GPS simulé";
      setMode("pan");
      renderAll();
    } else if (state.mode === "depth") {
      setMode("pan");
      await probeDepth(point);
    } else if (state.mode === "measure") {
      state.measurement = { start: point, end: point };
      $("#map-message").textContent = "Origine choisie · appuyez-glissez vers la destination";
      updateMeasureReadout();
      renderOverlay();
    } else if (state.mode === "route") {
      if (!state.routeStart) {
        state.routeStart = point;
        $("#map-message").textContent = "Touchez la carte pour définir l’arrivée du rail";
      } else {
        await createRoute(state.routeStart, point);
      }
    }
  }

  function zoomBy(delta) {
    state.zoom = Math.max(2, Math.min(18, state.zoom + delta));
    updateTiles();
  }

  function stopLocationWatch() {
    for (const id of [state.watchId, state.networkWatchId]) {
      if (id !== null) navigator.geolocation?.clearWatch(id);
    }
    state.watchId = null;
    state.networkWatchId = null;
    state.locationCandidates = { gps: null, network: null };
  }

  function updateLocationStatus(position = state.position) {
    if (!position || position.source === "simulation") return;
    const source = position.source === "network" ? "Réseau / basse précision" : "GPS / haute précision";
    const accuracy = Number.isFinite(position.accuracy) ? ` · ±${Math.round(position.accuracy)} m` : "";
    $("#gps-status").innerHTML = `<i></i> ${source}${accuracy}`;
    $("#gps-status").classList.add("on");
    $("#gps-button").textContent = "◎ Position active";
  }

  function handleLocationError(source, error) {
    state.locationErrors[source] = error;
    if (error.code === 1) {
      if (source === "gps") state.watchId = null;
      else state.networkWatchId = null;
      state.locationCandidates[source] = null;
    }
    if (state.position && state.position.source !== "simulation") {
      updateLocationStatus();
      return;
    }
    if (state.watchId !== null || state.networkWatchId !== null) {
      $("#gps-status").innerHTML = "<i></i> Recherche GPS / réseau…";
      return;
    }
    const message = error.code === 1 ? "Accès à la position refusé" : "Position indisponible";
    $("#gps-status").innerHTML = `<i></i> ${message}`;
    $("#gps-status").classList.remove("on");
    $("#gps-button").textContent = "◎ Ma position";
  }

  function handleLocationUpdate(position, source) {
    const coords = position.coords;
    state.locationErrors[source] = null;
    state.locationCandidates[source] = {
      lat: coords.latitude, lon: coords.longitude, speed: coords.speed, heading: coords.heading,
      accuracy: Number.isFinite(coords.accuracy) ? coords.accuracy : Infinity,
      timestamp: position.timestamp || Date.now(), source
    };
    const cutoff = Date.now() - 30000;
    const candidates = Object.values(state.locationCandidates)
      .filter(candidate => candidate && candidate.timestamp >= cutoff)
      .sort((a, b) => a.accuracy - b.accuracy);
    const best = candidates[0];
    if (!best) return;
    const current = { ...best };
    const previous = state.position;
    if (current.speed == null && previous?.source === current.source) {
      const elapsed = (current.timestamp - (previous.timestamp || current.timestamp)) / 1000;
      if (elapsed > 0) current.speed = distanceMeters(previous, current) / elapsed;
    }
    state.position = current;
    state.simulated = null;
    if (current.heading != null) state.heading = current.heading;
    const lastSample = state.motionSamples.at(-1);
    if (!lastSample || current.timestamp > lastSample.timestamp) {
      state.motionSamples.push({ lat: current.lat, lon: current.lon, timestamp: current.timestamp });
      state.motionSamples = state.motionSamples.filter(sample => sample.timestamp >= current.timestamp - 30000);
    }
    if (state.tracking) {
      const last = state.trackPoints[state.trackPoints.length - 1];
      if (!last || current.timestamp - last.timestamp > 1000) {
        state.trackPoints.push({ lat: current.lat, lon: current.lon, timestamp: current.timestamp });
      }
      $("#save-track-button").disabled = state.trackPoints.length < 2;
    }
    updateLocationStatus(current);
    updateDrift();
    renderAll();
  }

  function enableGps() {
    if (!navigator.geolocation) {
      $("#gps-status").innerHTML = "<i></i> Position indisponible";
      return;
    }
    if (state.watchId !== null || state.networkWatchId !== null) {
      stopLocationWatch();
      state.simulated = null;
      $("#gps-status").innerHTML = "<i></i> Position inactive";
      $("#gps-status").classList.remove("on");
      $("#gps-button").textContent = "◎ Ma position";
      return;
    }
    state.position = null;
    state.simulated = null;
    state.locationCandidates = { gps: null, network: null };
    state.locationErrors = { gps: null, network: null };
    $("#gps-status").innerHTML = "<i></i> Recherche GPS / réseau…";
    state.watchId = navigator.geolocation.watchPosition(
      position => handleLocationUpdate(position, "gps"),
      error => handleLocationError("gps", error),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
    );
    state.networkWatchId = navigator.geolocation.watchPosition(
      position => handleLocationUpdate(position, "network"),
      error => handleLocationError("network", error),
      { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 }
    );
  }

  function updateDrift() {
    const cutoff = Date.now() - 30000;
    const samples = state.motionSamples.filter(point => point.timestamp >= cutoff);
    if (samples.length < 2) return;
    const first = samples[0], last = samples[samples.length - 1], elapsed = (last.timestamp - first.timestamp) / 1000;
    if (elapsed < 5) return;
    const speed = distanceMeters(first, last) / elapsed, bearing = bearingBetween(first, last);
    $("#drift-readout").textContent = `${speedLabel(speed)} · ${bearing.toFixed(0)}°`;
  }

  async function saveDialog(event) {
    if (!["save", "navigate"].includes(event.submitter?.value)) return;
    event.preventDefault();
    const dialog = $("#edit-dialog"), kind = dialog.dataset.kind, id = dialog.dataset.id;
    const navigate = event.submitter.value === "navigate";
    try {
      if (kind === "point") {
        const point = state.points.find(item => item.id === id);
        if (!point) throw new Error("Ce point n’existe plus.");
        const original = JSON.parse($("#point-fields").dataset.originalCoordinates);
        const lat = $("#point-lat").value === original.lat ? point.lat : parseCoordinate($("#point-lat").value);
        const lon = $("#point-lon").value === original.lon ? point.lon : parseCoordinate($("#point-lon").value);
        if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw new Error("Latitude ou longitude hors limites.");
        if (navigate) requestCompassPermission();
        Object.assign(point, { name: $("#point-name").value.trim(), lat, lon });
        await saveRecord("points", point);
      } else {
        const route = state.routes.find(item => item.id === id);
        if (!route) throw new Error("Ce rail n’existe plus.");
        const bearing = normalizeBearing(Number($("#route-bearing-input").value));
        const length = Number($("#route-length-input").value) * 1852;
        const original = JSON.parse($("#route-fields").dataset.originalEndpoints);
        const start = {
          lat: $("#route-start-lat").value === original.startLat ? route.start.lat : parseCoordinate($("#route-start-lat").value),
          lon: $("#route-start-lon").value === original.startLon ? route.start.lon : parseCoordinate($("#route-start-lon").value)
        };
        const end = {
          lat: $("#route-end-lat").value === original.endLat ? route.end.lat : parseCoordinate($("#route-end-lat").value),
          lon: $("#route-end-lon").value === original.endLon ? route.end.lon : parseCoordinate($("#route-end-lon").value)
        };
        for (const point of [start, end]) {
          if (point.lat < -90 || point.lat > 90 || point.lon < -180 || point.lon > 180) throw new Error("Latitude ou longitude du rail hors limites.");
        }
        const endpointsChanged = [
          ["route-start-lat", original.startLat], ["route-start-lon", original.startLon],
          ["route-end-lat", original.endLat], ["route-end-lon", original.endLon]
        ].some(([id, value]) => document.getElementById(id).value.trim() !== value);
        const dimensionsChanged = $("#route-bearing-input").value !== original.bearing || $("#route-length-input").value !== original.length;
        if (dimensionsChanged && (!Number.isFinite(bearing) || !Number.isFinite(length) || length <= 0)) throw new Error("Cap ou longueur invalide.");
        if (navigate) requestCompassPermission();
        route.name = $("#route-name").value.trim();
        if (endpointsChanged) {
          route.start = start;
          route.end = end;
          route.bearing = bearingBetween(route.start, route.end);
          route.length = distanceMeters(route.start, route.end);
        } else if (dimensionsChanged) {
          route.bearing = bearing;
          route.length = length;
          route.end = destination(route.start, bearing, length);
        }
        await saveRecord("routes", route);
      }
      dialog.close();
      if (navigate) {
        if (kind === "point") selectTarget(state.points.find(item => item.id === id));
        else {
          state.activeTarget = null;
          state.activeFeatureTarget = { kind: "route", id, index: Number(dialog.dataset.targetEnd) };
          state.guide = false;
          state.guideOrigin = null;
        }
        showGuidance(true, false);
      }
      renderAll();
    } catch (error) {
      alert(error.message || "Impossible d’enregistrer les modifications.");
    }
  }

  async function removeRoute(id) {
    try {
      await deleteRecord("routes", id);
      state.routes = state.routes.filter(route => route.id !== id);
      if (state.activeFeatureTarget?.kind === "route" && state.activeFeatureTarget.id === id) {
        state.activeFeatureTarget = null;
        state.guide = false;
        state.guideOrigin = null;
      }
      renderAll();
      return true;
    } catch (error) {
      alert(`Impossible de supprimer le rail : ${error.message}`);
      return false;
    }
  }

  async function deleteDialogItem() {
    const dialog = $("#edit-dialog"), id = dialog.dataset.id, kind = dialog.dataset.kind;
    if (kind === "point") await removePoint(id);
    if (kind === "route" && !await removeRoute(id)) return;
    dialog.close();
    renderAll();
  }

  async function exportData() {
    const data = { version: 1, exportedAt: new Date().toISOString(), points: state.points, routes: state.routes, tracks: state.tracks, zones: state.zones };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `dsc-nav-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  async function importData(file) {
    const data = JSON.parse(await file.text());
    if (!data || !Array.isArray(data.points) || !Array.isArray(data.routes) || !Array.isArray(data.tracks)) throw new Error("Fichier de données non reconnu.");
    if (data.zones === undefined) data.zones = [];
    if (!Array.isArray(data.zones) || data.zones.some(zone =>
      !zone || typeof zone.name !== "string" || !Array.isArray(zone.vertices) || zone.vertices.length < 3 ||
      zone.vertices.some(point => !point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon) || Math.abs(point.lat) > 90 || Math.abs(point.lon) > 180)
    )) throw new Error("Zones du fichier invalides.");
    for (const store of stores) {
      const items = data[store];
      for (const item of items) {
        if (!item.id) item.id = uid();
        await saveRecord(store, item);
      }
    }
    [state.points, state.routes, state.tracks, state.zones] = await Promise.all(stores.map(store => dbRequest(store, "readonly", os => os.getAll())));
    renderAll();
  }

  async function saveTrack() {
    const track = { id: uid(), name: `Trace ${new Date().toLocaleString("fr-FR")}`, createdAt: new Date().toISOString(), points: state.trackPoints.slice() };
    await saveRecord("tracks", track);
    state.tracks.push(track);
    state.trackPoints = [];
    $("#save-track-button").disabled = true;
    renderLists();
  }

  function initCompass() {
    window.addEventListener("deviceorientation", event => {
      const heading = event.webkitCompassHeading ?? (event.alpha == null ? null : 360 - event.alpha);
      if (heading == null) return;
      state.heading = normalizeBearing(heading);
      $("#mini-compass").style.transform = `rotate(${-state.heading}deg)`;
      renderOverlay();
      updateNavigation();
    }, true);
  }

  function setBottomPanelCollapsed(collapsed) {
    $("#bottom-readout").classList.toggle("collapsed", collapsed);
    const button = $("#bottom-panel-toggle");
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", collapsed ? "Agrandir la barre d’informations" : "Réduire la barre d’informations");
    button.title = collapsed ? "Agrandir la barre d’informations" : "Réduire la barre d’informations";
    button.textContent = collapsed ? "⌃ Infos" : "⌄ Réduire";
    localStorage.setItem("bottom-panel-collapsed", String(collapsed));
  }

  function setSidePanelCollapsed(collapsed) {
    $(".workspace").classList.toggle("map-expanded", collapsed);
    $("#side-panel").hidden = collapsed;
    const button = $("#side-panel-toggle");
    button.setAttribute("aria-expanded", String(!collapsed));
    button.textContent = collapsed ? "Afficher panneau" : "Agrandir carte";
    localStorage.setItem("side-panel-collapsed", String(collapsed));
    requestAnimationFrame(updateTiles);
  }

  function setPanelExpanded(expanded) {
    $(".workspace").classList.toggle("panel-expanded", expanded);
    const button = $("#panel-size-toggle");
    button.setAttribute("aria-expanded", String(expanded));
    button.textContent = expanded ? "Réduire" : "Agrandir";
    $("#side-panel").scrollTop = 0;
    requestAnimationFrame(updateTiles);
  }

  function init() {
    initWeatherLegend();
    weather.timelineStart = Math.floor(Date.now() / 3600000) * 3600000;
    updateWeatherTimeline();
    $("#weather-button").addEventListener("click", () => {
      const menu = $("#weather-menu"), opening = menu.hidden && !weather.wind && !weather.swell && !weather.marine;
      menu.hidden = !opening;
      $("#weather-button").setAttribute("aria-expanded", String(opening));
      requestAnimationFrame(updateTiles);
      if (opening) {
        stopWeatherPlayback();
        weather.timelineStart = Math.floor(Date.now() / 3600000) * 3600000;
        $("#weather-timeline").value = "0";
        updateWeatherTimeline();
        for (const layer of ["wind", "swell"]) {
          weather[layer] = true;
          $(`#weather-${layer}`).checked = true;
        }
        scheduleWeather(true);
      } else {
        for (const layer of ["wind", "swell", "marine"]) {
          weather[layer] = false;
          $(`#weather-${layer}`).checked = false;
        }
        scheduleWeather();
      }
    });
    $("#weather-close").addEventListener("click", () => {
      stopWeatherPlayback();
      $("#weather-menu").hidden = true;
      $("#weather-button").setAttribute("aria-expanded", "false");
      requestAnimationFrame(updateTiles);
    });
    setInterval(() => { if (weather.wind || weather.swell || weather.marine) updateWeatherStatus(); }, 60000);
    for (const layer of ["wind", "swell", "marine"]) {
      $(`#weather-${layer}`).addEventListener("change", event => {
        weather[layer] = event.target.checked;
        scheduleWeather(true);
        if (layer === "marine") requestAnimationFrame(updateTiles);
      });
    }
    $("#weather-timeline").addEventListener("input", () => {
      stopWeatherPlayback();
      updateWeatherTimeline();
      updateWeatherStatus();
      renderOverlay();
      loadWaves(500);
    });
    $("#weather-play").addEventListener("click", () => {
      if (weather.playTimer) {
        stopWeatherPlayback();
        updateWeatherTimeline();
        return;
      }
      if (Number($("#weather-timeline").value) >= 120) $("#weather-timeline").value = "0";
      weather.playTimer = setInterval(() => {
        // Attend les vagues et limite les appels pour respecter le quota Météo-France.
        if (weather.swell && weather.layers.swell?.loading) return;
        if (weather.swell && Date.now() - weather.waves.requestedAt < 4000) return;
        const nextHour = Number($("#weather-timeline").value) + 1;
        if (nextHour > 120) {
          stopWeatherPlayback();
          updateWeatherTimeline();
        } else {
          $("#weather-timeline").value = String(nextHour);
          updateWeatherTimeline();
          updateWeatherStatus();
          renderOverlay();
          loadWaves();
        }
      }, 700);
      updateWeatherTimeline();
    });
    $("#weather-refresh").addEventListener("click", () => {
      weather.waves.cache.clear();
      weather.waves.meta = null;
      scheduleWeather(true);
    });
    $("#coordinate-format").value = settings.format;
    $("#distance-unit").value = settings.unit;
    $("#seamark-toggle").checked = settings.seamarks;
    function setWreckVisibility(visible) {
      settings.wrecks = visible;
      $("#wreck-toggle").checked = visible;
      $("#wreck-button").setAttribute("aria-pressed", String(visible));
      $("#wreck-button").classList.toggle("active", visible);
      localStorage.setItem("wreck-toggle", String(visible));
      if (visible && state.zoom < 9) $("#map-message").textContent = "Épaves activées · zoomez au niveau 9 pour les voir";
      else if (!visible) $("#map-message").textContent = "Épaves masquées";
      renderOverlay();
    }
    $("#wreck-toggle").checked = settings.wrecks;
    $("#wreck-button").setAttribute("aria-pressed", String(settings.wrecks));
    $("#wreck-button").classList.toggle("active", settings.wrecks);
    $("#wreck-button").addEventListener("click", () => setWreckVisibility(!settings.wrecks));
    $("#wreck-toggle").addEventListener("change", event => {
      setWreckVisibility(event.target.checked);
    });
    $("#wreck-search").addEventListener("input", renderWreckList);
    $("#close-wreck").addEventListener("click", () => $("#wreck-dialog").close());
    $("#save-wreck").addEventListener("click", saveWreck);
    $("#locate-wreck").addEventListener("click", () => {
      const wreck = state.selectedWreck;
      if (!wreck) return;
      state.center = { lat: wreck.lat, lon: wreck.lon };
      state.zoom = Math.max(state.zoom, 16);
      $("#wreck-dialog").close();
      if (window.matchMedia("(max-width: 850px)").matches) setPanelExpanded(false);
      updateTiles();
    });
    $("#gps-button").addEventListener("click", enableGps);
    $("#quick-point-button").addEventListener("click", markCurrentPosition);
    $("#quick-point-dismiss").addEventListener("click", () => { $("#quick-point-feedback").hidden = true; });
    $("#zoom-in").addEventListener("click", () => zoomBy(1));
    $("#zoom-out").addEventListener("click", () => zoomBy(-1));
    $("#center-button").addEventListener("click", () => {
      if (state.position) state.center = { lat: state.position.lat, lon: state.position.lon };
      updateTiles();
    });
    $("#add-point-button").addEventListener("click", () => setMode("point"));
    $("#pan-button").addEventListener("click", () => setMode("pan"));
    $("#measure-button").addEventListener("click", () => setMode("measure"));
    $("#close-measure-point").addEventListener("click", () => $("#measure-point-dialog").close());
    $("#navigate-measure-point").addEventListener("click", () => {
      if (!state.measurement) {
        $("#measure-point-dialog").close();
        alert("Cette mesure n’est plus disponible.");
        return;
      }
      const index = Number($("#measure-point-dialog").dataset.end);
      const position = state.measurement[index === 0 ? "start" : "end"];
      state.activeTarget = null;
      state.activeFeatureTarget = { kind: "measure", index, position: { ...position } };
      state.guide = false;
      state.guideOrigin = null;
      $("#measure-point-dialog").close();
      showGuidance(true);
    });
    $("#route-button").addEventListener("click", () => setMode("route"));
    $("#zone-button").addEventListener("click", () => setMode("zone"));
    $("#zone-undo").addEventListener("click", () => {
      state.zoneDraft.pop();
      updateZoneControls();
      renderOverlay();
    });
    $("#zone-cancel").addEventListener("click", () => setMode("pan"));
    $("#zone-finish").addEventListener("click", () => {
      if (state.zoneDraft.length >= 3) editZone();
    });
    $("#zone-form").addEventListener("submit", saveZone);
    $("#close-zone").addEventListener("click", () => $("#zone-dialog").close());
    $("#cancel-zone-edit").addEventListener("click", () => $("#zone-dialog").close());
    $("#delete-zone").addEventListener("click", () => {
      const zone = state.zones.find(item => item.id === $("#zone-dialog").dataset.id);
      if (zone) deleteZone(zone);
    });
    $("#depth-button").addEventListener("click", () => setMode("depth"));
    $("#simulate-button").addEventListener("click", () => setMode("simulate"));
    $("#new-route-button").addEventListener("click", () => setMode("route"));
    $("#clear-target").addEventListener("click", () => { state.activeTarget = null; state.activeFeatureTarget = null; state.guide = false; state.guideOrigin = null; renderAll(); });
    $("#guide-button").addEventListener("click", () => {
      showGuidance(true);
    });
    $("#compass-button").addEventListener("click", () => showGuidance(false));
    $("#bottom-panel-toggle").addEventListener("click", () => {
      setBottomPanelCollapsed(!$("#bottom-readout").classList.contains("collapsed"));
    });
    $("#side-panel-toggle").addEventListener("click", () => {
      setSidePanelCollapsed(!$("#side-panel").hidden);
    });
    $("#panel-size-toggle").addEventListener("click", () => {
      setPanelExpanded(!$(".workspace").classList.contains("panel-expanded"));
    });
    $("#stop-guidance").addEventListener("click", () => {
      state.guide = false;
      state.guideOrigin = null;
      $("#guide-button").textContent = "◎ Démarrer le guidage";
      $("#guidance-dialog").close();
      renderAll();
    });
    document.querySelectorAll("[data-close-guidance]").forEach(button => button.addEventListener("click", () => $("#guidance-dialog").close()));
    $("#track-toggle").addEventListener("click", () => {
      state.tracking = !state.tracking;
      $("#track-toggle").textContent = state.tracking ? "■ Arrêter" : "● Démarrer";
      $("#track-toggle").classList.toggle("button-danger", state.tracking);
      $("#track-state").textContent = state.tracking ? "Enregistrement" : "Arrêté";
      if (state.tracking) state.trackPoints = state.position ? [{ lat: state.position.lat, lon: state.position.lon, timestamp: Date.now() }] : [];
    });
    $("#save-track-button").addEventListener("click", saveTrack);
    $("#create-measure-point").addEventListener("click", createMeasuredPoint);
    $("#account-button").addEventListener("click", () => {
      $("#account-message").textContent = state.account
        ? `Connecté en tant que ${state.account.user_metadata?.username || state.account.username || "Mon compte"}. Les sessions sont privées à ce compte.`
        : configuredSupabase() ? "" : "Le compte en ligne attend la configuration du projet Supabase.";
      $("#account-dialog").showModal();
    });
    $("#account-mode-toggle").addEventListener("click", () => {
      state.authMode = state.authMode === "login" ? "signup" : "login";
      $("#account-message").textContent = "";
      renderAccount();
    });
    $("#account-form").addEventListener("submit", submitAccountForm);
    document.querySelectorAll("[data-close-account]").forEach(button => button.addEventListener("click", () => {
      if (!$("#app-shell").hidden) $("#account-dialog").close();
    }));
    $("#account-dialog").addEventListener("cancel", event => {
      if ($("#app-shell").hidden) event.preventDefault();
    });
    $("#logout-button").addEventListener("click", logout);
    $("#new-session-button").addEventListener("click", () => createSession().catch(error => {
      $("#session-sync-state").textContent = `Impossible de créer la session : ${error.message}`;
    }));
    $("#session-select").addEventListener("change", event => selectSession(event.target.value));
    $("#sync-now").addEventListener("click", () => scheduleCloudSync(0));
    $("#sync-conflict-dismiss").addEventListener("click", dismissSyncConflict);
    $("#export-button").addEventListener("click", exportData);
    $("#import-input").addEventListener("change", async event => {
      try { if (event.target.files[0]) await importData(event.target.files[0]); }
      catch (error) { alert(error.message || "Impossible d’importer ce fichier."); }
      event.target.value = "";
    });
    $("#coordinate-format").addEventListener("change", event => { settings.format = event.target.value; localStorage.setItem("coordinate-format", settings.format); renderLists(); updateNavigation(); });
    $("#distance-unit").addEventListener("change", event => { settings.unit = event.target.value; localStorage.setItem("distance-unit", settings.unit); renderLists(); updateNavigation(); });
    $("#seamark-toggle").addEventListener("change", event => { settings.seamarks = event.target.checked; localStorage.setItem("seamark-toggle", settings.seamarks); updateTiles(); });
    $("#keep-screen").addEventListener("change", async event => {
      if (!("wakeLock" in navigator)) return;
      if (event.target.checked) {
        try { window.screenLock = await navigator.wakeLock.request("screen"); }
        catch (error) { console.warn("Verrouillage écran :", error); }
      } else if (window.screenLock) {
        await window.screenLock.release();
        window.screenLock = null;
      }
    });
    $("#edit-form").addEventListener("submit", saveDialog);
    $("#delete-item").addEventListener("click", deleteDialogItem);
    $("#ais-button").addEventListener("click", toggleAis);
    $("#ais-dialog-close").addEventListener("click", () => $("#ais-dialog").close());
    $("#route-from-point").addEventListener("click", startRouteFromPoint);
    $("#route-from-point-form").addEventListener("submit", saveRouteFromPoint);
    for (const id of ["route-from-point-close", "route-from-point-cancel"]) {
      $(`#${id}`).addEventListener("click", () => $("#route-from-point-dialog").close());
    }
    setMode("pan");
    setBottomPanelCollapsed(localStorage.getItem("bottom-panel-collapsed") === "true");
    setSidePanelCollapsed(localStorage.getItem("side-panel-collapsed") === "true");
    map.addEventListener("pointerdown", pointerDown);
    map.addEventListener("pointermove", pointerMove);
    map.addEventListener("pointerup", pointerUp);
    map.addEventListener("pointercancel", event => {
      state.pointers.delete(event.pointerId);
      if (state.pinch) {
        state.pinch = null;
        map.classList.remove("pinching");
        for (const layer of [tileLayer, svg]) {
          layer.style.transform = "";
          layer.style.transformOrigin = "";
        }
        updateTiles();
      }
      state.drag = null;
    });
    map.addEventListener("wheel", event => {
      if (event.target.closest?.(".map-tools, #weather-menu")) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    window.addEventListener("resize", updateTiles);
    document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach(item => item.classList.toggle("active", item === tab));
      document.querySelectorAll(".panel").forEach(panel => panel.classList.toggle("active", panel.id === tab.dataset.panel));
      if (window.matchMedia("(max-width: 850px)").matches) setPanelExpanded(true);
    }));
    $("#offline-button").addEventListener("click", () => {
      $("#map-message").textContent = navigator.onLine ? "Application disponible hors ligne · fonds de carte non garantis" : "Mode hors ligne · fonds de carte indisponibles";
    });
    window.addEventListener("online", () => {
      document.body.classList.add("online");
      scheduleCloudSync();
      scheduleAisView();
      if (weather.wind || weather.swell || weather.marine) scheduleWeather(true);
    });
    window.addEventListener("offline", () => {
      document.body.classList.remove("online");
      if (weather.wind || weather.swell || weather.marine) scheduleWeather(true);
      if (state.account) setSyncStatus(state.account.id, state.sessionId, "Hors ligne · modifications conservées sur cet appareil.");
      if (ais.enabled) {
        disconnectAis();
        aisStatus("AIS indisponible hors ligne. Aucun bateau affiché.");
      }
    });
    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
      navigator.serviceWorker.addEventListener("controllerchange", () => window.location.reload());
      navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
        .then(registration => registration.update())
        .catch(error => console.warn("Service worker :", error));
    }
    initCompass();
    renderAccount();
    loadWrecks().catch(error => {
      console.error("Catalogue des épaves indisponible :", error);
      $("#wreck-count").textContent = "Indisponible";
      $("#wreck-status").textContent = "Catalogue indisponible. Rechargez l’application en ligne.";
    });
    initializeSessions().catch(error => {
      console.error("Base locale indisponible :", error);
      lockApp();
      $("#account-message").textContent = "Stockage local indisponible dans ce navigateur.";
    });
  }

  init();
})();
