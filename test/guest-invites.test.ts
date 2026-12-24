// Завдання 6.1: запрошення, гостьовий доступ, межа дати (docs/spec/phase-6.md, розділ 13, P6.1–P6.4).
// Час — відносно GUEST_ACCESS_UNTIL_MS (U), не справжньої дати. Учасник — 111 (тестовий секрет "111, 222"), гості — 333, 444.
// DO: arm на справжнє майбутнє (справжній alarm сам не спрацює), t.dueAt переписується, alarm() — з годинником i.clock = () => T.
import { runInDurableObject } from "cloudflare:test";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { canAccess } from "../src/access";
import { handleRequest, telegramHandler } from "../src/app";
import { GUEST_WELCOME, INVITE_CLOSED, INVITE_FULL, INVITE_INVALID, INVITE_LIMIT, MEAL_LIMIT, NOT_UNDERSTOOD } from "../src/bot/texts";
import { AI_DAILY_LIMIT_MICRO, FOOD_CALL_EST_MICRO, FOOD_MODEL, GUEST_ACCESS_UNTIL_MS, GUESTS_MAX, INVITES_PER_DAY, INVITE_TTL_MS } from "../src/config";
import { runCron } from "../src/cron";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { generateInviteCode, guestLastDay, inviteHash } from "../src/domain/invite";
import { normalizeAlias } from "../src/domain/text";
import type { RestState } from "../src/domain/rest";
import { localDate, localParts } from "../src/domain/time";
import type { Env } from "../src/env";
import type { RestTimer } from "../src/rest/timer-do";
import { restTimerPort } from "../src/rest/port";
import { TABLES, type Table, botInfo, count, env, fakeTelegram, outgoingProblems, resetDb, textUpdate, webhookRequest } from "./helpers";

const repo = createRepo(createDb(env.DB));
const U = GUEST_ACCESS_UNTIL_MS;
const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const NOW = U - 10 * DAY;
/** Найближчий до межі день тижня (0 — неділя) до неї (`dir` −1) чи після, о `hour` за Києвом: дату гостей ще продовжуватимуть. */
function nearLimit(weekday: number, dir: 1 | -1, hour: number): number {
  let midnight = dir < 0 ? U - DAY : U;
  while (new Date(midnight + 12 * H).getUTCDay() !== weekday) midnight += dir * DAY;
  return midnight + hour * H;
}
const MEMBER = 111;
const MEMBER2 = 222;
const G1 = 333;
const G2 = 444;
const KEY = "sk-ant-test-0000000000";
const DATE = "31.01.2027";

let tg = fakeTelegram();
let updateId = 1;
let ai: { calls: number; fetch: typeof fetch };
let logSpies: MockInstance[] = [];

function fakeAi() {
  const s = { calls: 0, fetch: (async () => {
    s.calls++;
    return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "test" } }), { status: 500 });
  }) as typeof fetch };
  return s;
}

beforeEach(async () => {
  await resetDb();
  tg = fakeTelegram();
  ai = fakeAi();
  updateId = 1;
  logSpies = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
  await repo.upsertUser(MEMBER, "Денис", 0);
});
afterEach(() => {
  for (const s of logSpies) s.mockRestore();
  expect(outgoingProblems(tg.calls)).toEqual([]);
});

// --- Вебхук ---
async function send(update: Update, o: { t?: number; env?: Env } = {}): Promise<Response> {
  const t = o.t ?? NOW;
  const e = o.env ?? env;
  const handler = telegramHandler(e, { fetch: tg.fetch, botInfo, now: () => t, anthropicFetch: ai.fetch });
  return handleRequest(webhookRequest(update), e, handler, () => t, { fetch: tg.fetch });
}
const say = (from: number, text: string, o: { t?: number; env?: Env } = {}) => send(textUpdate(updateId++, from, text, { firstName: `Ім${from}` }), o);
function cb(from: number, data: string): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: "cb" + updateId,
      from: { id: from, is_bot: false, first_name: `Ім${from}` },
      chat_instance: "ci",
      data,
      message: { message_id: 7, date: 0, chat: { id: from, type: "private", first_name: `Ім${from}` }, text: "екран" },
    },
  } as Update;
}
function photo(from: number): Update {
  const id = updateId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 0,
      from: { id: from, is_bot: false, first_name: `Ім${from}` },
      chat: { id: from, type: "private", first_name: `Ім${from}` },
      photo: [{ file_id: "big", file_unique_id: "b", width: 1280, height: 960, file_size: 180_000 }],
    },
  } as Update;
}

const sends = (chatId?: number) => tg.calls.filter((c) => c.method === "sendMessage" && (chatId === undefined || c.payload.chat_id === chatId));
const textsTo = (chatId: number) => sends(chatId).map((c) => String(c.payload.text));

/** Учасник командою — новий код (з тексту посилання). */
async function newCode(t = NOW, from = MEMBER): Promise<string> {
  const before = sends(from).length;
  await say(from, "/zaproshennia", { t });
  const text = textsTo(from).slice(before).join("\n");
  const m = /\?start=([A-Za-z0-9_-]+)/.exec(text);
  if (!m) throw new Error("немає посилання: " + text);
  return m[1]!;
}

/** Запрошення напряму (оминаючи команду). */
async function insertInvite(code: string, createdAt: number, expiresAt: number, createdBy = MEMBER, usedBy: number | null = null): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO invites (code_hash, created_by, created_at, expires_at, used_by, used_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await inviteHash(code), createdBy, createdAt, expiresAt, usedBy, usedBy === null ? null : createdAt + 1)
    .run();
  return r.meta.last_row_id;
}

/** Гість напряму: використане запрошення + рядок guest_access. */
async function addGuest(userId: number, untilMs = U, grantedAt = NOW - DAY): Promise<void> {
  const inviteId = await insertInvite(generateInviteCode(), grantedAt - 1, grantedAt + H, MEMBER, userId);
  await env.DB.prepare("UPDATE invites SET used_at = ? WHERE id = ?").bind(grantedAt, inviteId).run();
  await env.DB.prepare("INSERT INTO guest_access (user_id, invite_id, granted_at, until_ms) VALUES (?, ?, ?, ?)").bind(userId, inviteId, grantedAt, untilMs).run();
}

const invitesRows = () =>
  env.DB.prepare("SELECT id, code_hash, created_by, created_at, expires_at, used_by, used_at FROM invites ORDER BY id")
    .all<{ id: number; code_hash: string; created_by: number; created_at: number; expires_at: number; used_by: number | null; used_at: number | null }>()
    .then((r) => r.results);
const guestRows = () =>
  env.DB.prepare("SELECT user_id, invite_id, granted_at, until_ms FROM guest_access ORDER BY user_id")
    .all<{ user_id: number; invite_id: number; granted_at: number; until_ms: number }>()
    .then((r) => r.results);
const usedBy = async (code: string) =>
  (await env.DB.prepare("SELECT used_by FROM invites WHERE code_hash = ?").bind(await inviteHash(code)).first<{ used_by: number | null }>())?.used_by;
async function counts(): Promise<Record<Table, number>> {
  const out = {} as Record<Table, number>;
  for (const t of TABLES) out[t] = await count(t);
  return out;
}
/** Код не міститься в жодному стовпці жодного рядка жодної таблиці БД. */
async function expectCodeNowhere(code: string): Promise<void> {
  const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
  expect(tables.length).toBeGreaterThan(20);
  for (const { name } of tables) {
    const rows = (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results;
    expect(JSON.stringify(rows), name).not.toContain(code);
  }
}
const hasUser = async (id: number) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(id).first<{ n: number }>())!.n === 1;


// --- Конвеєр фото їжі (P6.3.9, P6.5) ---
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 200 }, (_, i) => i % 256)]);
/** Telegram для конвеєра фото: getFile і завантаження файлу, решта — ok (картка прийому — message_id 500). */
function photoTg() {
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/file/bot")) return new Response(JPEG);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, payload });
    if (method === "getFile") return Response.json({ ok: true, result: { file_id: "big", file_unique_id: "ub", file_size: JPEG.length, file_path: "photos/big.jpg" } });
    const result = method === "sendMessage" ? { message_id: 500, date: 0, chat: { id: G1, type: "private" } } : true;
    return Response.json({ ok: true, result });
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
}
type FoodItem = { name_uk: string; grams: number; kcal_100: number; protein_100: number; fat_100: number; carbs_100: number; confidence: string };
const RICE: FoodItem = { name_uk: "рис варений", grams: 180, kcal_100: 130, protein_100: 3, fat_100: 1, carbs_100: 28, confidence: "high" };
/** Anthropic з валідною відповіддю фото (2500 вх. + 1000 вих. = FOOD_CALL_EST_MICRO); тіла запитів — для перевірки `<known_foods>`. */
function foodAi(item: FoodItem = RICE) {
  const s = { calls: 0, bodies: [] as string[], fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
    s.calls++;
    s.bodies.push(String(init?.body ?? ""));
    const body = {
      id: "msg_test", type: "message", role: "assistant", model: FOOD_MODEL,
      content: [{ type: "text", text: JSON.stringify({ not_food: false, items: [item] }) }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 2500, output_tokens: 1000 },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "request-id": "req_test" } });
  }) as typeof fetch };
  return s;
}
async function sendVia(update: Update, ptg: ReturnType<typeof photoTg>, a: ReturnType<typeof foodAi>, t = NOW): Promise<void> {
  const e = { ...env, ANTHROPIC_API_KEY: KEY };
  const handler = telegramHandler(e, { fetch: ptg.fetch, botInfo, now: () => t, anthropicFetch: a.fetch, foodTimeoutMs: 2000 });
  expect((await handleRequest(webhookRequest(update), e, handler, () => t, { fetch: ptg.fetch })).status).toBe(200);
}
const sendPhoto = (from: number, ptg: ReturnType<typeof photoTg>, a: ReturnType<typeof foodAi>) => sendVia(photo(from), ptg, a);

// ---------------------------------------------------------------------------------------------------------------------

describe("P6.1 запрошення (команда /zaproshennia)", () => {
  it("P6.1.1: учасник → посилання з 22 символами; рядок invites з хешем; коду немає в жодному стовпці БД", async () => {
    await say(MEMBER, "/zaproshennia");
    const text = textsTo(MEMBER).at(-1)!;
    const m = /https:\/\/t\.me\/trener_test_bot\?start=([A-Za-z0-9_-]+)/.exec(text);
    expect(m).not.toBeNull();
    const code = m![1]!;
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(text).toContain(`до ${DATE} включно`);
    expect(await invitesRows()).toEqual([
      { id: expect.any(Number), code_hash: await inviteHash(code), created_by: MEMBER, created_at: NOW, expires_at: NOW + 72 * H, used_by: null, used_at: null },
    ]);
    await expectCodeNowhere(code);
  });

  it("P6.1.2: за годину до межі → expires_at = GUEST_ACCESS_UNTIL_MS", async () => {
    await newCode(U - H);
    expect((await invitesRows())[0]!.expires_at).toBe(U);
  });

  it("P6.1.3: 5 запрошень за 24 год (частину використано) → 6-те INVITE_LIMIT, рядків 5", async () => {
    await addGuest(G1); // використане запрошення, створене NOW − 1 доба − 1 мс + … : поза вікном — не рахується
    await env.DB.prepare("DELETE FROM guest_access").run();
    await env.DB.prepare("DELETE FROM invites").run();
    const used = await insertInvite(generateInviteCode(), NOW - DAY + 1, NOW + H, MEMBER, G1); // найстаріше — ще в межах 24 год
    expect(used).toBeGreaterThan(0);
    for (let i = 0; i < INVITES_PER_DAY - 1; i++) await insertInvite(generateInviteCode(), NOW - i * H, NOW + H);
    await say(MEMBER, "/zaproshennia");
    expect(textsTo(MEMBER).at(-1)).toBe(INVITE_LIMIT);
    expect(INVITE_LIMIT).toContain(String(INVITES_PER_DAY));
    expect(await count("invites")).toBe(INVITES_PER_DAY);
  });

  it("P6.1.3: найстаріше з 5 створене 24 год + 1 мс тому → нове створено", async () => {
    await insertInvite(generateInviteCode(), NOW - DAY - 1, NOW + H, MEMBER, G1);
    for (let i = 0; i < INVITES_PER_DAY - 1; i++) await insertInvite(generateInviteCode(), NOW - i * H, NOW + H);
    await newCode();
    expect(await count("invites")).toBe(INVITES_PER_DAY + 1);
  });

  it("P6.1.4: 4 запрошення, 2 команди паралельно → рядків рівно 5, одна відповідь INVITE_LIMIT (Г2)", async () => {
    for (let i = 0; i < INVITES_PER_DAY - 1; i++) await insertInvite(generateInviteCode(), NOW - i * H, NOW + H);
    await Promise.all([say(MEMBER, "/zaproshennia"), say(MEMBER, "/zaproshennia")]);
    expect(await count("invites")).toBe(INVITES_PER_DAY);
    const texts = textsTo(MEMBER);
    expect(texts.filter((t) => t === INVITE_LIMIT)).toHaveLength(1);
    expect(texts.filter((t) => t.includes("?start="))).toHaveLength(1);
  });

  it("P6.1.5: активний гість → відповідь байт у байт як на /xyz, рядків invites не додано", async () => {
    await addGuest(G1);
    const before = await count("invites");
    await say(G1, "/xyz");
    const unknown = sends(G1).at(-1)!.payload;
    await say(G1, "/zaproshennia");
    const reply = sends(G1).at(-1)!.payload;
    expect(sends(G1)).toHaveLength(2);
    expect(JSON.stringify(reply)).toBe(JSON.stringify(unknown));
    expect(String(unknown.text)).toContain(NOT_UNDERSTOOD.slice(0, 10));
    expect(await count("invites")).toBe(before);
  });

  it.each([
    ["= межа", U],
    ["межа + доба", U + DAY],
  ])("P6.1.6: now %s → INVITE_CLOSED з датою 31.01.2027, 0 рядків", async (_n, t) => {
    await say(MEMBER, "/zaproshennia", { t });
    expect(textsTo(MEMBER)).toEqual([INVITE_CLOSED(DATE)]);
    expect(INVITE_CLOSED(DATE)).toContain("31.01.2027");
    expect(await count("invites")).toBe(0);
  });

  it("P6.1.7: GUESTS_MAX рядків guest_access → INVITE_FULL, нових рядків немає", async () => {
    for (let i = 0; i < GUESTS_MAX; i++) await addGuest(10_000 + i);
    const before = await count("invites");
    await say(MEMBER, "/zaproshennia");
    expect(textsTo(MEMBER)).toEqual([INVITE_FULL]);
    expect(INVITE_FULL).toContain(String(GUESTS_MAX));
    expect(await count("invites")).toBe(before);
  });

  it("P6.1.8: 1000 кодів — усі різні, усі 22 символи base64url", () => {
    const codes = Array.from({ length: 1000 }, () => generateInviteCode());
    expect(new Set(codes).size).toBe(1000);
    for (const c of codes) expect(c).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("P6.2 вхід за посиланням", () => {
  it("P6.2.1: валідний код від 333 → invites/guest_access записано; GUEST_WELCOME, далі екран анкети; рядок users", async () => {
    const code = await newCode();
    const inv = (await invitesRows())[0]!;
    const t = NOW + MIN;
    const res = await say(G1, `/start ${code}`, { t });
    expect(res.status).toBe(200);
    expect(await usedBy(code)).toBe(G1);
    expect((await invitesRows())[0]).toMatchObject({ used_by: G1, used_at: t });
    expect(await guestRows()).toEqual([{ user_id: G1, invite_id: inv.id, granted_at: t, until_ms: U }]);
    const texts = textsTo(G1);
    expect(texts[0]).toBe(GUEST_WELCOME(DATE));
    expect(texts[0]).toContain("31.01.2027");
    expect(texts.length).toBeGreaterThanOrEqual(2);
    expect(texts.slice(1).join("\n")).not.toContain(INVITE_INVALID);
    expect(await hasUser(G1)).toBe(true);
    expect(await count("onboarding_state")).toBe(1);
    // Рев'ю 6.1, Д2: і після погашення (обробник grammY отримав /start <код>) коду немає в жодному стовпці.
    await expectCodeNowhere(code);
  });

  it("P6.2.2: гість увійшов → наступне повідомлення й кнопка обробляються як від учасника (анкета йде далі)", async () => {
    // Учасник 222 і гість 333 проходять той самий шлях; відповіді (крім GUEST_WELCOME) мають збігатися.
    await repo.upsertUser(MEMBER2, "Ім222", 0);
    const code = await newCode();
    await say(MEMBER2, "/start");
    await say(G1, `/start ${code}`);
    const strip = (from: number) => tg.calls.filter((c) => c.payload.chat_id === from || c.method === "answerCallbackQuery").map((c) => ({ ...c.payload, chat_id: 0, callback_query_id: 0, text: String(c.payload.text ?? "").replaceAll(`Ім${from}`, "X") }));
    expect(textsTo(G1)[0]).toBe(GUEST_WELCOME(DATE));
    const memberStart = tg.calls.filter((c) => c.payload.chat_id === MEMBER2);
    const kb = memberStart.at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const data = kb.inline_keyboard.flat()[0]!.callback_data;
    tg.calls.length = 0;
    await send(cb(MEMBER2, data));
    const memberReply = strip(MEMBER2);
    tg.calls.length = 0;
    await send(cb(G1, data));
    const guestReply = strip(G1);
    expect(memberReply.length).toBeGreaterThan(0);
    expect(guestReply).toEqual(memberReply);
    tg.calls.length = 0;
    await say(G1, "/profil");
    expect(sends(G1).length).toBeGreaterThan(0);
  });

  describe("P6.2.3: невдача з будь-якої причини → рівно один INVITE_INVALID, 0 users/guest_access для 444, invites без змін, 1 рядок processed_updates", () => {
    async function expectInvalid(param: string, t: number): Promise<void> {
      const inv = await invitesRows();
      const guests = await guestRows();
      const pu = await count("processed_updates");
      tg.calls.length = 0;
      const res = await say(G2, `/start ${param}`, { t });
      expect(res.status).toBe(200);
      expect(tg.calls).toHaveLength(1);
      expect(textsTo(G2)).toEqual([INVITE_INVALID]);
      expect(await hasUser(G2)).toBe(false);
      expect(await guestRows()).toEqual(guests);
      expect(await invitesRows()).toEqual(inv);
      expect(await count("processed_updates")).toBe(pu + 1);
    }

    it("використаний код", async () => {
      const code = await newCode();
      await say(G1, `/start ${code}`);
      await expectInvalid(code, NOW + MIN);
    });
    it("expires_at ≤ now", async () => {
      const code = await newCode();
      await expectInvalid(code, NOW + INVITE_TTL_MS);
    });
    it("невідомий код 22 символи", async () => {
      await newCode();
      await expectInvalid(generateInviteCode(), NOW);
    });
    it.each([["abc"], ["23 символи"]])("параметр іншої довжини: %s", async (kind) => {
      const code = await newCode();
      await expectInvalid(kind === "abc" ? "abc" : code + "x", NOW);
    });
    it("now ≥ GUEST_ACCESS_UNTIL_MS (запрошення створене командою)", async () => {
      const code = await newCode(U - H);
      await expectInvalid(code, U);
    });
    it("GUESTS_MAX досягнуто", async () => {
      const code = await newCode();
      for (let i = 0; i < GUESTS_MAX; i++) await addGuest(10_000 + i);
      await expectInvalid(code, NOW);
    });
  });

  it.each([
    ["голий /start", () => textUpdate(0, G2, "/start")],
    ["текст привіт", () => textUpdate(0, G2, "привіт")],
    ["callback_query", () => cb(G2, "o:x")],
    ["/start@bot код", () => textUpdate(0, G2, `/start@trener_test_bot ${generateInviteCode()}`)],
    ["/start код зайве", () => textUpdate(0, G2, `/start ${generateInviteCode()} зайве`)],
  ])("P6.2.4: %s від 444 → 200, 0 викликів Telegram, 0 рядків у будь-якій таблиці", async (_n, make) => {
    await newCode();
    tg.calls.length = 0;
    const before = await counts();
    const u = make();
    (u as { update_id: number }).update_id = updateId++;
    const res = await send(u);
    expect(res.status).toBe(200);
    expect(tg.calls).toHaveLength(0);
    expect(await counts()).toEqual(before);
  });

  it("P6.2.5: активний гість, /start <інший валідний код> → GUEST_WELCOME + /start; код невикористаний; guest_access 1", async () => {
    const c1 = await newCode();
    const c2 = await newCode();
    await say(G1, `/start ${c1}`);
    tg.calls.length = 0;
    await say(G1, `/start ${c2}`);
    expect(textsTo(G1)[0]).toBe(GUEST_WELCOME(DATE));
    expect(textsTo(G1).length).toBeGreaterThanOrEqual(2);
    expect(await usedBy(c2)).toBeNull();
    expect(await count("guest_access")).toBe(1);
  });

  it("P6.2.6: учасник /start <валідний код> → звичайний /start без GUEST_WELCOME; код невикористаний", async () => {
    const code = await newCode();
    tg.calls.length = 0;
    await say(MEMBER, `/start ${code}`);
    expect(textsTo(MEMBER).length).toBeGreaterThan(0);
    expect(textsTo(MEMBER)).not.toContain(GUEST_WELCOME(DATE));
    expect(await usedBy(code)).toBeNull();
    expect(await count("guest_access")).toBe(0);
  });

  it("P6.2.7: той самий апдейт /start <код> двічі → одна серія відповідей, один рядок guest_access", async () => {
    const code = await newCode();
    tg.calls.length = 0;
    const u = textUpdate(updateId++, G1, `/start ${code}`);
    await send(u);
    const first = tg.calls.length;
    expect(first).toBeGreaterThan(0);
    await send(u, { t: NOW + MIN });
    expect(tg.calls).toHaveLength(first);
    expect(await count("guest_access")).toBe(1);
  });

  it("P6.2.7: той самий апдейт /start <невалідний> від 444 двічі → рівно один INVITE_INVALID (Г5)", async () => {
    const u = textUpdate(updateId++, G2, `/start ${generateInviteCode()}`);
    await send(u);
    await send(u);
    expect(textsTo(G2)).toEqual([INVITE_INVALID]);
    expect(await count("processed_updates")).toBe(1);
  });

  it("P6.2.8: ALLOWED_TELEGRAM_IDS порожній → /start <валідний код> від 444 і будь-що від активного гостя — тиша, 0 записів", async () => {
    const code = await newCode();
    await addGuest(G1);
    tg.calls.length = 0;
    for (const raw of ["", undefined]) {
      const e = { ...env, ALLOWED_TELEGRAM_IDS: raw };
      const before = await counts();
      await say(G2, `/start ${code}`, { env: e });
      await say(G1, "/start", { env: e });
      await say(G1, "привіт", { env: e });
      await send(cb(G1, "o:x"), { env: e });
      expect(tg.calls).toHaveLength(0);
      expect(await counts()).toEqual(before);
      expect(await usedBy(code)).toBeNull();
    }
  });

  it("P6.2.9: гість 333 з until_ms < now (відкликаний), /start <новий валідний код> → INVITE_INVALID, код невикористаний", async () => {
    await addGuest(G1, NOW - 1);
    const code = await newCode();
    await say(G1, `/start ${code}`);
    expect(textsTo(G1)).toEqual([INVITE_INVALID]);
    expect(await usedBy(code)).toBeNull();
  });

  it("P6.2.10: успішний і невдалий вхід → у логах немає коду й тексту апдейту; лише { invite }", async () => {
    const code = await newCode();
    const all = () => logSpies.flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c)));
    const from = all().length;
    await say(G1, `/start ${code}`);
    const bad = generateInviteCode();
    await say(G2, `/start ${bad}`);
    const logs = all().slice(from);
    for (const line of logs) {
      expect(line).not.toContain(code);
      expect(line).not.toContain(bad);
      expect(line).not.toContain("/start");
    }
    expect(logs).toContain(JSON.stringify([{ invite: "ok" }]));
    expect(logs).toContain(JSON.stringify([{ invite: "invalid" }]));
  });

  it("P6.2.11: запрошення учасника 222, потім 222 прибрано з секрету → вхід до expires_at успішний (Г8)", async () => {
    await repo.upsertUser(MEMBER2, "Інший", 0);
    const code = await newCode(NOW, MEMBER2);
    await say(G2, `/start ${code}`, { t: NOW + H, env: { ...env, ALLOWED_TELEGRAM_IDS: String(MEMBER) } });
    expect(textsTo(G2)[0]).toBe(GUEST_WELCOME(DATE));
    expect(await usedBy(code)).toBe(G2);
  });

  it("P6.2.12: now = межа − 1 → вхід успішний; now = межа → INVITE_INVALID", async () => {
    const c1 = await newCode(U - H);
    const c2 = await newCode(U - H);
    await say(G1, `/start ${c1}`, { t: U - 1 });
    expect(textsTo(G1)[0]).toBe(GUEST_WELCOME(DATE));
    expect(await guestRows()).toMatchObject([{ user_id: G1, granted_at: U - 1, until_ms: U }]);
    await say(G2, `/start ${c2}`, { t: U });
    expect(textsTo(G2)).toEqual([INVITE_INVALID]);
    expect(await usedBy(c2)).toBeNull();
  });

  it("P6.2.13: запрошення з expires_at = межа + доба (константу скоротили), now = межа → INVITE_INVALID, guest_access 0", async () => {
    const code = generateInviteCode();
    await insertInvite(code, U - DAY, U + DAY);
    await say(G2, `/start ${code}`, { t: U });
    expect(textsTo(G2)).toEqual([INVITE_INVALID]);
    expect(await usedBy(code)).toBeNull();
    expect(await count("guest_access")).toBe(0);
  });

  it("P6.2.14: 444 колись увійшов, рядок guest_access видалено (invites лишився) → новий код не гаситься, INVITE_INVALID", async () => {
    await addGuest(G2);
    await env.DB.prepare("DELETE FROM guest_access").run();
    const code = await newCode();
    await say(G2, `/start ${code}`);
    expect(textsTo(G2)).toEqual([INVITE_INVALID]);
    expect(await usedBy(code)).toBeNull();
    expect(await count("guest_access")).toBe(0);
  });

  it("4.6: виняток redeemInvite → лог { invite: 'error' }, без відповіді, код не витрачено", async () => {
    const code = await newCode();
    const failing = new Proxy(env.DB, {
      get(t, prop) {
        if (prop === "batch") return () => Promise.reject(new Error("D1_ERROR: test"));
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    tg.calls.length = 0;
    const res = await say(G2, `/start ${code}`, { env: { ...env, DB: failing } });
    expect(res.status).toBe(200);
    expect(tg.calls).toHaveLength(0);
    expect(await usedBy(code)).toBeNull();
    expect(logSpies[2]!.mock.calls).toContainEqual([{ invite: "error" }]);
  });

  it("4.7: виняток getGuestUntil (D1 недоступна) → летить із handleRequest (Worker 500, Telegram повторить)", async () => {
    const failing = new Proxy(env.DB, {
      get(t, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            if (q.includes("FROM guest_access WHERE user_id")) throw new Error("D1_ERROR: test");
            return t.prepare(q);
          };
        }
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    await expect(say(G2, "привіт", { env: { ...env, DB: failing } })).rejects.toThrow("D1_ERROR");
    await expect(say(MEMBER, "/start", { env: { ...env, DB: failing } })).resolves.toHaveProperty("status", 200); // учасник — без запиту
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("P6.3 одна функція доступу й межа дати", () => {
  const members = new Set(["111"]);
  it.each([
    ["учасник, now = 0", MEMBER, members, null, 0, true],
    ["учасник, now = межа + рік", MEMBER, members, null, U + 365 * DAY, true],
    ["members порожній, guestUntil у майбутньому", G1, new Set<string>(), U, NOW, false],
    ["members порожній, сам «учасник»", MEMBER, new Set<string>(), null, NOW, false],
    ["гість до межі: now = U − 1", G1, members, U, U - 1, true],
    ["гість на межі: now = U", G1, members, U, U, false],
    ["guestUntil = U + доба, now = U (константа сильніша)", G1, members, U + DAY, U, false],
    ["guestUntil = U + доба, now = U − 1", G1, members, U + DAY, U - 1, true],
    ["guestUntil = T, now = T", G1, members, NOW, NOW, false],
    ["guestUntil = T, now = T − 1", G1, members, NOW, NOW - 1, true],
    ["guestUntil = null", G1, members, null, NOW, false],
  ])("P6.3.1: canAccess — %s", (_n, id, m, until, now, want) => {
    expect(canAccess(id, m, until, now)).toBe(want);
  });

  it("P6.3.2: межа − 1 у Києві — 2027-01-31 23:59:59.999; межа — 2027-02-01 00:00; дата в текстах — з константи", () => {
    expect(U).toBe(1_801_432_800_000);
    expect(localDate(U - 1, "Europe/Kyiv")).toBe("2027-01-31");
    expect(localParts(U - 1, "Europe/Kyiv").minutes).toBe(23 * 60 + 59);
    expect(localDate(U, "Europe/Kyiv")).toBe("2027-02-01");
    expect(localParts(U, "Europe/Kyiv").minutes).toBe(0);
    expect(guestLastDay()).toBe("31.01.2027");
  });

  it("P6.3.3: гість після межі — текст, кнопка, фото, /trening → 200, 0 викликів Telegram і Anthropic, 0 нових рядків, рядка дедупу немає", async () => {
    await addGuest(G1);
    const e = { ...env, ANTHROPIC_API_KEY: KEY };
    // Позитивний контроль: за мить до межі гість отримує відповідь.
    await say(G1, "привіт", { t: U - 1, env: e });
    expect(tg.calls.length).toBeGreaterThan(0);
    tg.calls.length = 0;
    ai.calls = 0;
    const before = await counts();
    for (const t of [U, U + DAY]) {
      expect((await say(G1, "привіт", { t, env: e })).status).toBe(200);
      expect((await send(cb(G1, "o:x"), { t, env: e })).status).toBe(200);
      expect((await send(photo(G1), { t, env: e })).status).toBe(200);
      expect((await say(G1, "/trening", { t, env: e })).status).toBe(200);
    }
    expect(tg.calls).toHaveLength(0);
    expect(ai.calls).toBe(0);
    expect(await counts()).toEqual(before);
  });

  describe("крон", () => {
    // Пн 2026-12-28 08:00 Київ (UTC+2) — до межі; Пн 2027-01-04 08:00 — після.
    const MON_BEFORE = nearLimit(1, -1, 8);
    const MON_AFTER = nearLimit(1, 1, 8);
    let ctg = fakeTelegram();
    beforeEach(async () => {
      ctg = fakeTelegram();
      await repo.upsertUser(G1, "Гість", 0);
      await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
      await env.DB.prepare("UPDATE users SET weigh_time = NULL").run(); // лише нагадування про тренування
    });
    const tick = (now: number) => runCron(env, now, { fetch: ctg.fetch, timeoutMs: 50 });
    const chats = () => ctg.calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.chat_id);

    it("P6.3.4: активний гість у належний момент → нагадування надіслано (і учаснику)", async () => {
      await addGuest(G1);
      await tick(MON_BEFORE);
      expect(chats().sort()).toEqual([MEMBER, G1]);
    });

    it("P6.3.4: той самий гість після межі (until_ms < now) → 0 sendMessage йому, учаснику в тому ж тіку — надіслано", async () => {
      await addGuest(G1, MON_BEFORE - 1, MON_BEFORE - DAY);
      await tick(MON_BEFORE);
      expect(chats()).toEqual([MEMBER]);
    });

    it("P6.3.4: гість після межі GUEST_ACCESS_UNTIL_MS (until_ms = межа) → 0 sendMessage йому", async () => {
      await addGuest(G1);
      await tick(MON_AFTER);
      expect(chats()).toEqual([MEMBER]);
    });

    it("рев'ю 6.1, Д4: збій читання guest_access → учаснику нагадування йде, гостю — ні; тік з помилкою", async () => {
      await addGuest(G1);
      const failing = new Proxy(env.DB, {
        get(t, prop) {
          if (prop === "prepare") {
            return (q: string) => {
              if (q.includes("FROM guest_access")) throw new Error("D1_ERROR: test");
              return t.prepare(q);
            };
          }
          const v = Reflect.get(t, prop) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const c = await runCron({ ...env, DB: failing }, MON_BEFORE, { fetch: ctg.fetch, timeoutMs: 50 });
      expect(chats()).toEqual([MEMBER]);
      expect(c.errors).toBeGreaterThanOrEqual(1);
      expect((await repo.getCronTick())?.okAt ?? null).toBeNull();
    });

    async function addHistory(userId: number, startedAt: number): Promise<void> {
      const d = (await repo.getProgramDay(userId, "A"))!;
      const w = await env.DB.prepare("INSERT INTO workouts (user_id, program_day_id, status, started_at, finished_at, effort) VALUES (?, ?, 'done', ?, ?, 3)").bind(userId, d.id, startedAt, startedAt + H).run();
      const slot = d.slots[0]!;
      await env.DB.prepare("INSERT INTO workout_sets (workout_id, program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped) VALUES (?, ?, ?, 1, 40, 8, 40, 8, 0)")
        .bind(w.meta.last_row_id, slot.id, slot.exercise.id)
        .run();
    }
    const SUN_BEFORE = nearLimit(0, -1, 19);
    const SUN_AFTER = nearLimit(0, 1, 19);

    it.each([
      ["до межі: звіт і виклик Anthropic є (позитивний контроль)", SUN_BEFORE, U, true],
      ["після межі GUEST_ACCESS_UNTIL_MS", SUN_AFTER, U, false],
      ["відкликаний (until_ms < now)", SUN_BEFORE, SUN_BEFORE - 1, false],
    ])("P6.3.5: недільний звіт гостя з історією — %s", async (_n, now, until, want) => {
      await env.DB.prepare("UPDATE users SET remind_time = NULL").run(); // лише звіт
      await addGuest(G1, until, NOW - 20 * DAY);
      await addHistory(G1, now - 2 * DAY);
      await runCron({ ...env, ANTHROPIC_API_KEY: KEY }, now, { fetch: ctg.fetch, timeoutMs: 50, anthropicFetch: ai.fetch, commentTimeoutMs: 200 });
      // Учасник 111 без історії — звіту не отримує: усі звіти й виклики ШІ — гостя.
      expect(chats()).toEqual(want ? [G1] : []);
      expect(ai.calls > 0).toBe(want);
    });
  });

  describe("alarm таймера (DO)", () => {
    const ns = env.REST_TIMER!;
    const realPort = restTimerPort(ns);
    const stub = (userId: number) => ns.get(ns.idFromName(String(userId)));
    let sent: { chat_id: number }[] = [];
    let fetchSpy: MockInstance<typeof fetch>;
    beforeEach(async () => {
      sent = [];
      for (const id of [G1, G2]) {
        await runInDurableObject(stub(id), async (_i, state) => {
          await state.storage.deleteAlarm();
          await state.storage.deleteAll();
        });
      }
      fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith("https://api.telegram.org/")) throw new Error("неочікуваний fetch: " + url);
        sent.push(JSON.parse(String(init?.body)) as { chat_id: number });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 50 } }), { status: 200 });
      });
    });
    afterEach(() => fetchSpy.mockRestore());

    /** Тренування гостя, почате за 30 хв до `T`, один підхід, таймер: arm на справжнє майбутнє, далі t.dueAt → T − 1 хв. */
    async function armGuest(userId: number, T: number): Promise<void> {
      await repo.upsertUser(userId, "Гість", 0);
      await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
      const day = (await repo.getProgramDay(userId, "A"))!;
      const w = (await repo.startWorkout(userId, day.id, T - 30 * MIN))!.workout;
      const slot = day.slots[0]!;
      await repo.upsertSet(userId, { workoutId: w.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: 1, weightKg: 20, reps: 8, prescribedWeightKg: 20, prescribedReps: 8, skipped: false });
      await realPort.arm(userId, { workoutId: w.id, rows: 1, dueAt: Date.now() + H });
      await runInDurableObject(stub(userId), async (_i, state) => {
        const t = (await state.storage.get<RestState>("t"))!;
        await state.storage.put("t", { ...t, dueAt: T - MIN });
      });
    }
    const alarmAt = (userId: number, T: number) =>
      runInDurableObject(stub(userId), (i: RestTimer) => {
        i.clock = () => T;
        return i.alarm();
      });
    const stateT = (userId: number) => runInDurableObject(stub(userId), async (_i, state) => (await state.storage.get<RestState>("t")) ?? null);

    it("P6.3.6: активний гість, T = межа − 1 год → нагадування надіслано (hasAccess у DO пропускає гостя)", async () => {
      const T = U - H;
      await addGuest(G1);
      await armGuest(G1, T);
      await alarmAt(G1, T);
      expect(sent.map((s) => s.chat_id)).toEqual([G1]);
      expect(await stateT(G1)).toMatchObject({ stage: 2 });
    });

    it("P6.3.7: таймер гостя, clock = межа (until_ms = межа) → 0 fetch до Telegram, t видалено (Г3)", async () => {
      await addGuest(G1);
      await armGuest(G1, U);
      await alarmAt(G1, U);
      expect(sent).toEqual([]);
      expect(await stateT(G1)).toBeNull();
    });

    it("P6.3.7: відкликаний (until_ms = T − 1), clock = T з P6.3.6 → 0 fetch, t видалено", async () => {
      const T = U - H;
      await addGuest(G1, T - 1, T - DAY);
      await armGuest(G1, T);
      await alarmAt(G1, T);
      expect(sent).toEqual([]);
      expect(await stateT(G1)).toBeNull();
    });
  });

  it("P6.3.8: ALLOWED_TELEGRAM_IDS у src/** — лише access.ts і env.ts; parseAllowedIds/isAllowed/allowedIds поза access.ts — 0", () => {
    const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(20);
    const holders = (re: RegExp) => Object.entries(files).filter(([, src]) => re.test(src)).map(([p]) => p).sort();
    expect(holders(/ALLOWED_TELEGRAM_IDS/)).toEqual(["../src/access.ts", "../src/env.ts"]);
    expect(holders(/\bparseAllowedIds\b|\bisAllowed\b|\ballowedIds\b/)).toEqual(["../src/access.ts"]);
    // Читачі доступу R1–R4 ідуть через функції access.ts.
    expect(files["../src/app.ts"]).toContain("hasAccess(env, repo, sender, nowMs)");
    expect(files["../src/cron.ts"]).toContain("accessFilter(env, repo, now)");
    expect(files["../src/rest/timer-do.ts"]).toContain("hasAccess(this.env, repo, s0.userId, now)");
    expect(files["../src/reminders.ts"]).toContain("opts.access(user.id)");
  });

  describe("P6.3.9: фото їжі гостя — той самий шлях і той самий ліміт, що в учасника (рев'ю 6.1, В1)", () => {
    const TODAY = localDate(NOW, "Europe/Kyiv");
    /** Витрачено сьогодні (за Києвом) `micro` одним розрахованим рядком ai_usage. */
    async function spent(userId: number, micro: number): Promise<void> {
      await repo.upsertUser(userId, `Ім${userId}`, 0);
      await env.DB.prepare("INSERT INTO ai_usage (user_id, model, input_tokens, output_tokens, cost_micro, purpose, local_date, created_at) VALUES (?, ?, 10, 10, ?, 'food_photo', ?, ?)")
        .bind(userId, FOOD_MODEL, micro, TODAY, NOW - H)
        .run();
    }
    const usageOf = (userId: number) =>
      env.DB.prepare("SELECT cost_micro, purpose, local_date, input_tokens FROM ai_usage WHERE user_id = ? ORDER BY id").bind(userId).all<{ cost_micro: number; purpose: string; local_date: string; input_tokens: number }>().then((r) => r.results);

    it.each([
      ["учасник", MEMBER],
      ["активний гість", G1],
    ])("P6.3.9: %s, витрачено AI_DAILY_LIMIT_MICRO − оцінка → резервування проходить рівно на межі; рядок ai_usage з його user_id", async (_n, who) => {
      if (who === G1) await addGuest(G1);
      await spent(who, AI_DAILY_LIMIT_MICRO - FOOD_CALL_EST_MICRO);
      const ptg = photoTg();
      const a = foodAi();
      await sendPhoto(who, ptg, a);
      expect(a.calls).toBe(1);
      const rows = await usageOf(who);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ purpose: "food_photo", local_date: TODAY, cost_micro: FOOD_CALL_EST_MICRO, input_tokens: 2500 });
      expect(ptg.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === who && String(c.payload.text).includes("рис варений"))).toBe(true);
    });

    it.each([
      ["учасник", MEMBER],
      ["активний гість", G1],
    ])("P6.3.9: %s, ліміт вичерпано (на 1 мкUSD більше) → MEAL_LIMIT, 0 викликів Anthropic, нового рядка ai_usage немає", async (_n, who) => {
      if (who === G1) await addGuest(G1);
      await spent(who, AI_DAILY_LIMIT_MICRO - FOOD_CALL_EST_MICRO + 1);
      const ptg = photoTg();
      const a = foodAi();
      await sendPhoto(who, ptg, a);
      expect(a.calls).toBe(0);
      expect(await usageOf(who)).toHaveLength(1);
      expect(ptg.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === who).map((c) => c.payload.text)).toEqual([MEAL_LIMIT]);
    });
  });

  it("P6.3.9 (додатково): у коді ШІ й потоках фото/чату немає гілок «гість»", () => {
    const files = import.meta.glob(["../src/ai/**/*.ts", "../src/bot/meal-flow.ts", "../src/bot/chat-flow.ts", "../src/bot/food-flow.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(5);
    const offenders = Object.entries(files).filter(([, src]) => /guest|isMember|гост|GUEST/i.test(src)).map(([p]) => p);
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("P6.4 атомарність і гонки", () => {
  it("P6.4.1: один код, 333 і 444 паралельно → один GUEST_WELCOME, другий INVITE_INVALID; guest_access 1, used_by = переможець (Г1)", async () => {
    const code = await newCode();
    tg.calls.length = 0;
    await Promise.all([say(G1, `/start ${code}`), say(G2, `/start ${code}`)]);
    const g = await guestRows();
    expect(g).toHaveLength(1);
    const winner = g[0]!.user_id;
    const loser = winner === G1 ? G2 : G1;
    expect(await usedBy(code)).toBe(winner);
    expect(textsTo(winner)[0]).toBe(GUEST_WELCOME(DATE));
    expect(textsTo(loser)).toEqual([INVITE_INVALID]);
  });

  it("P6.4.2: два коди, 333 гасить обидва паралельно → 1 рядок guest_access, рівно один код використано (Г4)", async () => {
    const c1 = await newCode();
    const c2 = await newCode();
    await Promise.all([say(G1, `/start ${c1}`), say(G1, `/start ${c2}`)]);
    expect(await count("guest_access")).toBe(1);
    expect([await usedBy(c1), await usedBy(c2)].filter((x) => x === G1)).toHaveLength(1);
    expect([await usedBy(c1), await usedBy(c2)].filter((x) => x === null)).toHaveLength(1);
  });

  it("P6.4.3: GUESTS_MAX − 1 гостей і два коди, 333 і 444 паралельно → рядків guest_access рівно GUESTS_MAX (Г7)", async () => {
    const c1 = await newCode();
    const c2 = await newCode();
    for (let i = 0; i < GUESTS_MAX - 1; i++) await addGuest(10_000 + i);
    await Promise.all([say(G1, `/start ${c1}`), say(G2, `/start ${c2}`)]);
    expect(await count("guest_access")).toBe(GUESTS_MAX);
  });

  it("P6.4.4: redeemInvite, де оператор 2 падає (CHECK until_ms > granted_at) → invites.used_by лишається NULL (відкат batch)", async () => {
    const code = await newCode();
    await expect(repo.redeemInvite(G1, await inviteHash(code), NOW, NOW, GUESTS_MAX)).rejects.toThrow();
    expect(await usedBy(code)).toBeNull();
    expect(await count("guest_access")).toBe(0);
    // Той самий код після відкату гаситься нормально.
    expect(await repo.redeemInvite(G1, await inviteHash(code), NOW, U, GUESTS_MAX)).toBe(true);
  });

  it("P6.4.5: гість використав код, учасник одразу створює новий → рядки незалежні, ліміт рахує обидва (Г2)", async () => {
    const c1 = await newCode();
    await say(G1, `/start ${c1}`);
    const c2 = await newCode();
    expect(await usedBy(c1)).toBe(G1);
    expect(await usedBy(c2)).toBeNull();
    expect(await count("guest_access")).toBe(1);
    for (let i = 2; i < INVITES_PER_DAY; i++) await newCode();
    await say(MEMBER, "/zaproshennia");
    expect(textsTo(MEMBER).at(-1)).toBe(INVITE_LIMIT);
    expect(await count("invites")).toBe(INVITES_PER_DAY);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("P6.5 каталог їжі гостя: оцінки гостя бачить лише він (рішення людини на В2 рев'ю 6.1)", () => {
  const GUEST_DISH: FoodItem = { name_uk: "Пиріг гостя", grams: 100, kcal_100: 900, protein_100: 1, fat_100: 99, carbs_100: 0, confidence: "high" };
  const MEMBER_DISH: FoodItem = { ...GUEST_DISH, kcal_100: 250, protein_100: 6, fat_100: 12, carbs_100: 30 };
  const foodRows = () =>
    env.DB.prepare("SELECT id, name_uk, kcal_100, source, created_by FROM foods ORDER BY id").all<{ id: number; name_uk: string; kcal_100: number; source: string; created_by: number | null }>().then((r) => r.results);
  const itemsOf = (userId: number) =>
    env.DB.prepare("SELECT mi.food_id AS food_id, mi.kcal AS kcal, m.status AS status, m.id AS meal_id FROM meal_items mi JOIN meals m ON m.id = mi.meal_id WHERE m.user_id = ? ORDER BY m.id, mi.position")
      .bind(userId)
      .all<{ food_id: number; kcal: number | null; status: string; meal_id: number }>()
      .then((r) => r.results);
  const knownFoods = (body: string) => /<known_foods>([\s\S]*?)<\/known_foods>/.exec(JSON.parse(body).messages[0].content.find((c: { type: string }) => c.type === "text").text)?.[1] ?? "";
  async function seedFood(name: string, kcal: number): Promise<number> {
    const r = await env.DB.prepare("INSERT INTO foods (name_uk, kcal_100, protein_100_dg, fat_100_dg, carbs_100_dg, source, fdc_ref, created_at) VALUES (?, ?, 30, 10, 280, 'seed', NULL, 0)").bind(name, kcal).run();
    await env.DB.prepare("INSERT INTO food_aliases (alias, food_id) VALUES (?, ?)").bind(normalizeAlias(name), r.meta.last_row_id).run();
    return r.meta.last_row_id;
  }
  beforeEach(async () => {
    await addGuest(G1);
    await addGuest(G2);
  });

  it("P6.5.1: оцінка гостя → рядок foods з created_by = гість, без спільного аліасу; учасник того ж продукту отримує свою спільну оцінку, не КБЖУ гостя", async () => {
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH));
    const [g] = await foodRows();
    expect(g).toMatchObject({ name_uk: "Пиріг гостя", kcal_100: 900, source: "ai_estimate", created_by: G1 });
    expect(await count("food_aliases")).toBe(0);
    expect(await count("private_food_aliases")).toBe(1);
    expect((await itemsOf(G1)).map((i) => i.food_id)).toEqual([g!.id]);
    // Учасник: той самий аліас не знайдено → нова оцінка в спільний каталог.
    await sendPhoto(MEMBER, photoTg(), foodAi(MEMBER_DISH));
    const rows = await foodRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ kcal_100: 250, created_by: null });
    expect((await itemsOf(MEMBER)).map((i) => i.food_id)).toEqual([rows[1]!.id]);
    expect(await repo.findFoodByAlias("пиріг гостя", MEMBER)).toMatchObject({ id: rows[1]!.id, kcal100: 250 });
  });

  it("P6.5.2: учасник не бачить оцінки гостя ні в пошуку, ні в <known_foods>", async () => {
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH));
    expect(await repo.findFoodByAlias("Пиріг гостя", MEMBER)).toBeNull();
    expect(await repo.knownFoodNames(100, MEMBER)).not.toContain("Пиріг гостя");
    const a = foodAi();
    await sendPhoto(MEMBER, photoTg(), a);
    expect(a.bodies).toHaveLength(1);
    expect(knownFoods(a.bodies[0]!)).not.toContain("Пиріг гостя");
  });

  it("P6.5.3: гість не бачить оцінки іншого гостя: та сама назва в 444 — власна нова оцінка; <known_foods> 444 без назви 333", async () => {
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH));
    const a = foodAi(MEMBER_DISH); // та сама назва, інші КБЖУ (250 ккал)
    await sendPhoto(G2, photoTg(), a);
    expect(knownFoods(a.bodies[0]!)).not.toContain("Пиріг гостя");
    const rows = await foodRows();
    expect(rows.map((r) => [r.created_by, r.kcal_100])).toEqual([[G1, 900], [G2, 250]]);
    expect((await itemsOf(G2)).map((i) => i.food_id)).toEqual([rows[1]!.id]);
    expect(await repo.findFoodByAlias("пиріг гостя", G2)).toMatchObject({ id: rows[1]!.id });
    expect(await repo.findFoodByAlias("пиріг гостя", G1)).toMatchObject({ id: rows[0]!.id });
  });

  it("P6.5.4: гість бачить seed, оцінки учасників і свої: збіг аліасу — той самий рядок, нових foods немає; усі назви в <known_foods>", async () => {
    const seed = await seedFood("рис варений", 130);
    await sendPhoto(MEMBER, photoTg(), foodAi(MEMBER_DISH)); // спільна оцінка учасника «Пиріг гостя»
    const shared = (await foodRows()).find((r) => r.source === "ai_estimate")!;
    await sendPhoto(G1, photoTg(), foodAi({ ...GUEST_DISH, name_uk: "Вареники гостя" })); // власна оцінка гостя
    const own = (await foodRows()).find((r) => r.created_by === G1)!;
    const before = await count("foods");
    const a = foodAi();
    await sendPhoto(G1, photoTg(), a); // рис → seed
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH)); // «Пиріг гостя» → спільна оцінка учасника
    await sendPhoto(G1, photoTg(), foodAi({ ...MEMBER_DISH, name_uk: "Вареники гостя" })); // своя — та сама, КБЖУ з рядка, не з відповіді
    expect(await count("foods")).toBe(before);
    expect((await itemsOf(G1)).map((i) => i.food_id)).toEqual([own.id, seed, shared.id, own.id]);
    const known = knownFoods(a.bodies[0]!);
    for (const n of ["рис варений", "Пиріг гостя", "Вареники гостя"]) expect(known).toContain(n);
  });

  it("P6.5.5: власна оцінка гостя — той самий шлях: підтвердження знімає КБЖУ з неї; скасування прибирає її разом з аліасом", async () => {
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH));
    const [m1] = await itemsOf(G1);
    await sendVia(cb(G1, `m:y:${m1!.meal_id}`), photoTg(), foodAi());
    expect((await itemsOf(G1))[0]).toMatchObject({ status: "confirmed", kcal: 900 });
    // Друге фото з новою назвою → скасування: осиротіла оцінка гостя й її аліас зникають.
    await sendPhoto(G1, photoTg(), foodAi({ ...GUEST_DISH, name_uk: "Тимчасова страва" }));
    const m2 = (await itemsOf(G1)).at(-1)!;
    await sendVia(cb(G1, `m:x:${m2.meal_id}`), photoTg(), foodAi());
    expect((await foodRows()).map((r) => r.name_uk)).toEqual(["Пиріг гостя"]);
    expect(await count("private_food_aliases")).toBe(1);
  });

  it("P6.5.6: CHECK — created_by лише в ai_estimate; repo без viewerId бачить лише спільний каталог", async () => {
    await expect(env.DB.prepare("INSERT INTO foods (name_uk, kcal_100, protein_100_dg, fat_100_dg, carbs_100_dg, source, fdc_ref, created_at, created_by) VALUES ('x', 1, 1, 1, 1, 'seed', NULL, 0, ?)").bind(G1).run()).rejects.toThrow();
    await sendPhoto(G1, photoTg(), foodAi(GUEST_DISH));
    expect(await repo.findFoodByAlias("пиріг гостя")).toBeNull();
    expect(await repo.knownFoodNames(100)).toEqual([]);
  });
});
