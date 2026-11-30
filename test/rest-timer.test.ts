// Завдання 5.1 і 5.2: таймер відпочинку — DO, alarm, нагадування 1 і 2, вимикач (docs/spec/phase-5.md, P5.1, P5.2).
// Alarm у тестах спрацьовує сам, щойно настав його час (перевірено живцем, хоч спека припускала інше), а `alarm()` бере
// `Date.now()`. Тому потік ставить таймер на майбутнє (`nowMs` ≈ справжній час), а перед `runDurableObjectAlarm` тест
// «перемотує» `t.dueAt` на минуле (`expire`) — сам alarm лишається запланованим на майбутнє й не спрацює раніше.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, resetRestUnboundWarning, telegramHandler } from "../src/app";
import { RATING_TEXT } from "../src/bot/texts";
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
let tg = fakeTelegram();
let updateId = 1;
/** Порт, яким користується бот: шпигун поверх справжнього DO (лічильник і порядок викликів). */
let port: RestTimerPort;
let portCalls: string[] = [];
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
let tgStatus: number | "timeout" = 200;
let onSend: (() => Promise<void>) | null = null;
let fetchSpy: MockInstance<typeof fetch>;
let warnSpy: MockInstance<typeof console.warn>;

// --- Бот ---
async function send(update: Update): Promise<void> {
  const handler = telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => nowMs, restTimer: useDefaultPort ? undefined : port });
  await handleRequest(webhookRequest(update), env, handler);
}
const say = (text: string, from = OWNER) => send(textUpdate(updateId++, from, text));

function cbUpdate(data: string, from = OWNER): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: "cb" + updateId,
      from: { id: from, is_bot: false, first_name: "Денис" },
      chat_instance: "ci",
      data,
      message: { message_id: 7, date: 0, chat: { id: from, type: "private", first_name: "Денис" }, text: "екран" },
    },
  } as Update;
}
const tap = (data: string, from = OWNER) => send(cbUpdate(data, from));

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

beforeEach(async () => {
  await resetDb();
  tg = fakeTelegram();
  nowMs = Date.now();
  updateId = 1;
  useDefaultPort = false;
  portCalls = [];
  port = {
    arm: async (userId, a) => {
      portCalls.push(`arm:${userId}`);
      await realPort.arm(userId, a);
    },
    cancel: async (userId) => {
      portCalls.push(`cancel:${userId}`);
      await realPort.cancel(userId);
    },
  };
  for (const id of [OWNER, OTHER, OUTSIDER]) {
    await runInDurableObject(stub(id), async (_i, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
  sent = [];
  tgStatus = 200;
  onSend = null;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.telegram.org/")) throw new Error("неочікуваний fetch: " + url);
    sent.push(JSON.parse(String(init?.body)) as Sent);
    if (onSend) await onSend();
    if (tgStatus === "timeout") throw new DOMException("The operation was aborted", "AbortError");
    const ok = tgStatus === 200;
    return new Response(JSON.stringify(ok ? { ok: true, result: { message_id: 50 } } : { ok: false, error_code: tgStatus }), { status: tgStatus });
  });
  warnSpy = vi.spyOn(console, "warn");
  await repo.upsertUser(OWNER, "Денис", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
});

afterEach(() => {
  fetchSpy.mockRestore();
  warnSpy.mockRestore();
  expect(outgoingProblems(tg.calls)).toEqual([]);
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
    expect(reminders()[0]!.text).toBe("⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 3/3");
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
  it("P5.1.21: слот із рядками → рівно одне «⏰ Відпочинок минув — пора: …, підхід 2/3» без reply_markup на chat_id = userId", async () => {
    await trening();
    await press("✅");
    await expire(OWNER);
    expect(await runDurableObjectAlarm(stub(OWNER))).toBe(true);
    expect(reminders()).toEqual([{ chat_id: OWNER, text: "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3", parse_mode: "HTML" }]);
    expect(reminders()[0]).not.toHaveProperty("reply_markup");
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

  it("P5.1.16: відпочинок «між вправами», обрано заміну (не закріплено) → нагадування називає вправу слота; порт на x/y не викликано", async () => {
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
    expect(reminders().map((m) => m.text)).toEqual(["⏰ Відпочинок минув — наступна вправа: Жим лежачи (вправа 2/5)"]);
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
    expect(reminders().map((m) => m.text)).toEqual([`⏰ Відпочинок минув — пора: ${sub.text}, підхід 2/3`]);
  });

  it("P5.1.22: гантельна одностороння (dumbbell-lunge) — у нагадуванні немає «кг», «на гантель», «на кожну»", async () => {
    await env.DB.prepare("UPDATE program_exercises SET exercise_id = (SELECT id FROM exercises WHERE slug = 'dumbbell-lunge') WHERE exercise_id = (SELECT id FROM exercises WHERE slug = 'barbell-squat')").run();
    await trening();
    await press("✅");
    await expire(OWNER);
    await runDurableObjectAlarm(stub(OWNER));
    const text = reminders()[0]!.text;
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
    expect(reminders()).toEqual([{ chat_id: OTHER, text: "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3", parse_mode: "HTML" }]);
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
    expect(reminders().map((m) => m.text)).toEqual([
      "⏰ Відпочинок минув — пора: Присідання зі штангою, підхід 2/3",
      "⏰ Нагадую ще раз: Присідання зі штангою, підхід 2/3 чекає",
    ]);
    expect(reminders()[1]).not.toHaveProperty("reply_markup");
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
    expect(reminders().at(-1)!.text).toMatch(/^⏰ Нагадую ще раз: чекає Жим лежачи \(вправа 2\/\d\)$/);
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
    expect(reminders().map((m) => m.text)).toEqual([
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
    expect(reminders().map((m) => m.text)).toEqual([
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
    expect(reminders()[1]!.text).toBe("⏰ Нагадую ще раз: Присідання зі штангою, підхід 2/3 чекає");
  });
});

describe("P5.2 вимикач", () => {
  it("P5.2.6: [⏱ Вимкнути таймер] (s:r:0) → cancel раніше за UPDATE users, rest_reminders = 0, екран «вимкнено» з кнопкою s:r:1; s:r:0 ще раз — без змін і без помилки", async () => {
    const flagAtCancel: number[] = [];
    port = {
      arm: port.arm,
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
