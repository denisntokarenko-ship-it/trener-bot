// Знімок тренування (7.3a): потік /trening однаковий зі знімком, без нього (старий код, відкрите під час деплою) і зі
// знімком лише частини слотів — ті самі виклики Telegram, ті самі рядки workout_sets (P7.2.6, P7.2.8).
import { beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { OWNER, botInfo, env, fakeTelegram, resetDb, textUpdate, webhookRequest } from "./helpers";

const repo = createRepo(createDb(env.DB));
const T0 = 1_760_000_000_000;
const MIN = 60_000;
let nowMs = T0;
let tg = fakeTelegram();
let updateId = 1;

interface Button {
  text: string;
  callback_data?: string;
}

async function send(update: Update): Promise<void> {
  await handleRequest(webhookRequest(update), env, telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => nowMs }));
}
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
const dataOf = (prefix: string): string => {
  const b = view().buttons.find((x) => x.text.includes(prefix));
  if (!b?.callback_data) throw new Error(`немає кнопки «${prefix}»:\n${view().text}`);
  return b.callback_data;
};
const press = async (prefix: string) => {
  nowMs += MIN;
  await tap(dataOf(prefix));
};

async function fresh(): Promise<void> {
  await resetDb();
  tg = fakeTelegram();
  nowMs = T0;
  updateId = 1;
  await repo.upsertUser(OWNER, "Денис", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
}

/** Два дні програми з усіма діями екрана вправи; `prepare` — що зробити зі знімком одразу після старту. */
async function play(prepare: () => Promise<unknown>): Promise<{ calls: unknown[]; sets: unknown[] }> {
  await fresh();
  for (let workout = 0; workout < 3; workout++) {
    await say("/trening");
    await prepare();
    await press("Пропустити"); // розминка
    await press("✅");
    const stale = dataOf("✅");
    await press("+1");
    await press("✅");
    await tap(stale); // уже записаний підхід
    await press("⚖️ Вага");
    await say("45");
    await press("✅");
    await press("🔁 Замінити");
    await tap(view().buttons.find((b) => b.callback_data?.startsWith("y:"))!.callback_data!);
    await press("Техніка");
    await press("−1");
    await press("✅");
    const skip = dataOf("⏭");
    await press("⏭");
    await tap(skip); // повтор пропуску
    await say("/trening"); // той самий екран новим повідомленням
    for (let i = 0; i < 30 && !view().text.startsWith("✅ <b>Готово!</b>"); i++) await press("✅");
    const rate = view().buttons[2]!.callback_data!;
    if (workout === 2) nowMs += 5 * 60 * MIN; // оцінку забуто: закриється за часом
    if (workout === 2) await say("/trening");
    await tap(rate);
    await tap(rate); // повторна оцінка
    nowMs += 48 * 60 * MIN;
  }
  await say("/prohrama");
  await say("/progres");
  await press("Останні тренування");
  const sets = (await env.DB.prepare("SELECT * FROM workout_sets ORDER BY id").all()).results;
  return { calls: tg.calls.map((c) => ({ method: c.method, payload: c.payload })), sets };
}

describe("знімок не міняє потоку /trening", () => {
  const whole = () => play(async () => undefined);
  const rows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM workout_slots").first<{ n: number }>())!.n;

  it("P7.2.6, P7.2.8 без знімка й зі знімком трьох слотів із п'яти — ті самі повідомлення й підходи", async () => {
    const full = await whole();
    expect(await rows()).toBe(15); // три тренування по п'ять слотів
    expect(full.calls.length).toBeGreaterThan(150);
    expect(full.sets).toHaveLength(43);
    const none = await play(() => env.DB.prepare("DELETE FROM workout_slots").run());
    expect(await rows()).toBe(0);
    expect(none).toEqual(full);
    const part = await play(() => env.DB.prepare("DELETE FROM workout_slots WHERE position IN (2, 4)").run());
    expect(await rows()).toBe(9);
    expect(part).toEqual(full);
  }, 30_000);
});

describe("P7.2.7 кнопка пише лише в поточний слот", () => {
  beforeEach(async () => {
    await fresh();
    await say("/trening");
    await press("Пропустити");
  });
  const setCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM workout_sets").first<{ n: number }>())!.n;
  const answer = () => [...tg.calls].reverse().find((c) => c.method === "answerCallbackQuery")!.payload.text;
  /** Перша вправа дня йде в кінець: кнопки на екрані лишились від неї. */
  const moveFirstLast = async () => {
    const w = (await repo.getActiveWorkout(OWNER))!;
    const p = (from: number, to: number) => env.DB.prepare("UPDATE workout_slots SET position = ? WHERE workout_id = ? AND position = ?").bind(to, w.id, from);
    await env.DB.batch([p(1, 9), p(5, 1), p(9, 5)]);
  };

  it.each(["✅", "⏭", "+1", "⚖️ Вага", "🔁 Замінити", "Техніка"])("після перестановки стара кнопка «%s» нічого не пише й показує поточну вправу", async (name) => {
    const before = await setCount();
    const old = view().text;
    const data = dataOf(name);
    await moveFirstLast();
    await tap(data);
    expect(await setCount()).toBe(before);
    expect(answer()).toBe("Кнопка застаріла");
    expect(view().text).toContain("вправа 1/5");
    expect(view().text).not.toBe(old);
    expect((await repo.getActiveWorkout(OWNER))!.awaitInput).toBe(null);
  });

  it("повтор ✅ і ⏭ уже закритого слота — «Записано», інші повтори — поточний екран", async () => {
    await press("✅");
    await press("✅");
    const last = dataOf("✅");
    await press("✅"); // слот закрито, на екрані друга вправа
    const other = last.split(":");
    other[5] = String(Number(other[5]) + 1);
    const before = await setCount();
    await tap(last);
    expect(answer()).toBe("Записано");
    await tap(other.join(":"));
    expect(answer()).toBe("Кнопка застаріла — показую поточний підхід");
    const skip = dataOf("⏭");
    await press("⏭");
    const after = await setCount();
    await tap(skip);
    expect(answer()).toBe("Записано");
    expect([before, await setCount()]).toEqual([3, after]);
    expect(view().text).toContain("вправа 3/5");
  });

  it("P7.2.12 повторна оцінка після нового плану — підсумок за днем самого тренування", async () => {
    for (let i = 0; i < 30 && !view().text.startsWith("✅ <b>Готово!</b>"); i++) await press("✅");
    const rate = view().buttons[2]!.callback_data!;
    await tap(rate);
    const summary = view().text;
    expect(summary).toContain("Все тіло A");
    await env.DB.prepare("UPDATE programs SET active = 0").run();
    const pid = (await env.DB.prepare("INSERT INTO programs (user_id, name, active, created_at) VALUES (?, 'Нова', 1, 0)").bind(OWNER).run()).meta.last_row_id;
    await env.DB.prepare("INSERT INTO program_days (program_id, code, position, title) VALUES (?, 'A', 1, 'Верх')").bind(pid).run();
    await tap(rate);
    expect(answer()).toBe("Оцінку вже записано");
    expect(view().text.split("\n").slice(0, 3)).toEqual(summary.split("\n").slice(0, 3));
  });

  it("вибрана заміна не поточного слота (y) — теж", async () => {
    await press("🔁 Замінити");
    const y = view().buttons.find((b) => b.callback_data?.startsWith("y:"))!.callback_data!;
    await moveFirstLast();
    await tap(y);
    expect(answer()).toBe("Кнопка застаріла");
  });

  it("вага текстом для не поточного слота не змінює екрана поточної вправи", async () => {
    await press("⚖️ Вага");
    await moveFirstLast();
    await say("45");
    const w = (await repo.getActiveWorkout(OWNER))!;
    expect(w.awaitInput).toBe(null);
    const first = (await repo.getWorkoutDay(OWNER, w))!.slots[0]!;
    expect(view().text).toContain(first.exercise.nameUk);
  });
});
