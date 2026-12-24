// Завдання 5.1 і 5.2: таймер відпочинку — DO, alarm, нагадування 1 і 2, вимикач (docs/spec/phase-5.md, P5.1, P5.2).
// Alarm у тестах спрацьовує сам, щойно настав його час (перевірено живцем, хоч спека припускала інше), а `alarm()` бере
// `Date.now()`. Тому потік ставить таймер на майбутнє (`nowMs` ≈ справжній час), а перед `runDurableObjectAlarm` тест
// «перемотує» `t.dueAt` на минуле (`expire`) — сам alarm лишається запланованим на майбутнє й не спрацює раніше.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, resetRestUnboundWarning, telegramHandler } from "../src/app";
import { RATING_TEXT, WEIGHT_STALE } from "../src/bot/texts";
import { STALE_AFTER_MS } from "../src/config";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import type { RestState, RestTimerPort } from "../src/domain/rest";
import { restTimerPort } from "../src/rest/port";
import { OWNER, botInfo, env, fakeTelegram, outgoingProblems, resetDb, textUpdate, webhookRequest } from "./helpers";

const repo = createRepo(createDb(env.DB));
const ns = env.REST_TIMER!;
const realPort = restTimerPort(ns);
const OTHER = 222;
const OUTSIDER = 333; // не в ALLOWED_TELEGRAM_IDS ("111, 222")
const TOKEN = "123:test-token";

let nowMs = Date.now();
let noveltyEnabled: boolean | undefined;
let tg = fakeTelegram();
let updateId = 1;
/** Порт, яким користується бот: шпигун поверх справжнього DO (лічильник і порядок викликів). */
let port: RestTimerPort;
let portCalls: string[] = [];
/** Виклики `port.screen` окремо: вони не ставлять і не знімають таймер. */
let screenCalls: { messageId: number; view: unknown }[] = [];
/** Без шпигуна — порт із binding env (перевірка проводки telegramHandler → REST_TIMER). */
let useDefaultPort = false;

const stub = (userId: number) => ns.get(ns.idFromName(String(userId)));

async function doState(userId: number): Promise<{ t: RestState | null; g: number | null; alarm: number | null }> {
  return runInDurableObject(stub(userId), async (_i, state) => ({
    t: (await state.storage.get<RestState>("t")) ?? null,
    g: (await state.storage.get<number>("g")) ?? null,
    alarm: await state.storage.getAlarm(),
  }));
}

/** «Перемотати час»: етап уже настав (`dueAt` — `ago` мс тому); запланований alarm не чіпаємо. Повертає новий `dueAt`. */
async function expire(userId: number, ago = 1): Promise<number | null> {
  return runInDurableObject(stub(userId), async (_i, state) => {
    const t = await state.storage.get<RestState>("t");
    if (!t) return null;
    const dueAt = Date.now() - ago;
    await state.storage.put("t", { ...t, dueAt });
    return dueAt;
  });
}

// --- Мок Telegram для DO (глобальний fetch, той самий ізолят) ---
interface Sent {
  chat_id: number;
  text: string;
  parse_mode?: string;
  reply_markup?: unknown;
}
let sent: Sent[] = [];
/** Усі запити DO до Telegram по порядку. */
let doCalls: { method: string; body: Record<string, unknown> }[] = [];
/** id, який отримає наступне повідомлення DO. */
let nextMessageId = 50;
let deleteStatus: number | "timeout" = 200;
let tgStatus: number | "timeout" = 200;
let onSend: (() => Promise<void>) | null = null;
/** Дія людини, поки deleteMessage DO ще не відповів (вікно put → delete). */
let onDelete: (() => Promise<void>) | null = null;
let fetchSpy: MockInstance<typeof fetch>;
let warnSpy: MockInstance<typeof console.warn>;

// --- Бот ---
async function send(update: Update): Promise<void> {
  const handler = telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => nowMs, restTimer: useDefaultPort ? undefined : port, noveltyEnabled });
  await handleRequest(webhookRequest(update), env, handler);
}
const say = (text: string, from = OWNER) => send(textUpdate(updateId++, from, text));

function cbUpdate(data: string, from = OWNER, messageId = 7): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: "cb" + updateId,
      from: { id: from, is_bot: false, first_name: "Денис" },
      chat_instance: "ci",
      data,
      message: { message_id: messageId, date: 0, chat: { id: from, type: "private", first_name: "Денис" }, text: "екран" },
    },
  } as Update;
}
const tap = (data: string, from = OWNER, messageId = 7) => send(cbUpdate(data, from, messageId));

interface Button {
  text: string;
  callback_data: string;
}
function view(chatId = OWNER): { text: string; buttons: Button[] } {
  const call = [...tg.calls]
    .reverse()
    .find((c) => (c.method === "sendMessage" || c.method === "editMessageText") && (c.payload.chat_id === undefined || c.payload.chat_id === chatId))!;
  const markup = call.payload.reply_markup as { inline_keyboard: Button[][] } | undefined;
  return { text: String(call.payload.text), buttons: (markup?.inline_keyboard ?? []).flat() };
}
const button = (prefix: string, chatId = OWNER): Button => {
  const b = view(chatId).buttons.find((x) => x.text.startsWith(prefix));
  if (!b) throw new Error(`немає кнопки «${prefix}»:\n${view(chatId).text}`);
  return b;
};
const press = (prefix: string, from = OWNER) => tap(button(prefix, from).callback_data, from);
const answers = () => tg.calls.filter((c) => c.method === "answerCallbackQuery");
const lastLine = (s: string) => s.split("\n").at(-1);

const setCount = async (userId = OWNER) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM workout_sets s JOIN workouts w ON w.id = s.workout_id WHERE w.user_id = ?").bind(userId).first<{ n: number }>())!.n;
const activeWorkout = (userId = OWNER) => env.DB.prepare("SELECT id, status, started_at FROM workouts WHERE user_id = ? ORDER BY id DESC").bind(userId).first<{ id: number; status: string; started_at: number }>();

/** /trening і розминка [⏭ Пропустити] → екран першої вправи. */
async function trening(from = OWNER): Promise<void> {
  await say("/trening", from);
  const skip = view(from).buttons.find((b) => (b.callback_data ?? "").startsWith("u:") && b.text.includes("Пропустити"));
  if (skip) await tap(skip.callback_data, from);
}

/** Повідомлення-нагадування від DO (sendMessage на api.telegram.org). */
const reminders = () => sent;
/** Перший рядок кожного нагадування — «⏰ …». */
const lines = () => sent.map((m) => m.text.split("\n")[0]);
const methods = () => doCalls.map((c) => c.method);
const deletedIds = () => doCalls.filter((c) => c.method === "deleteMessage").map((c) => c.body.message_id);
/** Повідомлення, у яких DO прибрав кнопки. */
const strippedIds = () => doCalls.filter((c) => c.method === "editMessageReplyMarkup").map((c) => c.body.message_id);

beforeEach(async () => {
  await resetDb();
  tg = fakeTelegram();
  nowMs = Date.now();
  updateId = 1;
  useDefaultPort = false;
  noveltyEnabled = undefined;
  portCalls = [];
  screenCalls = [];
  port = {
    arm: async (userId, a) => {
      portCalls.push(`arm:${userId}`);
      await realPort.arm(userId, a);
    },
    cancel: async (userId) => {
      portCalls.push(`cancel:${userId}`);
      await realPort.cancel(userId);
    },
    screen: async (userId, a) => {
      screenCalls.push({ messageId: a.messageId, view: a.view });
      await realPort.screen(userId, a);
    },
  };
  for (const id of [OWNER, OTHER, OUTSIDER]) {
    await runInDurableObject(stub(id), async (_i, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
  sent = [];
  doCalls = [];
  nextMessageId = 50;
  deleteStatus = 200;
  tgStatus = 200;
  onSend = null;
  onDelete = null;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.telegram.org/")) throw new Error("неочікуваний fetch: " + url);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    doCalls.push({ method, body });
    if (method !== "sendMessage") {
      if (method === "deleteMessage" && onDelete) await onDelete();
      if (deleteStatus === "timeout") throw new DOMException("The operation was aborted", "AbortError");
      return new Response(JSON.stringify({ ok: deleteStatus === 200, result: true }), { status: deleteStatus });
    }
    sent.push(body as unknown as Sent);
    if (onSend) await onSend();
    if (tgStatus === "timeout") throw new DOMException("The operation was aborted", "AbortError");
    const ok = tgStatus === 200;
    return new Response(JSON.stringify(ok ? { ok: true, result: { message_id: nextMessageId++ } } : { ok: false, error_code: tgStatus }), { status: tgStatus });
  });
  warnSpy = vi.spyOn(console, "warn");
  await repo.upsertUser(OWNER, "Денис", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
});

afterEach(() => {
  fetchSpy.mockRestore();
  warnSpy.mockRestore();
  expect(outgoingProblems(tg.calls)).toEqual([]);
  expect(outgoingProblems(sent.map((payload) => ({ method: "sendMessage", payload: { ...payload } })))).toEqual([]);
});

const kindOf = async (slug: string) => (await env.DB.prepare("SELECT kind FROM exercises WHERE slug = ?").bind(slug).first<{ kind: string | null }>())!.kind;

describe("P5.1 ✅ ставить таймер", () => {
  it("P5.1.1: ✅ підходу 2/3 жиму лежачи (compound) о 10:40:10 Київ → rows, dueAt = now + 120 000, підказка «⏱ Відпочинок до 10:42» (порт — з binding env)", async () => {
    expect(await kindOf("barbell-bench-press")).toBe("compound");
    useDefaultPort = true;
    // Дата в майбутньому: alarm, що вже настав, у тестах спрацював би сам. Січень — Київ UTC+2.
    nowMs = Date.UTC(2030, 0, 15, 8, 30, 0); // 10:30 Київ
    await trening();
    for (let i = 0; i < 4; i++) await press("✅"); // присідання 3/3 і жим 1/3
    expect(view().text).toContain("Жим лежачи");
    expect(view().text).toContain("Підхід 2/3");
    nowMs = Date.UTC(2030, 0, 15, 8, 40, 10); // 10:40:10 Київ
    await press("✅");
    expect(await setCount()).toBe(5);
    const s = await doState(OWNER);
    expect(s.t).toMatchObject({ v: 1, userId: OWNER, workoutId: (await activeWorkout())!.id, rows: 5, stage: 1, dueAt: nowMs + 120_000 });
    expect(s.alarm).toBe(nowMs + 120_000);
    expect(view().text).toContain("Підхід 3/3");
    expect(lastLine(view().text)).toBe("⏱ Відпочинок до 10:42");
    expect(view().buttons.some((b) => b.text === "❓ Чому ця вправа?")).toBe(true); // 5.3: кнопка лишається поруч із підказкою
  });

  it("P5.1.2: останній підхід accessory-слота, далі є слот → dueAt = now + 90 000 + 30 000, екран наступної вправи з підказкою", async () => {
    await env.DB.prepare("UPDATE exercises SET kind = 'accessory' WHERE slug = 'barbell-squat'").run();
    await trening();
    await press("✅");
    await press("✅");
    nowMs = Date.now();
    await press("✅"); // присідання 3/3 — слот завершено
    expect(view().text).toContain("Жим лежачи");
    expect((await doState(OWNER)).t).toMatchObject({ rows: 3, dueAt: nowMs + 90_000 + 30_000 });
    expect(lastLine(view().text)).toMatch(/^⏱ Відпочинок до \d\d:\d\d$/);
  });

  it("P5.1.2: kind = NULL — як accessory (90 с); підхід усередині слота — без +30 с", async () => {
    await env.DB.prepare("UPDATE exercises SET kind = NULL WHERE slug = 'barbell-squat'").run();
    await trening();
    await press("✅");
    expect((await doState(OWNER)).t).toMatchObject({ rows: 1, dueAt: nowMs + 90_000 });
  });

  it("P5.1.3: останній підхід останнього слота → екран оцінки, cancel, у DO немає t і alarm, підказки немає", async () => {
    await trening();
    let presses = 0;
    while (view().text !== RATING_TEXT) {
      await press("✅");
      if (++presses > 20) throw new Error("не завершується");
      if (view().text !== RATING_TEXT) expect((await doState(OWNER)).t).not.toBeNull();
    }
    expect(portCalls.at(-1)).toBe(`cancel:${OWNER}`);
    const s = await doState(OWNER);
    expect(s.t).toBeNull();
    expect(s.alarm).toBeNull();
    expect(view().text).not.toContain("⏱");
  });

  it("P5.1.4 / P5.1.13: новий ✅ до dueAt₁ переставляє alarm на dueAt₂, gen = 2, rows — після другого; нагадування одне", async () => {
    await trening();
    await press("✅");
    const first = (await doState(OWNER)).t!;
    nowMs += 30_000;
    await press("✅");
    const s = await doState(OWNER);
    expect(s.t).toMatchObject({ gen: 2, rows: 2, stage: 1 });
    expect(s.t!.dueAt).toBeGreaterThan(first.dueAt);
    expect(s.alarm).toBe(s.t!.dueAt);
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toHaveLength(1);
    expect(lines()).toEqual(["⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 3/3"]);
    expect((await doState(OWNER)).t).toMatchObject({ gen: 2, rows: 2, stage: 2 }); // 5.2: далі етап 2 цієї ж постановки
  });

  it("P5.1.12: та сама кнопка ✅ ще раз → «Записано», arm не викликано вдруге", async () => {
    await trening();
    const b = button("✅").callback_data;
    await tap(b);
    await tap(b);
    expect(answers().at(-1)?.payload.text).toBe("Записано");
    expect(portCalls.filter((c) => c.startsWith("arm"))).toHaveLength(1);
    expect((await doState(OWNER)).g).toBe(1);
  });

  it("P5.1.14: −1/+1, техніка, вага (+ валідна вага текстом), застаріла ✅ з іншими повторами — порт не викликано, підказки немає", async () => {
    await trening();
    const old = button("✅").callback_data; // ✅ підходу 1
    await press("✅");
    portCalls = [];
    const fields = old.split(":");
    fields[5] = String(Number(fields[5]) - 1); // ті самі set_no і вага, інші повтори
    await tap(fields.join(":"));
    expect(view().text).not.toContain("⏱");
    await press("−1");
    expect(view().text).not.toContain("⏱");
    await press("+1");
    expect(view().text).not.toContain("⏱");
    await press("💡");
    expect(view().text).not.toContain("⏱");
    await press("⚖️");
    await say("40");
    expect(view().text).toContain("Підхід 2/3");
    expect(view().text).not.toContain("⏱");
    expect(portCalls).toEqual([]);
    expect(await setCount()).toBe(1);
  });

  it("P5.1.20: [✅ Розминку зроблено] нового тренування — порт не викликано", async () => {
    await say("/trening");
    await press("✅ Розминку");
    expect(view().text).toContain("Підхід 1/3");
    expect(portCalls).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.1.17: arm кидає → рядок записано, екран наступного підходу без ⏱, answerCallbackQuery один, лог rest_timer_arm_failed", async () => {
    port.arm = async () => {
      throw new Error("DO unavailable");
    };
    await trening();
    await press("✅");
    expect(await setCount()).toBe(1);
    expect(view().text).toContain("Підхід 2/3");
    expect(view().text).not.toContain("⏱");
    expect(answers()).toHaveLength(2); // розминка + ✅
    expect(warnSpy.mock.calls.some((c) => c[0] === "rest_timer_arm_failed")).toBe(true);
  });
});

describe("рев'ю 5.1: дрібниці", () => {
  it("Д2: getUserTz кидає після успішного arm → екран наступного підходу без ⏱, answerCallbackQuery один, лог rest_hint_failed", async () => {
    await trening();
    const tzBroken = {
      ...env,
      DB: new Proxy(env.DB, {
        get(t, k) {
          const v = Reflect.get(t, k) as unknown;
          if (k === "prepare")
            return (q: string) => {
              if (/select "tz" from "users"/i.test(q)) throw new Error("D1_ERROR: tz unavailable");
              return t.prepare(q);
            };
          return typeof v === "function" ? v.bind(t) : v;
        },
      }),
    };
    const handler = telegramHandler(tzBroken, { fetch: tg.fetch, botInfo, now: () => nowMs, restTimer: port });
    const before = answers().length;
    await handleRequest(webhookRequest(cbUpdate(button("✅").callback_data)), tzBroken, handler);
    expect(await setCount()).toBe(1);
    expect((await doState(OWNER)).t).toMatchObject({ rows: 1, gen: 1 });
    expect(view().text).toContain("Підхід 2/3");
    expect(view().text).not.toContain("⏱");
    expect(answers()).toHaveLength(before + 1);
    expect(warnSpy.mock.calls.some((c) => c[0] === "rest_hint_failed")).toBe(true);
  });

  it("Д3: binding REST_TIMER немає, порт не передано → один warn rest_timer_unbound на ізолят; явний порт — без warn", async () => {
    resetRestUnboundWarning();
    const { REST_TIMER: _unbound, ...noDo } = env;
    void _unbound;
    for (const update of [textUpdate(updateId++, OWNER, "/trening"), textUpdate(updateId++, OWNER, "/prohrama")]) {
      await handleRequest(webhookRequest(update), noDo, telegramHandler(noDo, { fetch: tg.fetch, botInfo, now: () => nowMs }));
    }
    expect(warnSpy.mock.calls.filter((c) => c[0] === "rest_timer_unbound")).toHaveLength(1);
    resetRestUnboundWarning();
    await trening(); // явний порт-шпигун
    await press("✅");
    expect(warnSpy.mock.calls.filter((c) => c[0] === "rest_timer_unbound")).toHaveLength(1);
    expect((await doState(OWNER)).t).not.toBeNull();
  });

  it("Д4: стан DO власника вказує на тренування іншого користувача → тиша, t видалено (repo фільтрує за userId)", async () => {
    await repo.upsertUser(OTHER, "Інший", 0);
    await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    const day = (await repo.getProgramDay(OTHER, "A"))!;
    const w = (await repo.startWorkout(OTHER, day.id, Date.now()))!.workout;
    const slot = day.slots[0]!;
    await repo.upsertSet(OTHER, { workoutId: w.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: 1, weightKg: 20, reps: 8, prescribedWeightKg: 20, prescribedReps: 8, skipped: false });
    // rows 0 — як «чужі рядки не видно»; rows 1 — як справжня кількість рядків чужого тренування.
    for (const rows of [0, 1]) {
      await realPort.arm(OWNER, { workoutId: w.id, rows, dueAt: Date.now() + 60_000 });
      await expire(OWNER);
      expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
      expect(reminders(), `rows ${rows}`).toEqual([]);
      expect((await doState(OWNER)).t).toBeNull();
    }
  });
});

describe("P5.1 скасування", () => {
  it("P5.1.15: ⏭ пропуск → cancel, alarm знято", async () => {
    await trening();
    await press("✅");
    expect((await doState(OWNER)).alarm).not.toBeNull();
    await press("⏭");
    expect(portCalls.at(-1)).toBe(`cancel:${OWNER}`);
    expect((await doState(OWNER)).t).toBeNull();
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(false);
  });

  it("P5.1.7: оцінка [4] → cancel; стан, що лишився після done, → alarm мовчить", async () => {
    await trening();
    while (view().text !== RATING_TEXT) await press("✅");
    const w = (await activeWorkout())!;
    await realPort.arm(OWNER, { workoutId: w.id, rows: await setCount(), dueAt: Date.now() + 60_000 }); // лишок, який має зняти оцінка
    portCalls = [];
    await press("4");
    expect((await activeWorkout())!.status).toBe("done");
    expect(portCalls).toEqual([`cancel:${OWNER}`]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.1.7: t лишився (cancel не дійшов), тренування done посеред дня → alarm: Telegram не викликано", async () => {
    await trening();
    await press("✅");
    const w = (await activeWorkout())!;
    await repo.finishWorkout(OWNER, w.id, 4, Date.now()); // рядки ті самі, позиція є — зупиняє лише статус
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.1.25: cancel викликано раніше за запис у D1 — оцінка (finishWorkout), ⏭ і ✅ останнього підходу (upsertSet)", async () => {
    const seen: string[] = [];
    port.cancel = async (userId) => {
      const w = (await activeWorkout())!;
      seen.push(`${w.status}:${await setCount()}`);
      await realPort.cancel(userId);
    };
    await trening();
    await press("✅");
    await press("⏭"); // пропуск підходів 2–3 присідань: на момент cancel ще 1 рядок
    expect(seen).toEqual(["active:1"]);
    expect(await setCount()).toBe(3);
    while (view().text !== RATING_TEXT) await press("✅");
    const total = await setCount();
    expect(seen.at(-1)).toBe(`active:${total - 1}`); // ✅ останнього підходу: cancel до upsertSet
    await press("4");
    expect(seen.at(-1)).toBe(`active:${total}`); // оцінка: cancel до finishWorkout
    expect((await activeWorkout())!.status).toBe("done");
  });

  it("P5.1.26: cancel кидає → пропуск записано / тренування done, answerCallbackQuery один, лог rest_timer_cancel_failed", async () => {
    port.cancel = async () => {
      throw new Error("DO unavailable");
    };
    await trening();
    await press("⏭");
    expect(await setCount()).toBe(3);
    expect(answers()).toHaveLength(2);
    expect(view().text).toContain("Жим лежачи");
    while (view().text !== RATING_TEXT) await press("✅");
    const before = answers().length;
    await press("4");
    expect((await activeWorkout())!.status).toBe("done");
    expect(answers()).toHaveLength(before + 1);
    expect(warnSpy.mock.calls.filter((c) => c[0] === "rest_timer_cancel_failed").length).toBeGreaterThanOrEqual(2);
  });
});

describe("P5.1 alarm", () => {
  it("P5.1.21: слот із рядками → рівно один екран «⏰ Відпочинок минув — пора: …, підхід 2/3» з клавіатурою на chat_id = userId", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0]).toMatchObject({ chat_id: OWNER, parse_mode: "HTML" });
    expect(lines()).toEqual(["⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3"]);
    expect(reminders()[0]).toHaveProperty("reply_markup");
    expect((await doState(OWNER)).t).toMatchObject({ stage: 2 }); // 5.2: етап 1 → етап 2
  });

  it("P5.1.24: на момент запиту до Telegram етап уже захоплено — у 5.2 t уже stage = 2", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    const atSend: (RestState | null)[] = [];
    await runInDurableObject(stub(OWNER), async (_i, state) => {
      onSend = async () => void atSend.push((await state.storage.get<RestState>("t")) ?? null);
    });
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toHaveLength(1);
    expect(atSend).toHaveLength(1);
    expect(atSend[0]).toMatchObject({ stage: 2 });
  });

  it("P5.1.5: стан { rows: 1 }, у D1 вже 2 рядки (✅ записано, arm не дійшов) → Telegram не викликано, t видалено", async () => {
    await trening();
    await press("✅");
    const w = (await activeWorkout())!;
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const slot = day.slots[0]!;
    await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: 2, weightKg: 20, reps: 8, prescribedWeightKg: 20, prescribedReps: 8, skipped: false });
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.1.16: відпочинок «між вправами», обрано заміну (не закріплено) → нагадування-екран тієї самої заміни; arm і cancel на x/y не викликано", async () => {
    await dropLongSubstitute();
    await trening();
    for (let i = 0; i < 3; i++) await press("✅");
    portCalls = [];
    await press("🔁");
    const sub = view().buttons.find((b) => b.callback_data.startsWith("y:"))!;
    await tap(sub.callback_data);
    expect(view().text).toContain(sub.text);
    expect(portCalls).toEqual([]);
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(lines()).toEqual([`⏰ Відпочинок минув — наступна вправа: ${sub.text} (вправа 2/5)`]);
    expect(reminders()[0]!.text.split("\n").slice(1).join("\n")).toContain(sub.text); // і на самому екрані
  });

  it("P5.1.16: заміну закріплено першим підходом → нагадування називає фактичну вправу", async () => {
    await dropLongSubstitute();
    await trening();
    for (let i = 0; i < 3; i++) await press("✅");
    await press("🔁");
    const sub = view().buttons.find((b) => b.callback_data.startsWith("y:"))!;
    await tap(sub.callback_data);
    await press("✅");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(lines()).toEqual([`⏰ Відпочинок минув — пора: ${sub.text}, підхід 2/3`]);
  });

  it("P5.1.22: гантельна одностороння (dumbbell-lunge) — у рядку ⏰ немає «кг», «на гантель», «на кожну»", async () => {
    await env.DB.prepare("UPDATE program_exercises SET exercise_id = (SELECT id FROM exercises WHERE slug = 'dumbbell-lunge') WHERE exercise_id = (SELECT id FROM exercises WHERE slug = 'barbell-squat')").run();
    await trening();
    await press("✅");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    const text = lines()[0]!;
    expect(text).toBe("⏰ Відпочинок минув — пора: Випади з гантелями, підхід 2/3");
    for (const bad of ["кг", "на гантель", "на кожну"]) expect(text).not.toContain(bad);
  });

  it("P5.1.8: тренування abandoned → тиша, t видалено; перший ✅ нового тренування — t.workoutId нове", async () => {
    await trening();
    await press("✅");
    const old = (await activeWorkout())!;
    await env.DB.prepare("UPDATE workouts SET status = 'abandoned', finished_at = ? WHERE id = ?").bind(Date.now(), old.id).run();
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
    await trening();
    await press("✅");
    const fresh = (await activeWorkout())!;
    expect(fresh.id).not.toBe(old.id);
    expect((await doState(OWNER)).t?.workoutId).toBe(fresh.id);
  });

  it("P5.1.8: active, почате раніше за now − STALE_AFTER_MS → тиша, t видалено", async () => {
    await trening();
    await press("✅");
    const w = (await activeWorkout())!;
    await env.DB.prepare("UPDATE workouts SET started_at = ? WHERE id = ?").bind(Date.now() - STALE_AFTER_MS - 60_000, w.id).run();
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.1.8 (межа): active, почате 4 год − 1 хв тому → нагадування надіслано", async () => {
    await trening();
    await press("✅");
    const w = (await activeWorkout())!;
    await env.DB.prepare("UPDATE workouts SET started_at = ? WHERE id = ?").bind(Date.now() - STALE_AFTER_MS + 60_000, w.id).run();
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toHaveLength(1);
  });

  it("P5.1.9: повторний запуск після етапу (стан { stage: 2, dueAt: D }, now < D − 1000) → Telegram не викликано, alarm = D; t немає → теж тиша", async () => {
    await trening();
    await press("✅");
    const D = Date.now() + 60_000;
    await runInDurableObject(stub(OWNER), async (_i, state) => {
      const t = (await state.storage.get<RestState>("t"))!;
      await state.storage.put("t", { ...t, stage: 2, dueAt: D });
      await state.storage.deleteAlarm();
    });
    await runInDurableObject(stub(OWNER), (i) => i.alarm());
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).alarm).toBe(D);
    expect((await doState(OWNER)).t).toMatchObject({ stage: 2, dueAt: D });
    await runInDurableObject(stub(OWNER), async (_i, state) => {
      await state.storage.delete("t");
    });
    await runInDurableObject(stub(OWNER), (i) => i.alarm());
    expect(reminders()).toEqual([]);
  });

  it("P5.1.10: D1 кидає на кроці 3 → виняток, Telegram не викликано, t не змінено; повтор з робочою D1 → рівно одне нагадування", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    const before = (await doState(OWNER)).t;
    await runInDurableObject(stub(OWNER), async (inst) => {
      const self = inst as unknown as { env: typeof env };
      self.env = { ...self.env, DB: brokenDb() };
    });
    await expect(runInDurableObject(stub(OWNER), (i) => i.alarm())).rejects.toThrow(/D1_ERROR/);
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toEqual(before);
    await runInDurableObject(stub(OWNER), async (inst) => {
      (inst as unknown as { env: typeof env }).env = env;
    });
    await runInDurableObject(stub(OWNER), (i) => i.alarm());
    expect(reminders()).toHaveLength(1);
    await runInDurableObject(stub(OWNER), (i) => i.alarm());
    expect(reminders()).toHaveLength(1);
  });

  it("P5.1.6 / Г2–Г3: новий ✅ і arm, поки alarm читає D1 → alarm нічого не шле й не пише, стан нового arm цілий", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    let reached!: () => void;
    const atD1 = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await runInDurableObject(stub(OWNER), async (inst) => {
      const self = inst as unknown as { env: typeof env };
      self.env = { ...self.env, DB: gatedDb(env.DB, async () => { reached(); await gate; }) };
    });
    const running = runInDurableObject(stub(OWNER), (i) => i.alarm());
    await atD1;
    nowMs = Date.now();
    await press("✅"); // рядок 2 і arm з gen 2 — поки alarm чекає D1
    release();
    await running;
    expect(reminders()).toEqual([]);
    const s = await doState(OWNER);
    expect(s.t).toMatchObject({ gen: 2, rows: 2, stage: 1 });
    expect(s.alarm).toBe(s.t!.dueAt);
  });

  it("P5.1.11: Telegram 403 → alarm не кидає, t і alarm зняті (і стан наступного етапу, як залишить 5.2)", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    tgStatus = 403;
    const t0 = (await doState(OWNER)).t!;
    await runInDurableObject(stub(OWNER), async (_i, state) => {
      // Як після захоплення етапу 1 у 5.2: той самий gen, stage 2, alarm на наступний етап.
      onSend = async () => {
        await state.storage.put("t", { ...t0, stage: 2, dueAt: Date.now() + 120_000 });
        await state.storage.setAlarm(Date.now() + 120_000);
      };
    });
    await expect(runDurableObjectAlarm(stub(OWNER))).resolves.toBe(true);
    expect(reminders()).toHaveLength(1);
    const s = await doState(OWNER);
    expect(s.t).toBeNull();
    expect(s.alarm).toBeNull();
  });

  it("P5.1.11: Telegram 403, а стан уже нового arm (інший gen) → його не чіпаємо", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    tgStatus = 403;
    onSend = async () => {
      await realPort.arm(OWNER, { workoutId: (await activeWorkout())!.id, rows: 2, dueAt: Date.now() + 90_000 });
    };
    await runDurableObjectAlarm(stub(OWNER));
    expect((await doState(OWNER)).t).toMatchObject({ gen: 2, rows: 2 });
  });

  it.each([500, 429, "timeout"] as const)("P5.1.11: Telegram %s → не кидає, повтору немає, лог rest_reminder_not_sent без тексту й токена", async (status) => {
    await trening();
    await press("✅");
    await expire(OWNER);
    tgStatus = status;
    await expect(runDurableObjectAlarm(stub(OWNER))).resolves.toBe(true);
    expect(reminders()).toHaveLength(1);
    const logs = warnSpy.mock.calls.filter((c) => c[0] === "rest_reminder_not_sent");
    expect(logs).toHaveLength(1);
    const dump = JSON.stringify(logs);
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain("Відпочинок");
    expect(dump).not.toContain("Присідання");
  });

  it("P5.1.18: власника немає в ALLOWED_TELEGRAM_IDS → тиша", async () => {
    await repo.upsertUser(OUTSIDER, "Чужий", 0);
    await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    const day = (await repo.getProgramDay(OUTSIDER, "A"))!;
    const w = (await repo.startWorkout(OUTSIDER, day.id, Date.now()))!.workout;
    const slot = day.slots[0]!;
    await repo.upsertSet(OUTSIDER, { workoutId: w.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: 1, weightKg: 20, reps: 8, prescribedWeightKg: 20, prescribedReps: 8, skipped: false });
    await realPort.arm(OUTSIDER, { workoutId: w.id, rows: 1, dueAt: Date.now() + 60_000 });
    await expire(OUTSIDER);
    expect(await runDurableObjectAlarm(stub(OUTSIDER))).toBe(true);
    expect(reminders()).toEqual([]);
    expect((await doState(OUTSIDER)).t).toBeNull();
  });

  it("P5.1.19: два користувачі — ✅ одного не змінює стан і alarm іншого; alarm 222 читає лише дані 222", async () => {
    await repo.upsertUser(OTHER, "Інший", 0);
    await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    await trening(OTHER);
    await press("✅", OTHER);
    const other = await doState(OTHER);
    expect(other.t).toMatchObject({ userId: OTHER, rows: 1 });
    await trening();
    for (let i = 0; i < 4; i++) await press("✅");
    expect(await doState(OTHER)).toEqual(other);
    expect((await doState(OWNER)).t).toMatchObject({ userId: OWNER, rows: 4 });
    await expire(OTHER);
    await runDurableObjectAlarm(stub(OTHER));
    expect(reminders().map((m) => m.chat_id)).toEqual([OTHER]);
    expect(lines()).toEqual(["⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3"]);
  });

  it("P5.1.23: arm → cancel → arm → t.gen = 2 (g не скинуто)", async () => {
    await realPort.arm(OWNER, { workoutId: 1, rows: 1, dueAt: Date.now() + 60_000 });
    await realPort.cancel(OWNER);
    expect((await doState(OWNER)).t).toBeNull();
    await realPort.cancel(OWNER); // повторний cancel — без помилки
    await realPort.arm(OWNER, { workoutId: 1, rows: 1, dueAt: Date.now() + 60_000 });
    expect((await doState(OWNER)).t?.gen).toBe(2);
    expect((await doState(OWNER)).g).toBe(2);
  });
});

const restFlag = async (userId = OWNER) => (await env.DB.prepare("SELECT rest_reminders AS r FROM users WHERE id = ?").bind(userId).first<{ r: number }>())!.r;
const setRestFlag = (v: 0 | 1, userId = OWNER) => env.DB.prepare("UPDATE users SET rest_reminders = ? WHERE id = ?").bind(v, userId).run();

describe("P5.2 нагадування 2", () => {
  it("P5.2.1: етап 1 → alarm рівно на dueAt₁ + 120 000 (не від now); удруге → «⏰ Нагадую ще раз: …», t видалено; утретє → тиша", async () => {
    await trening();
    await press("✅");
    const d1 = (await expire(OWNER, 30_000))!; // alarm спрацював на 30 с пізніше за dueAt₁
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    let s = await doState(OWNER);
    expect(s.t).toMatchObject({ gen: 1, stage: 2, dueAt: d1 + 120_000 });
    expect(s.alarm).toBe(d1 + 120_000);
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(lines()).toEqual([
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3",
      "⏰ Нагадую ще раз: Присідання зі штангою, підхід 2/3 чекає",
    ]);
    expect(reminders()[1]).toHaveProperty("reply_markup");
    s = await doState(OWNER);
    expect(s.t).toBeNull();
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(false);
    expect(reminders()).toHaveLength(2);
  });

  it("P5.2.1: форма «наступна вправа» на етапі 2 — слот без рядків", async () => {
    await trening();
    for (let i = 0; i < 3; i++) await press("✅"); // присідання 3/3 → наступна вправа без рядків
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(lines().at(-1)).toMatch(/^⏰ Нагадую ще раз: чекає Жим лежачи \(вправа 2\/\d\)$/);
  });

  it("P5.2.2: після етапу 1 записано ✅ → етап 2 старого відпочинку не надсилається, наступний alarm — етап 1 нового", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    nowMs = Date.now();
    await press("✅");
    expect((await doState(OWNER)).t).toMatchObject({ gen: 2, rows: 2, stage: 1 });
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(lines()).toEqual([
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3",
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 3/3",
    ]);
  });

  it("P5.2.3 / Г4: arm приходить після захоплення етапу 1, до відповіді Telegram → одне нагадування етапу 1, t — новий gen, stage 1; нагадування 2 старого немає", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    const workoutId = (await activeWorkout())!.id;
    onSend = async () => {
      onSend = null;
      await realPort.arm(OWNER, { workoutId, rows: 1, dueAt: Date.now() + 90_000 });
    };
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toHaveLength(1);
    const s = await doState(OWNER);
    expect(s.t).toMatchObject({ gen: 2, stage: 1 });
    expect(s.alarm).toBe(s.t!.dueAt);
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(lines()).toEqual([
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3",
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3",
    ]);
  });

  it("P5.2.4: Telegram 500 на етапі 1 → alarm етапу 2 надсилає нагадування 2", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    tgStatus = 500;
    await runDurableObjectAlarm(stub(OWNER));
    expect((await doState(OWNER)).t).toMatchObject({ stage: 2 });
    tgStatus = 200;
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(reminders()).toHaveLength(2);
    expect(lines()[1]).toBe("⏰ Нагадую ще раз: Присідання зі штангою, підхід 2/3 чекає");
  });
});

describe("P5.2 вимикач", () => {
  it("P5.2.6: [⏱ Вимкнути таймер] (s:r:0) → cancel раніше за UPDATE users, rest_reminders = 0, екран «вимкнено» з кнопкою s:r:1; s:r:0 ще раз — без змін і без помилки", async () => {
    const flagAtCancel: number[] = [];
    port = {
      arm: port.arm,
      screen: port.screen,
      cancel: async (userId) => {
        flagAtCancel.push(await restFlag(userId));
        portCalls.push(`cancel:${userId}`);
        await realPort.cancel(userId);
      },
    };
    await trening();
    await press("✅");
    expect((await doState(OWNER)).t).not.toBeNull();
    await say("/nalashtuvannia");
    expect(view().text).toContain("⏱ Таймер відпочинку: увімкнено");
    expect(button("⏱").callback_data).toBe("s:r:0");
    await press("⏱ Вимкнути таймер");
    expect(flagAtCancel).toEqual([1]);
    expect(await restFlag()).toBe(0);
    const s = await doState(OWNER);
    expect(s.t).toBeNull();
    expect(s.alarm).toBeNull();
    expect(view().text).toContain("⏱ Таймер відпочинку: вимкнено");
    expect(button("⏱")).toEqual({ text: "⏱ Увімкнути таймер", callback_data: "s:r:1" });
    const before = answers().length;
    await tap("s:r:0");
    expect(await restFlag()).toBe(0);
    expect(answers()).toHaveLength(before + 1);
    expect(answers().at(-1)!.payload.text).not.toBe("Щось пішло не так");
    expect(view().text).toContain("⏱ Таймер відпочинку: вимкнено");
  });

  it("P5.2.7: rest_reminders = 0 → ✅ не кличе arm, підказки немає", async () => {
    await setRestFlag(0);
    await trening();
    await press("✅");
    expect(await setCount()).toBe(1);
    expect(portCalls.filter((c) => c.startsWith("arm"))).toEqual([]);
    expect(view().text).not.toContain("⏱");
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.2.7: t лишився з часу, коли було ввімкнено, вимикач = 0 → alarm: тиша, t видалено", async () => {
    await trening();
    await press("✅");
    await setRestFlag(0);
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toEqual([]);
    expect((await doState(OWNER)).t).toBeNull();
  });

  it("P5.2.8: s:r:0 → s:r:1 → ✅ знову ставить таймер із підказкою", async () => {
    await say("/nalashtuvannia");
    await tap("s:r:0");
    await tap("s:r:1");
    expect(await restFlag()).toBe(1);
    expect(view().text).toContain("⏱ Таймер відпочинку: увімкнено");
    await trening();
    await press("✅");
    expect(portCalls).toContain(`arm:${OWNER}`);
    expect((await doState(OWNER)).t).toMatchObject({ rows: 1, stage: 1 });
    expect(lastLine(view().text)).toMatch(/^⏱ Відпочинок до \d\d:\d\d$/);
  });

  it.each(["s:r:2", "s:r:", "s:r:1:9", "s:r:01", "s:r"])("P5.2.9: підроблене %s → нічого не записано, cancel не викликано, answerCallbackQuery один", async (data) => {
    await setRestFlag(0);
    const before = answers().length;
    await tap(data);
    expect(await restFlag()).toBe(0);
    expect(portCalls).toEqual([]);
    expect(answers()).toHaveLength(before + 1);
    await setRestFlag(1);
    await tap(data);
    expect(await restFlag()).toBe(1);
    expect(portCalls).toEqual([]);
  });
});

/** Меню заміни жиму має кнопку «Жим від грудей у тренажері» (26 символів > 24, вада до 5.1 — «Борг»): у тестах таймера її прибираємо. */
async function dropLongSubstitute(): Promise<void> {
  await env.DB.prepare("DELETE FROM exercise_substitutes WHERE substitute_id = (SELECT id FROM exercises WHERE slug = 'machine-chest-press')").run();
}

/** D1, що кидає на будь-якому запиті (недоступна). */
function brokenDb(): D1Database {
  const fail = () => {
    throw new Error("D1_ERROR: unavailable");
  };
  return { prepare: fail, batch: fail, exec: fail, dump: fail, withSession: fail } as unknown as D1Database;
}

/** Справжня D1, де кожен запит спершу чекає `before` (вікно для гонки між кроками 3 і 5). */
function gatedDb(real: D1Database, before: () => Promise<void>): D1Database {
  const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
        if (k === "all" || k === "first" || k === "raw" || k === "run")
          return async (...a: unknown[]) => {
            await before();
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  return new Proxy(real, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (k === "prepare") return (q: string) => wrap(t.prepare(q));
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

describe("нагадування — новий екран вправи замість старого", () => {
  interface Markup {
    inline_keyboard: Button[][];
  }
  const buttonsOf = (m: Sent): Button[] => (m.reply_markup as Markup).inline_keyboard.flat();
  /** Останнє редагування/надсилання екрана ботом. */
  const botScreen = () => [...tg.calls].reverse().find((c) => c.method === "editMessageText" || c.method === "sendMessage")!.payload;
  const HINT = /\n⏱ Відпочинок до \d\d:\d\d$/;
  const alarm = async () => {
    await expire(OWNER);
    return runDurableObjectAlarm(stub(OWNER));
  };
  /** /trening → ✅ першого підходу на повідомленні 7: стоїть таймер. */
  const rest = async () => {
    await trening();
    await press("✅");
  };

  it("RS1: текст і клавіатура — як у звичайного екрана вправи, рядок ⏰ першим; спершу send, потім delete повідомлення 7", async () => {
    await rest();
    const plain = botScreen();
    await alarm();
    expect(methods()).toEqual(["sendMessage", "deleteMessage"]);
    expect(String(plain.text)).toMatch(HINT);
    expect(sent[0]!.text).toBe(`⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3\n\n${String(plain.text).replace(HINT, "")}`);
    expect(JSON.parse(JSON.stringify(sent[0]!.reply_markup))).toEqual(JSON.parse(JSON.stringify(plain.reply_markup)));
    expect(doCalls[1]!.body).toEqual({ chat_id: OWNER, message_id: 7 });
  });

  it("RS2: друге нагадування видаляє перше (id 50), не старий екран удруге", async () => {
    await rest();
    await alarm();
    await alarm();
    expect(methods()).toEqual(["sendMessage", "deleteMessage", "sendMessage", "deleteMessage"]);
    expect(deletedIds()).toEqual([7, 50]);
  });

  it("RS2: таймер без messageId (натиснуте повідомлення невідоме) → етап 1 нічого не видаляє, етап 2 видаляє нагадування 50", async () => {
    await rest();
    await realPort.arm(OWNER, { workoutId: (await activeWorkout())!.id, rows: 1, dueAt: Date.now() + 90_000 });
    await alarm();
    expect(deletedIds()).toEqual([]);
    await alarm();
    expect(deletedIds()).toEqual([50]);
  });

  it.each([400, 429, 500, "timeout"] as const)("RS3: delete → %s: alarm не кидає, нагадування одне, лог без персональних даних, етап 2 видаляє перше", async (status) => {
    await rest();
    deleteStatus = status;
    await expect(alarm()).resolves.toBe(true);
    expect(sent).toHaveLength(1);
    const logs = warnSpy.mock.calls.filter((c) => c[0] === "rest_reminder_delete_failed");
    expect(logs).toEqual([["rest_reminder_delete_failed", { status: status === "timeout" ? null : status }]]);
    expect(warnSpy.mock.calls.filter((c) => c[0] === "rest_reminder_not_sent")).toEqual([]);
    expect((await doState(OWNER)).t).toMatchObject({ stage: 2 });
    deleteStatus = 200;
    await alarm();
    expect(sent).toHaveLength(2);
    expect(deletedIds()).toEqual([7, 50]);
  });

  it.each([400, 403, 429, 500, "timeout"] as const)("RS4: send → %s: нічого не видаляється", async (status) => {
    await rest();
    tgStatus = status;
    await alarm();
    expect(methods()).toEqual(["sendMessage"]);
  });

  it("RS4: етап 1 не надіслано (500) → етап 2 видаляє старий екран 7", async () => {
    await rest();
    tgStatus = 500;
    await alarm();
    tgStatus = 200;
    await alarm();
    expect(deletedIds()).toEqual([7]);
  });

  it("RS5: ✅ на старому екрані після нового (ще не видалився) пише один підхід; та сама ✅ на новому — «Записано» без дубля", async () => {
    await rest();
    await alarm();
    const done = buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data;
    await tap(done, OWNER, 7);
    expect(await setCount()).toBe(2);
    await tap(done, OWNER, 50);
    expect(await setCount()).toBe(2);
    expect(answers().at(-1)!.payload.text).toBe("Записано");
    expect((await doState(OWNER)).t).toMatchObject({ gen: 2, rows: 2 });
  });

  /** Бот отримує «message to edit not found» на кожне редагування: екран уже видалило нагадування. */
  const goneEdits = () => {
    const real = tg.fetch;
    tg.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).endsWith("/editMessageText")) return real(input, init);
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message to edit not found" }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  };

  it("RS5: ✅ на щойно видаленому екрані → той самий екран новим повідомленням, наступне нагадування видаляє саме його", async () => {
    await rest();
    const data = button("✅").callback_data;
    goneEdits();
    const before = tg.calls.length;
    await tap(data);
    expect(await setCount()).toBe(2);
    expect(tg.calls.slice(before).map((c) => c.method)).toEqual(["sendMessage", "answerCallbackQuery"]);
    expect(view().text).toContain("Підхід 3/3");
    expect(lastLine(view().text)).toMatch(/^⏱ Відпочинок до/);
    await alarm();
    expect(deletedIds()).toEqual([1]);
  });

  it("RS5: +1 на видаленому екрані → новий екран з обраними повторами, нагадування їх зберігає й видаляє його", async () => {
    await rest();
    const plus = button("+1").callback_data;
    goneEdits();
    await tap(plus);
    const chosen = button("✅").callback_data;
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data).toBe(chosen);
    expect(deletedIds()).toEqual([1]);
  });

  it("RS6: натиснута на нагадуванні ✅ → наступне нагадування видаляє саме його", async () => {
    await rest();
    await alarm();
    await tap(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data, OWNER, 50);
    await alarm();
    expect(deletedIds()).toEqual([7, 50]);
    expect(lines()[1]).toBe("⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 3/3");
  });

  it("RS7: +1 під час відпочинку → нагадування зберігає обрані повтори", async () => {
    await rest();
    await press("+1");
    const chosen = button("✅").callback_data;
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data).toBe(chosen);
    expect(deletedIds()).toEqual([7]);
  });

  it("RS7: розгорнута 💡 техніка лишається розгорнутою в нагадуванні", async () => {
    await rest();
    const folded = String(botScreen().text).replace(HINT, "");
    await press("💡");
    const shown = String(botScreen().text);
    expect(shown).not.toBe(folded);
    await alarm();
    expect(sent[0]!.text.endsWith(`\n\n${shown}`)).toBe(true);
  });

  it("RS7: запізніле натискання з попереднього підходу (view зі старим n) не переноситься в нагадування", async () => {
    await rest();
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const slot = day.slots[0]!;
    const plain = button("✅").callback_data;
    // Паралельні апдейти: +1 підходу 1 дійшов до DO вже після ✅, що поставив таймер.
    await realPort.screen(OWNER, { workoutId: (await activeWorkout())!.id, messageId: 7, view: { p: slot.id, n: 1, e: slot.exercise.id, g: 450, r: 3 } });
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data).toBe(plain);
  });

  it("RS7: вибір з попереднього підходу не переноситься на наступний", async () => {
    await trening();
    await press("+1");
    const bumped = button("✅").text;
    await press("✅");
    await press("−1");
    await press("✅");
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.text).not.toBe(bumped);
  });

  it("RS8: /trening під час відпочинку надіслав новий екран (id 1) → видаляється він", async () => {
    await rest();
    await say("/trening");
    await alarm();
    expect(deletedIds()).toEqual([1]);
  });

  it("RS9: чекаємо вагу текстом → коротке нагадування без клавіатури, підказку не видалено", async () => {
    await rest();
    await press("⚖️ Вага");
    await alarm();
    expect(sent[0]!.text).toBe("⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3");
    expect(sent[0]).not.toHaveProperty("reply_markup");
    expect(deletedIds()).toEqual([]);
  });

  it("RS9: вагу введено текстом → нагадування з тією вагою, видаляє новий екран (id 1)", async () => {
    await rest();
    await press("⚖️ Вага");
    await say("45");
    const chosen = button("✅").callback_data;
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data).toBe(chosen);
    expect(deletedIds()).toEqual([1]);
  });

  /** Дія людини, поки sendMessage нагадування ще не відповів. */
  const duringSend = async (action: "arm" | "cancel" | "screen", messageId = 7) => {
    const workoutId = (await activeWorkout())!.id;
    onSend = async () => {
      onSend = null;
      if (action === "arm") await realPort.arm(OWNER, { workoutId, rows: 1, dueAt: Date.now() + 90_000, messageId });
      else if (action === "cancel") await realPort.cancel(OWNER);
      else await realPort.screen(OWNER, { workoutId, messageId, view: null });
    };
  };

  it.each(["arm", "cancel", "screen"] as const)("RS10: %s поки нове нагадування надсилається → нічого не видаляється, у нового (50) прибрано кнопки", async (action) => {
    await rest();
    await duringSend(action);
    await alarm();
    expect(methods()).toEqual(["sendMessage", "editMessageReplyMarkup"]);
    expect(doCalls[1]!.body).toEqual({ chat_id: OWNER, message_id: 50, reply_markup: { inline_keyboard: [] } });
  });

  it.each(["arm", "screen"] as const)("RS10: %s вже на новому нагадуванні (50) → кнопки прибрано в старого (7), не в нового", async (action) => {
    await rest();
    await duringSend(action, 50);
    await alarm();
    expect(strippedIds()).toEqual([7]);
    expect(deletedIds()).toEqual([]);
  });

  it("RS10: натискання під час відправки → етап 2 видаляє відстежений екран 7, живих кнопок у 50 не лишилось", async () => {
    await rest();
    await duringSend("screen");
    await alarm();
    await alarm();
    expect(strippedIds()).toEqual([50]);
    expect(deletedIds()).toEqual([7]);
  });

  it.each([400, "timeout"] as const)("RS10: прибирання кнопок → %s: alarm не кидає, лише лог", async (status) => {
    await rest();
    await duringSend("screen");
    deleteStatus = status;
    await expect(alarm()).resolves.toBe(true);
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).startsWith("rest_reminder_"))).toEqual([["rest_reminder_keyboard_failed", { status: status === "timeout" ? null : status }]]);
  });

  // ВП1 (повторне рев'ю RS): нагадування таймера не лишається другим живим екраном.
  it("RS5 після нагадування: ✅ на видаленому 7 → у 50 прибрано кнопки, новий екран (1) відстежено, наступне нагадування видаляє 1", async () => {
    await rest();
    const done = button("✅").callback_data;
    await alarm(); // 50 надіслано, 7 видалено
    goneEdits();
    await tap(done);
    expect(await setCount()).toBe(2);
    expect(strippedIds()).toEqual([50]);
    expect(view().text).toContain("Підхід 3/3");
    await alarm();
    expect(deletedIds()).toEqual([7, 1]);
    expect(strippedIds()).toEqual([50]);
  });

  it("RS5 після нагадування: +1 на видаленому 7 → у 50 прибрано кнопки, нагадування 2 видаляє новий екран (1)", async () => {
    await rest();
    const plus = button("+1").callback_data;
    await alarm();
    goneEdits();
    await tap(plus);
    expect(strippedIds()).toEqual([50]);
    await alarm();
    expect(sent).toHaveLength(2);
    expect(deletedIds()).toEqual([7, 1]);
  });

  it("ВП1: delete 7 не вдався → ✅ на вцілілому 7 прибирає кнопки в 50, наступне нагадування видаляє 7", async () => {
    await rest();
    const done = button("✅").callback_data;
    deleteStatus = 400;
    await alarm();
    deleteStatus = 200;
    await tap(done);
    expect(strippedIds()).toEqual([50]);
    await alarm();
    expect(deletedIds()).toEqual([7, 7]);
  });

  it("ВП1: натискання на нагадуванні (+1, потім ✅ на 50) кнопок не прибирає, наступне нагадування видаляє 50", async () => {
    await rest();
    await alarm();
    await tap(buttonsOf(sent[0]!).find((b) => b.text.startsWith("+1"))!.callback_data, OWNER, 50);
    await tap(button("✅").callback_data, OWNER, 50);
    expect(await setCount()).toBe(2);
    expect(strippedIds()).toEqual([]);
    await alarm();
    expect(deletedIds()).toEqual([7, 50]);
    expect(strippedIds()).toEqual([]);
  });

  it("ВП1: /trening після нагадування → у 50 прибрано кнопки, наступне нагадування видаляє новий екран (1)", async () => {
    await rest();
    await alarm();
    await say("/trening");
    expect(strippedIds()).toEqual([50]);
    await alarm();
    expect(deletedIds()).toEqual([7, 1]);
  });

  it("ВП1: натиснули на 50 під час його відправки, потім /trening → кнопки прибрано і в 50", async () => {
    await rest();
    await duringSend("screen", 50);
    await alarm();
    expect(strippedIds()).toEqual([7]);
    await say("/trening");
    expect(strippedIds()).toEqual([7, 50]);
  });

  it.each(["+1", "✅"])("ВП1, вікно put → delete: %s на 7, поки його видаляють → кнопки 50 не прибрано, наступне нагадування видаляє 50, а не 7 вдруге", async (prefix) => {
    await rest();
    const data = button(prefix).callback_data;
    onDelete = async () => {
      onDelete = null;
      await tap(data); // редагування 7 ще проходить: Telegram видалить його вже після
    };
    await alarm();
    expect(strippedIds()).toEqual([]);
    await alarm();
    expect(deletedIds()).toEqual([7, 50]);
    expect(strippedIds()).toEqual([]);
  });

  it("ВП1, вікно put → delete: +1 на 7, а редагування вже «not found» → новий екран (1), у 50 прибрано кнопки, наступне нагадування видаляє 1", async () => {
    await rest();
    const plus = button("+1").callback_data;
    onDelete = async () => {
      onDelete = null;
      goneEdits();
      await tap(plus);
    };
    await alarm();
    expect(strippedIds()).toContain(50);
    await alarm();
    expect(deletedIds()).toEqual([7, 1]);
  });

  it.each([400, "timeout"] as const)("ВП1: прибирання кнопок 50 при переході на інший екран → %s: екран надіслано, лише лог без персональних даних", async (status) => {
    await rest();
    await alarm();
    deleteStatus = status;
    const before = tg.calls.length;
    await say("/trening");
    expect(tg.calls.slice(before).map((c) => c.method)).toEqual(["sendMessage"]);
    expect(strippedIds()).toEqual([50]);
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).startsWith("rest_"))).toEqual([["rest_reminder_keyboard_failed", { status: status === "timeout" ? null : status }]]);
  });

  it("RS12: вагу введено для підходу, який уже записано з іншого екрана → застаріло: поточний екран, нагадування без тієї ваги", async () => {
    await rest(); // підхід 1 записано, таймер на повідомленні 7
    const done = button("✅").callback_data;
    await say("/trening"); // екран id 1
    await tap(button("⚖️ Вага").callback_data, OWNER, 1);
    await tap(done, OWNER, 7); // підхід 2 записано з іншого екрана
    expect(await setCount()).toBe(2);
    const before = tg.calls.length;
    await say("45");
    expect(tg.calls.slice(before).map((c) => c.method)).toEqual(["sendMessage", "sendMessage"]);
    expect(tg.calls[before]!.payload.text).toBe(WEIGHT_STALE);
    expect(view().text).toContain("Підхід 3/3");
    const shown = button("✅").callback_data;
    expect(shown.endsWith(":450")).toBe(false);
    expect((await env.DB.prepare("SELECT await_input AS a FROM workouts WHERE user_id = ?").bind(OWNER).first<{ a: string | null }>())!.a).toBeNull();
    await alarm();
    expect(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data).toBe(shown);
    expect(deletedIds()).toEqual([1]);
  });

  it("RS11: ⏭ пропуск, вимикач, завершення тренування → після них жодних send і delete", async () => {
    await rest();
    await press("⏭");
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(false);
    await press("✅");
    await say("/nalashtuvannia");
    await tap("s:r:0");
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(false);
    expect(doCalls).toEqual([]);
  });

  it("P7.9.4, Г17 вправу відклали під час відпочинку — нагадування про нову поточну, ✅ з нього записується", async () => {
    noveltyEnabled = true;
    await say("/trening");
    await press("⏭ Пропустити"); // розминка
    for (let i = 0; i < 3; i++) await press("✅"); // присідання зроблено, йде відпочинок між вправами
    await press("⋯ Ще");
    await tap(button("⏳").callback_data, OWNER, 9); // відклали на іншому повідомленні — його таймер і замінить
    expect(view().text).toContain("Тяга верхнього блока");
    await runInDurableObject(stub(OWNER), (i) => void ((i as unknown as { noveltyEnabled: boolean }).noveltyEnabled = true));
    await alarm();
    await runInDurableObject(stub(OWNER), (i) => void ((i as unknown as { noveltyEnabled: boolean }).noveltyEnabled = true)); // об'єкт спільний для тестів
    expect(sent[0]!.text.split("\n")[0]).toContain("Тяга верхнього блока");
    expect(sent[0]!.text).toContain("вправа 2/5");
    expect(deletedIds()).toEqual([9]);
    await tap(buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data, OWNER, 1);
    expect((await env.DB.prepare("SELECT program_exercise_id AS p, set_no AS n FROM workout_sets ORDER BY id DESC").first())).toEqual({ p: 3, n: 1 });
  });

  it("слоти, прибрані на сьогодні, не входять у номер вправи й у нагадуванні", async () => {
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    await repo.startWorkout(OWNER, day.id, nowMs);
    await env.DB.prepare("UPDATE workout_slots SET sets = 0 WHERE position = 1").run();
    await say("/trening");
    for (let i = 0; i < 3; i++) await press("✅");
    await alarm();
    expect(sent[0]!.text.split("\n")[0]).toMatch(/2\D+4/);
    expect(sent[0]!.text).toContain("вправа 2/4");
  });

  it("P7.3.7 правило «28 днів» у нагадуванні таймера — лише з увімкненою новизною", async () => {
    await repo.setNovelty(OWNER, "some", nowMs);
    await env.DB.prepare("UPDATE program_exercises SET rep_min = 6, rep_max = 10 WHERE id = 3").run();
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    for (let d = 30; d > 0; d -= 3) {
      const [slot, e] = d === 30 ? [3, 3] : [1, 1];
      const { workout } = (await repo.startWorkout(OWNER, day.id, nowMs - d * 86_400_000))!;
      for (let n = 1; n <= 3; n++) await repo.upsertSet(OWNER, { workoutId: workout.id, programExerciseId: slot, exerciseId: e, setNo: n, weightKg: 60, reps: 10, prescribedWeightKg: 60, prescribedReps: 10, skipped: false });
      await repo.finishWorkout(OWNER, workout.id, 3, nowMs - d * 86_400_000 + 60_000);
    }
    const reminder = async (enabled: boolean) => {
      await env.DB.batch(["DELETE FROM workout_sets WHERE workout_id > 10", "DELETE FROM workout_slots WHERE workout_id > 10", "DELETE FROM workouts WHERE id > 10"].map((q) => env.DB.prepare(q)));
      await repo.startWorkout(OWNER, day.id, nowMs);
      await env.DB.prepare("UPDATE workout_slots SET sets = 0 WHERE workout_id > 10 AND position = 2").run();
      await say("/trening");
      for (let i = 0; i < 3; i++) await press("✅");
      await runInDurableObject(stub(OWNER), (i) => void ((i as unknown as { noveltyEnabled: boolean }).noveltyEnabled = enabled));
      await alarm();
      return sent.at(-1)!.text;
    };
    // Новий об'єкт: спільний OWNER міг лишитись із прапорцем іншого тесту.
    expect(await runInDurableObject(stub(990_001), (i) => (i as unknown as { noveltyEnabled: boolean }).noveltyEnabled)).toBe(true);
    expect(await reminder(false)).toContain("ціль <b>65 кг × 6</b>");
    expect(await reminder(true)).toContain("ціль <b>60 кг × 10</b>");
  });

  it("P7.4.6 відпочинок перед свіжим слотом: у нагадуванні назва свіжої вправи, «🆕» і її кнопки; ✅ з нього записується", async () => {
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    await repo.setNovelty(OWNER, "some", nowMs);
    await repo.startWorkout(OWNER, day.id, nowMs, [{ slotId: 3, exerciseId: 44 }]);
    await say("/trening");
    await press("⏭");
    for (let i = 0; i < 3; i++) await press("✅");
    await alarm();
    const name = (await repo.getExercise(44))!.nameUk;
    expect(sent[0]!.text.split("\n")[0]).toContain(name);
    expect(sent[0]!.text).toContain("вправа 3/5");
    expect(sent[0]!.text).toContain("🆕 Сьогодні нове - замість «Тяга верхнього блока».");
    const ok = buttonsOf(sent[0]!).find((b) => b.text.startsWith("✅"))!.callback_data;
    expect(ok.split(":")[3]).toBe("44");
    await tap(ok, OWNER, 50);
    expect(await env.DB.prepare("SELECT program_exercise_id AS p FROM workout_sets WHERE exercise_id = 44").first("p")).toBe(3);
  });

  it("RS11: тренування вже не active, а t лишився → тиша: ні send, ні delete", async () => {
    await rest();
    await env.DB.prepare("UPDATE workouts SET status = 'abandoned', finished_at = ?").bind(Date.now()).run();
    await alarm();
    expect(doCalls).toEqual([]);
  });
});

describe("P8.2.2, Г1 «Болить» і таймер", () => {
  /** ✅ → відпочинок іде; [⋯ Ще] → [🩹 Болить]. */
  async function resting(): Promise<void> {
    await trening();
    await press("✅");
    expect((await doState(OWNER)).t).not.toBeNull();
  }
  const pains = async () => (await env.DB.prepare("SELECT level FROM pain_events").all<{ level: string }>()).results.map((r) => r.level);

  it("P8.2.2 [🩹 Болить] знімає відпочинок до показу Е1; далі тиша", async () => {
    await resting();
    await press("⋯ Ще");
    expect((await doState(OWNER)).t).not.toBeNull(); // саме меню відпочинку не чіпає
    await press("🩹 Болить");
    const s = await doState(OWNER);
    expect([s.t, s.alarm]).toEqual([null, null]);
    expect(await pains()).toEqual([]);
    await runDurableObjectAlarm(stub(OWNER));
    expect(sent).toEqual([]);
  });

  it("Г1 таймер зняти не вдалося: після 🛑 він мовчить і нічого не видаляє", async () => {
    await resting();
    const cancel = port.cancel;
    port.cancel = async () => {
      throw new Error("DO недоступний");
    };
    await press("⋯ Ще");
    await press("🩹 Болить");
    await press("🛑");
    port.cancel = cancel;
    expect(await pains()).toEqual(["sharp"]);
    expect(view().text).toContain("Телефонуй 103");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(sent).toEqual([]);
    expect(deletedIds()).toEqual([]);
  });

  it("Г1 alarm уже надсилав екран, коли натиснули 🛑: повідомлення з 103 не видалено", async () => {
    await resting();
    await press("⋯ Ще");
    const open = button("🩹 Болить").callback_data;
    const before = tg.calls.length;
    onSend = async () => {
      onSend = null;
      await tap(open);
      await press("🛑");
    };
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(tg.calls.slice(before).some((c) => c.method === "sendMessage" && String(c.payload.text).includes("Телефонуй 103"))).toBe(true);
    expect(deletedIds()).toEqual([]);
  });

  it("[🪶] під час відпочинку: екран таймера далі показує легшу вагу", async () => {
    await repo.setStartWeight(OWNER, 1, 50, 8, 0);
    await resting();
    await press("⋯ Ще");
    await press("🩹 Болить");
    await press("🩹 Дискомфорт");
    await press("🪶");
    await press("✅");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    expect(sent.at(-1)!.text).toContain("Підхід 3/3 · ціль <b>40 кг");
  });
});
