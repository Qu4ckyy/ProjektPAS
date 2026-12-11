// [E5] Atak — sekcja „Partnerzy”: API partnera (karta A), webhooki (karta B), MCP (karta C), limit 60/min.
// CONTRACT.md §0c D34–D47, §3 „Partnerzy — szczegóły”, §7 Z76–Z96. Woła ją scripts/attack.mjs.
// Klucze TYLKO z env: ATTACK_PARTNER_KEY_A i ATTACK_PARTNER_KEY_B (partner-a, partner-b) — nigdy w repo ani
// w argumentach. Bez nich sekcja jest pomijana. Klucze nie trafiają do wyjścia.
// Budżet na przebieg: najwyżej 3 potwierdzenia na partner-test (opłacone miejsce nie wraca), zero maili,
// jeden adres webhook.site. Czysty Node 20+, bez zależności.
import { createHmac, timingSafeEqual } from "node:crypto";

export const PARTNER_TEST_ID = "partner-test";

const PARTNER_LIMIT = 60;
/** Własne żądania na klucz w oknie 60 s — zapas pod limitem, żeby nie wpaść w 429 przypadkiem. */
const SAFE_PER_WINDOW = 54;
const CONFIRM_BUDGET = 3;
/** Ile wolnych miejsc partner-test potrzebuje jeden przebieg. */
const SEATS_NEEDED = 16;
const WEBHOOK_WAIT_MS = 90_000;
const MCP_ACCEPT = "application/json, text/event-stream";
const API = "/api/partner/v1";
const CODE_REGEX = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const LEAK_PATTERNS = [/\bat [\w.<>]+ \(/, /Error:/, /Mongo/i, /\/Users\//, /node_modules/, /\.tsx?:\d+/, /knd_test_/, /whsec_/];

/** Weryfikacja podpisu — dokładnie kod z /docs (sekcja „Zdarzenia i podpis”). */
function verifyKonduktorSignature(rawBody, headers, secret) {
  const timestamp = String(headers["x-timestamp"] ?? "");
  const signature = String(headers["x-signature"] ?? "");
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Sekcja „Partnerzy”. ctx — narzędzia attack.mjs: BASE, SLOW, IS_LOCAL, RUN, check, note, section, sleep,
 * get (publiczne GET), request (publiczne żądanie). Zwraca podsumowanie budżetu albo null (SKIP).
 */
export async function partnerAttack(ctx) {
  const { BASE, SLOW, IS_LOCAL, RUN, check, note, section, sleep, get, request } = ctx;
  const KEYS = { A: process.env.ATTACK_PARTNER_KEY_A?.trim(), B: process.env.ATTACK_PARTNER_KEY_B?.trim() };

  section("[E5] Partnerzy — API, webhooki, MCP, limit (Z76–Z96)");
  if (!KEYS.A || !KEYS.B) {
    note("SKIP sekcji partnerów: ustaw ATTACK_PARTNER_KEY_A i ATTACK_PARTNER_KEY_B (klucze partner-a i partner-b, tylko w env).");
    return null;
  }

  // --- Klient HTTP partnera: własny licznik okna 60 s na klucz, bez ponawiania 429 ---

  const windows = { A: [], B: [] };
  const totals = { A: 0, B: 0, none: 0 };
  const partnerErrors = [];
  /** Rezerwacje opłacone potwierdzeniem w tym przebiegu — każda to miejsce, które już nie wróci. */
  const confirmed = new Set();
  let eventsReceived = 0;

  async function pace(label) {
    const w = windows[label];
    for (;;) {
      const now = Date.now();
      while (w.length && w[0] <= now - 60_000) w.shift();
      if (w.length < SAFE_PER_WINDOW) {
        w.push(now);
        totals[label]++;
        return;
      }
      await sleep(w[0] + 60_000 - now + 250);
    }
  }

  /** Czeka, aż okno klucza będzie puste (przed testem limitu). */
  async function emptyWindow(label) {
    const w = windows[label];
    const last = w[w.length - 1];
    if (last) await sleep(Math.max(0, last + 60_000 - Date.now() + 1_000));
    w.length = 0;
  }

  /** as: "A" | "B" | null (bez nagłówka) | { authorization } (dowolny nagłówek, bez licznika). */
  async function papi(as, method, path, { json, raw, headers = {}, count = true } = {}) {
    const init = { method, headers: { ...headers } };
    if (as === "A" || as === "B") {
      if (count) await pace(as);
      else totals[as]++;
      init.headers.authorization = `Bearer ${KEYS[as]}`;
    } else {
      totals.none++;
      if (as && as.authorization) init.headers.authorization = as.authorization;
    }
    if (json !== undefined) {
      init.body = JSON.stringify(json);
      init.headers["content-type"] = "application/json";
    } else if (raw !== undefined) {
      init.body = raw;
    }
    const res = await fetch(BASE + path, init);
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const result = { status: res.status, body, text, headers: res.headers };
    if (res.status >= 400 && !path.startsWith("/api/mcp")) partnerErrors.push({ method, path, ...result });
    return result;
  }

  const isPartnerError = (r, code) =>
    r.body &&
    typeof r.body.error === "object" &&
    r.body.error !== null &&
    typeof r.body.error.code === "string" &&
    typeof r.body.error.message === "string" &&
    (!code || r.body.error.code === code);

  /** Jedno wywołanie JSON-RPC do /api/mcp — odpowiedź JSON albo SSE z jednym „data:”. */
  let rpcId = 0;
  async function mcp(as, method, params = {}) {
    const res = await papi(as, "POST", "/api/mcp", {
      json: { jsonrpc: "2.0", id: ++rpcId, method, params },
      headers: { accept: MCP_ACCEPT },
    });
    let rpc = res.body;
    if (rpc === undefined) {
      const data = res.text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      try {
        rpc = data ? JSON.parse(data) : undefined;
      } catch {
        rpc = undefined;
      }
    }
    return { ...res, rpc };
  }

  async function tool(as, name, args) {
    const res = await mcp(as, "tools/call", { name, arguments: args });
    const result = res.rpc?.result;
    let parsed;
    try {
      parsed = result ? JSON.parse(result.content?.[0]?.text ?? "null") : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: res.status, isError: result?.isError === true, data: result?.structuredContent ?? parsed, error: parsed?.error };
  }

  // --- Miejsca na partner-test ---

  const details = await get(`/api/events/${PARTNER_TEST_ID}`);
  if (details.status !== 200) {
    note(`SKIP sekcji partnerów: kurs ${PARTNER_TEST_ID} → ${details.status}. Na produkcji: npm run seed (D47).`);
    return null;
  }
  const taken = new Set(details.body?.takenSeats ?? []);
  const free = details.body.event.seats.filter((s) => !taken.has(s));
  if (free.length < SEATS_NEEDED) {
    note(`SKIP sekcji partnerów: na ${PARTNER_TEST_ID} wolnych ${free.length} miejsc (potrzeba ${SEATS_NEEDED}) — npm run reset.`);
    return null;
  }
  for (let i = free.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [free[i], free[j]] = [free[j], free[i]];
  }
  const seat = () => free.pop();
  let n = 0;
  const person = (label) => {
    n++;
    return { customerName: `${label} ${RUN}-${n}`, email: `delivered+atk-${RUN}-p${n}@resend.dev` };
  };
  const body = (label, extra = {}) => ({ eventId: PARTNER_TEST_ID, seatId: seat(), ...person(label), ...extra });
  const reservePartner = (as, json, headers = {}) => papi(as, "POST", `${API}/reservations`, { json, headers });
  const confirm = async (as, id) => {
    const r = await papi(as, "POST", `${API}/reservations/${id}/confirm`);
    if (r.status === 200) confirmed.add(id);
    return r;
  };

  // --- Uwierzytelnienie (D34, D35, Z76) ---

  const UNAUTH = { code: "UNAUTHORIZED", message: "Brak albo nieprawidłowy klucz API." };
  const unauth = [
    ["bez nagłówka", await papi(null, "GET", `${API}/events`)],
    ["zły klucz", await papi({ authorization: `Bearer knd_test_${"0".repeat(32)}` }, "GET", `${API}/events`)],
    ["klucz w ?key=", await papi(null, "GET", `${API}/events?key=${encodeURIComponent(KEYS.A)}`)],
    ["Basic", await papi({ authorization: `Basic ${Buffer.from(`${KEYS.A}:`).toString("base64")}` }, "GET", `${API}/events`)],
    ["„Bearer” bez klucza", await papi({ authorization: "Bearer" }, "GET", `${API}/events`)],
  ];
  check(
    "Z76",
    "brak / zły klucz / ?key= / Basic → 401 z tym samym body i WWW-Authenticate: Bearer",
    unauth.every(([, r]) => r.status === 401 && JSON.stringify(r.body) === JSON.stringify({ error: UNAUTH }) && /bearer/i.test(r.headers.get("www-authenticate") ?? "")),
    unauth.map(([label, r]) => `${label} ${r.status}`).join(", "),
  );
  const unknownPath = await papi("A", "GET", `${API}/nie-ma-takiego`);
  check("Z94", "nieznana ścieżka → 404 NOT_FOUND w formacie partnera", unknownPath.status === 404 && isPartnerError(unknownPath, "NOT_FOUND"), `${unknownPath.status}`);

  // --- Kursy ---

  const [pEvents, pubEvents] = [await papi("A", "GET", `${API}/events`), await get("/api/events")];
  check("D40", "GET /partner/v1/events == GET /api/events (te same kursy i pola)", pEvents.status === 200 && JSON.stringify(pEvents.body) === JSON.stringify(pubEvents.body), `${pEvents.status}`);
  check(
    "D36",
    "odpowiedź partnera ma X-RateLimit-Limit: 60 i X-RateLimit-Remaining, Cache-Control: no-store",
    pEvents.headers.get("x-ratelimit-limit") === String(PARTNER_LIMIT) && pEvents.headers.get("x-ratelimit-remaining") !== null && /no-store/.test(pEvents.headers.get("cache-control") ?? ""),
    `limit ${pEvents.headers.get("x-ratelimit-limit")}, remaining ${pEvents.headers.get("x-ratelimit-remaining")}`,
  );
  const pEvent = await papi("A", "GET", `${API}/events/${PARTNER_TEST_ID}`);
  check("D40", "events/:id → event, takenSeats, soldOut", pEvent.status === 200 && pEvent.body?.event?._id === PARTNER_TEST_ID && Array.isArray(pEvent.body?.takenSeats) && typeof pEvent.body?.soldOut === "boolean", `${pEvent.status}`);
  const noEvent = await papi("A", "GET", `${API}/events/nie-ma-kursu`);
  check("D35", "zły kurs → 404 EVENT_NOT_FOUND w formacie partnera", noEvent.status === 404 && isPartnerError(noEvent, "EVENT_NOT_FOUND"), `${noEvent.status}`);

  // --- Webhook: nowy adres webhook.site na przebieg ---

  let hook = null; // { uuid, url, webhookId, secret }
  try {
    const tokenRes = await fetch("https://webhook.site/token", { method: "POST", headers: { accept: "application/json" } });
    const token = await tokenRes.json();
    if (token?.uuid) hook = { uuid: token.uuid, url: `https://webhook.site/${token.uuid}` };
  } catch (err) {
    note(`webhook.site niedostępny (${err.message}) — pomijam sprawdzanie dostaw.`);
  }
  async function hookRequests() {
    if (!hook) return [];
    try {
      const res = await fetch(`https://webhook.site/token/${hook.uuid}/requests?sorting=oldest&per_page=100`, { headers: { accept: "application/json" } });
      const json = await res.json();
      return (json.data ?? []).map((r) => {
        const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
        let parsed;
        try {
          parsed = JSON.parse(r.content);
        } catch {
          parsed = undefined;
        }
        return { headers, raw: r.content, body: parsed, at: Date.parse(r.created_at?.replace(" ", "T") + "Z") };
      });
    } catch {
      return [];
    }
  }
  /** Czeka na zdarzenie danego typu dla rezerwacji (≤ timeoutMs); zwraca wszystkie pasujące. */
  async function waitForEvent(type, reservationId, timeoutMs = WEBHOOK_WAIT_MS) {
    const started = Date.now();
    for (;;) {
      const matching = (await hookRequests()).filter((r) => r.body?.type === type && r.body?.data?.reservationId === reservationId);
      if (matching.length || Date.now() - started > timeoutMs) return { matching, waitedMs: Date.now() - started };
      await sleep(3_000);
    }
  }

  if (hook) {
    const created = await papi("A", "POST", `${API}/webhooks`, { json: { url: hook.url } });
    hook.webhookId = created.body?.webhookId;
    hook.secret = created.body?.secret;
    check(
      "D43",
      "POST /webhooks → 201 { webhookId: wh_…, secret: whsec_… }",
      created.status === 201 && /^wh_[0-9a-f]{32}$/.test(hook.webhookId ?? "") && /^whsec_[0-9a-f]{64}$/.test(hook.secret ?? ""),
      `${created.status}`,
    );
    if (created.status !== 201) hook = null;
  }
  const badUrls = [
    "http://localhost/hook",
    "http://127.0.0.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/hook",
    "https://user:pass@example.com/hook",
    "ftp://example.com/hook",
  ];
  const badHooks = [];
  for (const url of badUrls) badHooks.push(await papi("A", "POST", `${API}/webhooks`, { json: { url } }));
  check(
    "Z86",
    "webhook na localhost / 127.0.0.1 / 169.254.169.254 / 10.x / user:pass@ / ftp → 400",
    badHooks.every((r) => r.status === 400 && isPartnerError(r, "VALIDATION_ERROR")),
    badHooks.map((r) => r.status).join(", "),
  );
  if (IS_LOCAL && badHooks[0].status !== 400) note("lokalnie PARTNER_WEBHOOK_ALLOW_LOCAL=1 przepuszcza http://localhost — to oczekiwane tylko poza Vercelem.");

  // --- Rezerwacje partnera (D37, D38) ---

  const r1 = await reservePartner("A", body("Partner-A"));
  check(
    "D37",
    "rezerwacja partnera → 201 { reservationId, expiresAt }",
    r1.status === 201 && JSON.stringify(Object.keys(r1.body ?? {}).sort()) === JSON.stringify(["expiresAt", "reservationId"]),
    `${r1.status} ${JSON.stringify(Object.keys(r1.body ?? {}))}`,
  );
  const r1Id = r1.body?.reservationId;
  // --slow: rezerwacja bez potwierdzenia — wygaśnie przy aktywnym webhooku (reservation.expired) i dostanie 410.
  const slowRes = SLOW ? await reservePartner("A", body("Partner-slow")) : null;

  const validation = [
    ["{}", { json: {} }],
    ["liczby", { json: { eventId: 1, seatId: 2, customerName: 3, email: 4 } }],
    ["za długie imię", { json: body("x", { customerName: "J".repeat(101) }) }],
    ["zły e-mail", { json: body("x", { email: "nie-email" }) }],
    ["nie-JSON", { raw: "to nie json", headers: { "content-type": "application/json" } }],
    ["11 kB", { raw: JSON.stringify({ ...person("x"), eventId: PARTNER_TEST_ID, seatId: "1-1", pad: "x".repeat(11 * 1024) }), headers: { "content-type": "application/json" } }],
  ];
  const valRes = [];
  for (const [label, opts] of validation) valRes.push([label, await papi("A", "POST", `${API}/reservations`, opts)]);
  check(
    "Z94",
    "zła rezerwacja (puste, liczby, za długie, zły e-mail, nie-JSON, 11 kB) → 400 VALIDATION_ERROR, nigdy 5xx",
    valRes.every(([, r]) => r.status === 400 && isPartnerError(r, "VALIDATION_ERROR")),
    valRes.map(([l, r]) => `${l} ${r.status}`).join(", "),
  );

  const bRead = await papi("B", "GET", `${API}/reservations/${r1Id}`);
  const bConfirm = await papi("B", "POST", `${API}/reservations/${r1Id}/confirm`);
  check("Z77", "partner-b czyta i potwierdza rezerwację partner-a → 404", bRead.status === 404 && bConfirm.status === 404 && isPartnerError(bRead, "RESERVATION_NOT_FOUND"), `GET ${bRead.status}, confirm ${bConfirm.status}`);
  const publicRes = await request("POST", "/api/reservations", { json: body("Publiczny") });
  const publicViaPartner = await papi("A", "GET", `${API}/reservations/${publicRes.body?.reservationId}`);
  check("D37", "rezerwacja ze strony przez API partnera → 404", publicRes.status === 201 && publicViaPartner.status === 404, `${publicRes.status} → ${publicViaPartner.status}`);

  // --- Idempotency-Key (D39, Z80) ---

  const idemBody = body("Idem");
  const idemKey = `atk-${RUN}-1`;
  const idem = [];
  for (let i = 0; i < 3; i++) idem.push(await reservePartner("A", idemBody, { "idempotency-key": idemKey }));
  check(
    "D39",
    "ten sam Idempotency-Key 3× → ta sama odpowiedź (201), powtórki z Idempotent-Replayed: true",
    idem.every((r) => r.status === 201 && r.text === idem[0].text) && idem.slice(1).every((r) => r.headers.get("idempotent-replayed") === "true"),
    idem.map((r) => `${r.status}${r.headers.get("idempotent-replayed") ? " replay" : ""}`).join(", "),
  );
  const reused = await reservePartner("A", body("Idem-inny"), { "idempotency-key": idemKey });
  check("Z79", "ten sam klucz z inną treścią → 400 IDEMPOTENCY_KEY_REUSED", reused.status === 400 && isPartnerError(reused, "IDEMPOTENCY_KEY_REUSED"), `${reused.status}`);
  const parallelBody = body("Idem-równolegle");
  const parallel = await Promise.all(Array.from({ length: 5 }, () => reservePartner("A", parallelBody, { "idempotency-key": `atk-${RUN}-2` })));
  const parallelIds = new Set(parallel.filter((r) => r.status === 201).map((r) => r.body?.reservationId));
  check(
    "Z79",
    "5 równoległych z tym samym kluczem → jedna rezerwacja (reszta replay albo 409 IDEMPOTENCY_IN_PROGRESS)",
    parallelIds.size === 1 && parallel.every((r) => r.status === 201 || (r.status === 409 && isPartnerError(r, "IDEMPOTENCY_IN_PROGRESS"))),
    parallel.map((r) => r.status).join(", "),
  );
  const heldPartnerId = [...parallelIds][0];

  // --- Potwierdzenie (D38) ---

  const conf = await Promise.all(Array.from({ length: 5 }, () => confirm("A", r1Id)));
  const codes = new Set(conf.map((r) => r.body?.code));
  check("Z80", "5 równoległych confirm → 200 i jeden kod biletu", conf.every((r) => r.status === 200) && codes.size === 1 && CODE_REGEX.test([...codes][0] ?? ""), `${conf.map((r) => r.status).join(", ")} kody ${codes.size}`);
  const code = [...codes][0];
  const again = await papi("A", "POST", `${API}/reservations/${r1Id}/confirm`);
  check("D38", "ponowny confirm → 200 z tym samym kodem", again.status === 200 && again.body?.code === code, `${again.status}`);
  const afterConfirm = await papi("A", "GET", `${API}/reservations/${r1Id}`);
  check(
    "D38",
    "GET po potwierdzeniu → paid z kodem, bez e-maila i imienia",
    afterConfirm.status === 200 && afterConfirm.body?.status === "paid" && afterConfirm.body?.code === code && !/@|customerName/.test(afterConfirm.text),
    `${afterConfirm.status} ${afterConfirm.body?.status}`,
  );
  const ticket = await get(`/api/tickets/${code}`);
  check("D38", "bilet z potwierdzenia działa w GET /api/tickets/:code", ticket.status === 200, `${ticket.status}`);
  const pubCheckout = await request("POST", `/api/reservations/${heldPartnerId}/checkout`, { json: {} });
  check(
    "Z81",
    "publiczny checkout rezerwacji partnera → 409 PARTNER_RESERVATION",
    pubCheckout.status === 409 && pubCheckout.body?.error === "PARTNER_RESERVATION",
    `${pubCheckout.status} ${pubCheckout.body?.error ?? ""}`,
  );

  // --- Zdarzenie ticket.purchased na webhook.site (D41, D42) ---

  if (hook) {
    const { matching, waitedMs } = await waitForEvent("ticket.purchased", r1Id);
    eventsReceived += matching.length;
    const ev = matching[0];
    check("D41", `ticket.purchased dla potwierdzenia dotarł na webhook.site (≤ ${WEBHOOK_WAIT_MS / 1000} s)`, Boolean(ev), ev ? `po ${Math.round(waitedMs / 1000)} s` : "brak");
    if (ev) {
      check("Z87", "X-Signature poprawny — sprawdzony kodem z /docs, ±5 min (Z96)", verifyKonduktorSignature(ev.raw, ev.headers, hook.secret), `ts ${ev.headers["x-timestamp"]}`);
      check(
        "D42",
        "nagłówki X-Event-Id (= id), X-Event-Type, User-Agent Konduktor-Webhooks/1.0",
        ev.headers["x-event-id"] === ev.body.id && ev.headers["x-event-type"] === "ticket.purchased" && /^Konduktor-Webhooks\/1\.0/.test(ev.headers["user-agent"] ?? ""),
        `${ev.headers["x-event-type"]}, ${ev.headers["user-agent"]}`,
      );
      const d = ev.body.data ?? {};
      check(
        "Z89",
        "data zgodne z rezerwacją (kod, kurs, kanał api, paidWith partner), bez e-maila i imienia",
        d.reservationId === r1Id && d.code === code && d.eventId === PARTNER_TEST_ID && d.channel === "api" && d.paidWith === "partner" && !/@|customerName|email/.test(ev.raw),
        JSON.stringify({ code: d.code, channel: d.channel, paidWith: d.paidWith }),
      );
      check("Z84", "dokładnie jedno ticket.purchased dla tej rezerwacji (5 równoległych confirm)", matching.length === 1, `${matching.length}`);
    }
  }

  // --- MCP (D44) ---

  const mcpNoKey = await mcp(null, "tools/list");
  check("D44", "MCP bez klucza → 401 w formacie partnera", mcpNoKey.status === 401 && isPartnerError(mcpNoKey, "UNAUTHORIZED"), `${mcpNoKey.status}`);
  const init = await mcp("A", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "konduktor-attack", version: "1.0.0" } });
  check("D44", "initialize → serverInfo", init.status === 200 && typeof init.rpc?.result?.serverInfo?.name === "string", `${init.status} ${init.rpc?.result?.serverInfo?.name ?? ""}`);
  const list = await mcp("A", "tools/list");
  const toolNames = (list.rpc?.result?.tools ?? []).map((t) => t.name).sort();
  check("D44", "tools/list → 4 narzędzia", JSON.stringify(toolNames) === JSON.stringify(["get_reservation", "get_seats", "reserve_seat", "search_events"]), toolNames.join(", "));
  const search = await tool("A", "search_events", { date: "2027-06-04" });
  const found = search.data?.events ?? [];
  check(
    "D44",
    "search_events({ date: 2027-06-04 }) → kursy tylko tego dnia, z departureLocal i priceLabel",
    !search.isError && found.length > 0 && found.every((e) => e.departureLocal?.includes("4 czerwca 2027") && typeof e.priceLabel === "string"),
    `${found.length} kursów`,
  );
  const seatsRes = await tool("A", "get_seats", { eventId: PARTNER_TEST_ID });
  check("D44", "get_seats(partner-test) → wolne miejsca bez danych klientów", !seatsRes.isError && Array.isArray(seatsRes.data?.freeSeats) && seatsRes.data.freeSeats.length > 0 && !/@/.test(JSON.stringify(seatsRes.data)), `${seatsRes.data?.freeSeats?.length ?? "?"} wolnych`);
  const mcpBody = body("Asystent");
  const reserved = await tool("A", "reserve_seat", { ...mcpBody, partnerId: "partner-b", channel: "api" });
  const mcpId = reserved.data?.reservationId;
  check(
    "D44",
    "reserve_seat → paymentUrl = <APP_URL>/reservations/<id>",
    !reserved.isError && typeof reserved.data?.paymentUrl === "string" && reserved.data.paymentUrl.endsWith(`/reservations/${mcpId}`),
    reserved.data?.paymentUrl ?? JSON.stringify(reserved.error),
  );
  if (reserved.data?.paymentUrl && !reserved.data.paymentUrl.startsWith(BASE)) note(`paymentUrl prowadzi na ${new URL(reserved.data.paymentUrl).origin}, a atak idzie na ${BASE} — sprawdź APP_URL.`);
  const page = mcpId ? await get(`/reservations/${mcpId}`) : { status: 0 };
  check("D44", "strona z paymentUrl odpowiada 200", page.status === 200, `${page.status}`);
  const held = await tool("A", "get_reservation", { reservationId: mcpId });
  check("D44", "get_reservation → held z paymentUrl", !held.isError && held.data?.status === "held" && typeof held.data?.paymentUrl === "string", `${held.data?.status ?? JSON.stringify(held.error)}`);
  const asB = await tool("B", "get_reservation", { reservationId: mcpId });
  check("Z93", "reserve_seat z partnerId partner-b w argumentach → rezerwacja i tak partner-a (partner-b: RESERVATION_NOT_FOUND)", asB.isError && asB.error?.code === "RESERVATION_NOT_FOUND", `${asB.error?.code ?? "brak błędu"}`);
  const confirmMcp = await papi("A", "POST", `${API}/reservations/${mcpId}/confirm`);
  check("Z81", "confirm rezerwacji asystenta przez API → 409 ASSISTANT_RESERVATION", confirmMcp.status === 409 && isPartnerError(confirmMcp, "ASSISTANT_RESERVATION"), `${confirmMcp.status}`);
  const badArgs = await tool("A", "search_events", { query: "x".repeat(101) });
  check("Z91", "złe argumenty narzędzia → błąd narzędzia VALIDATION_ERROR, nie 500", badArgs.status === 200 && badArgs.isError && badArgs.error?.code === "VALIDATION_ERROR", `${badArgs.status} ${badArgs.error?.code ?? ""}`);

  // --- --slow: wygasanie (D41) — przy aktywnym webhooku ---

  if (SLOW && slowRes?.status === 201) {
    section("--slow: [E5] wygaśnięcie rezerwacji partnera");
    const slowId = slowRes.body.reservationId;
    const expiresAt = Date.parse(slowRes.body.expiresAt);
    const wait = expiresAt + 5_000 - Date.now();
    if (wait > 0) {
      console.log(`  czekam ${Math.round(wait / 1000)} s na wygaśnięcie ${slowId}…`);
      await sleep(wait);
    }
    if (hook) {
      // Na produkcji zdarzenie tworzy zegar (cron-job.org co minutę); lokalnie zegara nie ma — budzi je odczyt rezerwacji.
      if (IS_LOCAL) await papi("A", "GET", `${API}/reservations/${slowId}`);
      const { matching } = await waitForEvent("reservation.expired", slowId, 150_000);
      eventsReceived += matching.length;
      const ev = matching[0];
      const delay = ev ? Math.round((ev.at - expiresAt) / 1000) : null;
      check(
        "D41",
        "reservation.expired dotarł na webhook.site z poprawnym podpisem",
        Boolean(ev) && verifyKonduktorSignature(ev.raw, ev.headers, hook.secret),
        ev ? `${delay} s po expiresAt${IS_LOCAL ? " (lokalnie wyzwolone odczytem)" : ""}` : "brak w 150 s",
      );
      const purchasedToo = (await hookRequests()).some((r) => r.body?.type === "ticket.purchased" && r.body?.data?.reservationId === slowId);
      check("Z82", "wygasła rezerwacja nie dostała ticket.purchased", !purchasedToo, "");
    }
    const late = await papi("A", "POST", `${API}/reservations/${slowId}/confirm`);
    check("Z80", "confirm po TTL + 5 s → 410 RESERVATION_EXPIRED", late.status === 410 && isPartnerError(late, "RESERVATION_EXPIRED"), `${late.status}`);
  }

  // --- DELETE webhooka (D43) ---

  if (hook) {
    const del = await papi("A", "DELETE", `${API}/webhooks/${hook.webhookId}`);
    const delAgain = await papi("A", "DELETE", `${API}/webhooks/${hook.webhookId}`);
    const delB = await papi("B", "DELETE", `${API}/webhooks/${hook.webhookId}`);
    check("Z88", "DELETE /webhooks/:id → 200, drugi raz 200, partner-b → 404", del.status === 200 && delAgain.status === 200 && delB.status === 404, `${del.status}, ${delAgain.status}, B ${delB.status}`);
    const r2 = await reservePartner("A", body("Po-DELETE"));
    const r2Id = r2.body?.reservationId;
    const c2 = await confirm("A", r2Id);
    await sleep(20_000);
    const after = (await hookRequests()).filter((r) => r.body?.data?.reservationId === r2Id);
    check("Z88", "po DELETE potwierdzenie nie daje zdarzenia na tym adresie (20 s)", c2.status === 200 && after.length === 0, `confirm ${c2.status}, zdarzeń ${after.length}`);
  }

  // --- Limit 60/min na klucz (D36, Z78) — na końcu, bo zużywa okno ---

  section("[E5] Limit partnera 60/min (D36)");
  console.log("  czekam na puste okno klucza A…");
  await emptyWindow("A");
  const burst = await Promise.all(Array.from({ length: 65 }, () => papi("A", "GET", `${API}/events`, { count: false })));
  const bDuring = await papi("B", "GET", `${API}/events`);
  const ok = burst.filter((r) => r.status === 200).length;
  const limited = burst.filter((r) => r.status === 429);
  const retryAfter = Math.max(1, ...limited.map((r) => Number(r.headers.get("retry-after")) || 0));
  check(
    "Z78",
    "65 żądań kluczem A naraz → dokładnie 60 × 200, reszta 429 z Retry-After i X-RateLimit-Remaining: 0",
    ok === PARTNER_LIMIT &&
      limited.length === 65 - PARTNER_LIMIT &&
      limited.every((r) => Number(r.headers.get("retry-after")) >= 1 && r.headers.get("x-ratelimit-remaining") === "0" && isPartnerError(r, "RATE_LIMITED")),
    `200 × ${ok}, 429 × ${limited.length}, Retry-After ${retryAfter} s`,
  );
  check("D36", "w tej samej chwili klucz B → 200 (osobny limit)", bDuring.status === 200, `${bDuring.status}`);
  console.log(`  czekam Retry-After ${retryAfter} s…`);
  await sleep(retryAfter * 1000 + 500);
  const afterLimit = await papi("A", "GET", `${API}/events`, { count: false });
  check("D36", "po Retry-After klucz A znów 200", afterLimit.status === 200, `${afterLimit.status}`);
  windows.A = [];

  // --- Format błędów partnera i wycieki ---

  const json = partnerErrors.filter((r) => r.body !== undefined);
  check("D35", "każdy błąd API partnera ma { error: { code, message } }", json.every((r) => isPartnerError(r)), `${json.length} odpowiedzi`);
  const leaks = partnerErrors.filter((r) => LEAK_PATTERNS.some((p) => p.test(r.text)));
  check("Z89", "żaden błąd partnera nie zdradza stack trace, Mongo, ścieżek ani kluczy", leaks.length === 0, leaks.map((l) => l.path.slice(0, 40)).join(", "));
  const fiveXX = partnerErrors.filter((r) => r.status >= 500);
  check("Z94", "żadna odpowiedź API partnera nie była 5xx", fiveXX.length === 0, fiveXX.map((r) => `${r.method} ${r.path.slice(0, 40)} → ${r.status}`).join(", "));
  check("§3", `najwyżej ${CONFIRM_BUDGET} potwierdzenia na ${PARTNER_TEST_ID} w przebiegu`, confirmed.size <= CONFIRM_BUDGET, `${confirmed.size}`);

  return { confirms: confirmed.size, totals, eventsReceived, webhook: Boolean(hook) };
}
