// P5.3 «Чому ця вправа?» (docs/spec/phase-5-why.md, розділ 4).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { CATALOG, seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { screenKeyboard, type ScreenModel } from "../src/bot/workout-view";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { WHY_UK, isWhyText } from "../src/domain/exercise-why";
import { OWNER, botInfo, env, fakeTelegram, outgoingProblems, resetDb, textUpdate, webhookRequest } from "./helpers";

const WHY_BTN = "❓ Чому ця вправа?";

describe("P5.3 тексти WHY_UK", () => {
  it("P5.3.1 ключі WHY_UK = slug каталогу (30), без зайвих і пропущених", () => {
    const slugs = CATALOG.map((e) => e.slug).sort();
    expect(slugs).toHaveLength(30);
    expect(Object.keys(WHY_UK).sort()).toEqual(slugs);
  });

  it.each(Object.entries(WHY_UK))("P5.3.2 %s: isWhyText, ≤ 200 символів, 1–2 речення", (_slug, text) => {
    expect(isWhyText(text)).toBe(true);
    expect([...text].length).toBeLessThanOrEqual(200);
  });

  it("P5.3.3 межі isWhyText: 200 — так; 201, три речення, перенос, порожній — ні", () => {
    const head = "Квадрицепси. ";
    const pad = (n: number) => head + "а".repeat(n - head.length - 1) + ".";
    expect([...pad(200)].length).toBe(200);
    expect(isWhyText(pad(200))).toBe(true);
    expect([...pad(201)].length).toBe(201);
    expect(isWhyText(pad(201))).toBe(false);
    expect(isWhyText("Сідниці. Стегна. Спина.")).toBe(false);
    expect(isWhyText("Сідниці й стегна. Базовий рух.")).toBe(true);
    expect(isWhyText("Сідниці й стегна.\nБазовий рух.")).toBe(false);
    expect(isWhyText("")).toBe(false);
    expect(isWhyText(" Сідниці.")).toBe(false);
    expect(isWhyText("Сідниці й стегна")).toBe(false);
    expect(isWhyText("Крок 1. Сідниці.")).toBe(false);
  });
});

// --- Бот ---

const repo = createRepo(createDb(env.DB));
let tg = fakeTelegram();
let updateId = 1;

interface Button {
  text: string;
  callback_data: string;
}

const send = (update: Update) => handleRequest(webhookRequest(update), env, telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => 1_760_000_000_000 }));
const say = (text: string) => send(textUpdate(updateId++, OWNER, text));
const tap = (data: string) =>
  send({
    update_id: updateId++,
    callback_query: {
      id: "cb" + updateId,
      from: { id: OWNER, is_bot: false, first_name: "Денис" },
      chat_instance: "ci",
      data,
      message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Денис" }, text: "екран" },
    },
  } as Update);

function view(): { text: string; buttons: Button[] } {
  const call = [...tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!;
  const markup = call.payload.reply_markup as { inline_keyboard: Button[][] } | undefined;
  return { text: String(call.payload.text), buttons: (markup?.inline_keyboard ?? []).flat() };
}
const press = async (prefix: string) => {
  const b = view().buttons.find((x) => x.text.startsWith(prefix));
  if (!b) throw new Error(`немає кнопки «${prefix}»: ${view().buttons.map((x) => x.text).join(" | ")}`);
  await tap(b.callback_data);
};
const whyData = () => view().buttons.find((b) => b.text === WHY_BTN)?.callback_data;

async function trening(): Promise<void> {
  await say("/trening");
  const skip = view().buttons.find((b) => (b.callback_data ?? "").startsWith("u:") && b.text.includes("Пропустити"));
  if (skip) await tap(skip.callback_data);
}

/** Проходить решту дня кнопкою [✅] і ставить оцінку 1 — тренування стає done. */
async function finishDay(): Promise<void> {
  for (let i = 0; i < 20 && !view().text.startsWith("✅ <b>Готово!</b>"); i++) await press("✅");
  await press("1");
}

/** Стан БД, який довідка не має змінювати. */
const dbState = async () => ({
  workouts: (await env.DB.prepare("SELECT * FROM workouts ORDER BY id").all()).results,
  sets: (await env.DB.prepare("SELECT * FROM workout_sets ORDER BY id").all()).results,
});

const callsSince = (from: number) => tg.calls.slice(from);
const edits = (from: number) => callsSince(from).filter((c) => c.method.startsWith("edit"));
const answersSince = (from: number) => callsSince(from).filter((c) => c.method === "answerCallbackQuery");

beforeEach(async () => {
  await resetDb();
  tg = fakeTelegram();
  updateId = 1;
  await repo.upsertUser(OWNER, "Денис", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
});

afterEach(() => {
  expect(outgoingProblems(tg.calls)).toEqual([]);
});

describe("P5.3.4 кнопка на екрані вправи", () => {
  it("калібрування (перша вправа дня A): кнопка в ряду з [💡 Техніка], h:<exercise_id>", async () => {
    await trening();
    expect(view().text).toContain("Калібрування");
    expect(whyData()).toBe("h:1");
    const call = [...tg.calls].reverse().find((c) => c.method === "editMessageText")!;
    const rows = (call.payload.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard;
    expect(rows.find((r) => r.some((b) => b.text === WHY_BTN))!.map((b) => b.text)).toEqual(["💡 Техніка", WHY_BTN]);
  });

  it("звичайний екран посеред тренування: вправа на екрані", async () => {
    await trening();
    for (let i = 0; i < 3; i++) await press("✅");
    expect(view().text).toContain("Жим лежачи");
    expect(whyData()).toBe("h:2");
  });

  it("екран заміни: h — вправа заміни, не слота", async () => {
    await trening();
    await finishDay(); // день A завершено; наступний — B
    await trening();
    for (let i = 0; i < 3; i++) await press("✅"); // слот 1 дня B
    expect(view().text).toContain("Жим ногами");
    expect(whyData()).toBe("h:7");
    await press("🔁");
    await press("Гоблет-присідання");
    expect(view().text).toContain("Гоблет-присідання");
    expect(whyData()).toBe("h:11");
  });

  it("вага тіла (без [⚖️ Вага]) і калібрування: кнопка є, h — вправа екрана, а не слот", async () => {
    const pullUp = (await repo.getExercise(13))!;
    const base: ScreenModel = {
      workoutId: 5, dayName: "Все тіло B", slotIndex: 2, slotCount: 5, programExerciseId: 77, sets: 3, exercise: pullUp,
      setNo: 1, weightKg: 0, reps: 6, calibration: false, easedFrom: null, last: [], reason: null, done: [], canSwap: true, showCues: false,
    };
    for (const m of [base, { ...base, calibration: true }]) {
      const all = screenKeyboard(m).inline_keyboard.flat() as Button[];
      expect(all.some((b) => b.text.startsWith("⚖️"))).toBe(false);
      expect(all.find((b) => b.text === WHY_BTN)?.callback_data).toBe("h:13");
    }
  });
});

describe("P5.3.5–7 натискання", () => {
  it("P5.3.5 h:2 на екрані жиму: нове повідомлення з коротким текстом зверху, одна відповідь, без edit*, БД без змін", async () => {
    await trening();
    for (let i = 0; i < 3; i++) await press("✅");
    expect(view().text).toContain("Жим лежачи");
    const before = await dbState();
    const from = tg.calls.length;
    await press(WHY_BTN);
    const a = answersSince(from);
    expect(a).toHaveLength(1);
    expect(view().text.split("\n")[1]).toBe(WHY_UK["barbell-bench-press"]);
    expect(edits(from)).toEqual([]);
    expect(callsSince(from).map((c) => c.method)).toEqual(["sendMessage", "answerCallbackQuery"]);
    expect(await dbState()).toEqual(before);
  });

  it("P5.3.6 h:999 → «Кнопка застаріла» без show_alert; h:abc і h: → те саме через flow; без edit* і записів", async () => {
    await trening();
    const before = await dbState();
    for (const d of ["h:999", "h:abc", "h:"]) {
      const from = tg.calls.length;
      await tap(d);
      const a = answersSince(from);
      expect(a, d).toHaveLength(1);
      expect(a[0]!.payload.text, d).toBe("Кнопка застаріла");
      expect(a[0]!.payload.show_alert, d).toBeUndefined();
      expect(edits(from), d).toEqual([]);
    }
    expect(await dbState()).toEqual(before);
  });

  it("P5.3.7 тренування done: стара кнопка h:2 — той самий текст, без edit*", async () => {
    await trening();
    for (let i = 0; i < 3; i++) await press("✅");
    const old = whyData()!;
    expect(old).toBe("h:2");
    await finishDay();
    expect((await env.DB.prepare("SELECT status FROM workouts").first<{ status: string }>())?.status).toBe("done");
    const before = await dbState();
    const from = tg.calls.length;
    await tap(old);
    const a = answersSince(from);
    expect(a).toHaveLength(1);
    expect(view().text.split("\n")[1]).toBe(WHY_UK["barbell-bench-press"]);
    expect(edits(from)).toEqual([]);
    expect(await dbState()).toEqual(before);
  });
});
