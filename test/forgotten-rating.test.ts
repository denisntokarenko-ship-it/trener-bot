import { beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { summaryText } from "../src/bot/texts";
import { createDb } from "../src/db/client";
import { createRepo, type ProgramDay } from "../src/db/repo";
import { OWNER, botInfo, env, fakeTelegram, resetDb, textUpdate, webhookRequest } from "./helpers";

const repo = createRepo(createDb(env.DB));
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 21, 16, 0); // Пн 21.12.2026, 18:00 у Києві
let nowMs = T0;
let tg = fakeTelegram();
let updateId = 1;

async function send(update: Update): Promise<void> {
  const handler = telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => nowMs });
  await handleRequest(webhookRequest(update), env, handler);
}
const trening = () => send(textUpdate(updateId++, OWNER, "/trening"));
const tap = (data: string) =>
  send({
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from: { id: OWNER, is_bot: false, first_name: "Т" },
      chat_instance: "ci",
      data,
      message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Т" }, text: "екран" },
    },
  } as Update);

const lastText = (): string => String([...tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!.payload.text);
const lastAnswer = () => [...tg.calls].reverse().find((c) => c.method === "answerCallbackQuery")?.payload.text as string | undefined;
const keyboard = () => ([...tg.calls].reverse().find((c) => c.method === "sendMessage")!.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
const workouts = async () => (await env.DB.prepare("SELECT id, status, effort FROM workouts ORDER BY id").all<{ id: number; status: string; effort: number | null }>()).results;

/** Тренування дня: `leave` підходів останнього слота не записано; `skipped` — усе пропущено. */
async function play(code: string, startedAt: number, o: { leave?: number; skipped?: boolean; skipFirst?: boolean } = {}): Promise<number> {
  const day = (await repo.getProgramDay(OWNER, code)) as ProgramDay;
  const { workout } = (await repo.startWorkout(OWNER, day.id, startedAt))!;
  for (const [i, slot] of day.slots.entries()) {
    const n = slot.sets - (i === day.slots.length - 1 ? (o.leave ?? 0) : 0);
    for (let setNo = 1; setNo <= n; setNo++) {
      const skipped = o.skipped || (o.skipFirst === true && i === 0);
      const v = skipped ? null : 20;
      await repo.upsertSet(OWNER, { workoutId: workout.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo, weightKg: v, reps: skipped ? null : 8, prescribedWeightKg: 20, prescribedReps: 8, skipped });
    }
  }
  return workout.id;
}

beforeEach(async () => {
  await resetDb();
  await repo.upsertUser(OWNER, "Т", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
  nowMs = T0;
  tg = fakeTelegram();
});

describe("забута оцінка: тренування пройдено до кінця, оцінки немає", () => {
  it("/trening → екран оцінки з днем і датою, нового тренування не створено", async () => {
    const id = await play("A", T0);
    nowMs = T0 + 48 * H;
    await trening();
    expect(await workouts()).toEqual([{ id, status: "abandoned", effort: null }]);
    expect(lastText()).toBe("Минуле тренування записано повністю, лишилась тільки оцінка:\n🏋️ <b>Все тіло A</b> · 21.12\n\nНаскільки було важко?\n<i>1 — легко, 3 — лишалось 1–2 повтори в запасі, 5 — на межі.</i>");
  });

  it("оцінка → done, підсумок без тривалості; наступний /trening — день B", async () => {
    const id = await play("A", T0);
    nowMs = T0 + 48 * H;
    await trening();
    expect(keyboard().map((b) => b.text)).toEqual(["1", "2", "3", "4", "5"]);
    await tap(keyboard()[2]!.callback_data);
    expect(await workouts()).toEqual([{ id, status: "done", effort: 3 }]);
    expect(lastText()).toContain("🏋️ <b>Все тіло A</b>\n");
    expect(lastText()).not.toContain(" хв");
    expect(lastText()).toContain("Наступне тренування: <b>Все тіло B (ноги, спина, груди)</b> — /trening");
    expect(lastAnswer()).toBeUndefined();
    await trening();
    expect((await workouts()).map((w) => w.status)).toEqual(["done", "active"]);
    expect((await repo.getActiveWorkout(OWNER))?.dayCode).toBe("B");
  });

  it("стара кнопка оцінки після закриття кроном діє; друге натискання оцінки не міняє", async () => {
    const id = await play("A", T0);
    nowMs = T0 + 5 * H;
    await repo.abandonStale(OWNER, nowMs);
    await tap(`f:${id}:4`);
    await tap(`f:${id}:1`);
    expect(lastAnswer()).toBe("Оцінку вже записано");
    expect(await workouts()).toEqual([{ id, status: "done", effort: 4 }]);
  });

  it("звіт тижня рахує його за датою початку, а не оцінки", async () => {
    const id = await play("A", T0);
    await repo.abandonStale(OWNER, T0 + 5 * H);
    expect((await repo.getWeekStats(OWNER, T0 - H, T0 + H)).workouts).toBe(0);
    await repo.finishWorkout(OWNER, id, 3, T0 + 48 * H);
    expect((await repo.getWeekStats(OWNER, T0 - H, T0 + H)).workouts).toBe(1);
  });
});

describe("межі правила", () => {
  it("частину пропущено, решту зроблено — пройдене до кінця", async () => {
    const id = await play("A", T0, { skipFirst: true });
    await repo.abandonStale(OWNER, T0 + 5 * H);
    expect((await repo.getUnratedWorkout(OWNER))?.id).toBe(id);
    expect((await repo.getLastDoneWorkout(OWNER))?.id).toBe(id);
  });

  it("новіше тренування іншої людини не заважає оцінити", async () => {
    const id = await play("A", T0);
    await repo.abandonStale(OWNER, T0 + 5 * H);
    await repo.upsertUser(OWNER + 1, "Інша", 0);
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    await env.DB.prepare("INSERT INTO workouts (user_id, program_day_id, status, started_at) VALUES (?, ?, 'active', ?)").bind(OWNER + 1, day.id, T0 + 6 * H).run();
    expect((await repo.getUnratedWorkout(OWNER))?.id).toBe(id);
  });

  it("дата — у поясі людини", async () => {
    await play("A", Date.UTC(2026, 11, 21, 22, 30)); // 22.12, 00:30 у Києві
    nowMs = T0 + 48 * H;
    await trening();
    expect(lastText()).toContain("· 22.12");
  });

  it("того ж дня нагадування не потрібне: тренування вже було; недороблене — потрібне", async () => {
    await play("A", T0);
    await repo.abandonStale(OWNER, T0 + 5 * H);
    expect(await repo.hasWorkoutBetween(OWNER, T0 - H, T0 + H)).toBe(true);
    await play("B", T0 + 24 * H, { leave: 1 });
    await repo.abandonStale(OWNER, T0 + 29 * H);
    expect(await repo.hasWorkoutBetween(OWNER, T0 + 23 * H, T0 + 25 * H)).toBe(false);
  });
});

describe("чинне не змінено", () => {
  it("бракує одного підходу → abandoned, той самий день, без екрана оцінки", async () => {
    const id = await play("A", T0, { leave: 1 });
    nowMs = T0 + 5 * H;
    await trening();
    expect((await workouts()).map((w) => w.status)).toEqual(["abandoned", "active"]);
    expect((await repo.getActiveWorkout(OWNER))?.dayCode).toBe("A");
    await tap(`f:${id}:3`);
    expect((await workouts())[0]).toEqual({ id, status: "abandoned", effort: null });
  });

  it("усе пропущено → це не тренування: день той самий", async () => {
    await play("A", T0, { skipped: true });
    nowMs = T0 + 5 * H;
    await trening();
    expect((await repo.getActiveWorkout(OWNER))?.dayCode).toBe("A");
  });

  it("є новіше тренування → старе вже не оцінити, але день воно зсуває", async () => {
    const id = await play("A", T0);
    await repo.abandonStale(OWNER, T0 + 5 * H);
    await play("B", T0 + 24 * H, { leave: 1 });
    await repo.abandonStale(OWNER, T0 + 29 * H);
    expect(await repo.getUnratedWorkout(OWNER)).toBeNull();
    expect(await repo.finishWorkout(OWNER, id, 3, T0 + 30 * H)).toBe(false);
    expect((await repo.getLastDoneWorkout(OWNER))?.id).toBe(id);
  });

  it("нова програма → старе не питаємо; чуже не оцінити", async () => {
    const id = await play("A", T0);
    await repo.abandonStale(OWNER, T0 + 5 * H);
    await repo.upsertUser(OWNER + 1, "Інша", 0);
    expect(await repo.getUnratedWorkout(OWNER + 1)).toBeNull();
    expect(await repo.finishWorkout(OWNER + 1, id, 3, T0 + 6 * H)).toBe(false);
    await env.DB.prepare("UPDATE programs SET active = 0 WHERE user_id = ?").bind(OWNER).run();
    expect(await repo.getUnratedWorkout(OWNER)).toBeNull();
    expect(await repo.finishWorkout(OWNER, id, 3, T0 + 6 * H)).toBe(false);
  });

  it("звичайний підсумок: тривалість є, підказки /trening немає", () => {
    const t = summaryText({ dayName: "A", minutes: 52, setsTotal: 1, setsDone: 1, setsSkipped: 0, volumeKg: 1, effort: 3, records: [], nextDayName: "B" });
    expect(t).toContain("<b>A</b> · 52 хв");
    expect(t).toMatch(/Наступне тренування: <b>B<\/b>$/);
  });
});
