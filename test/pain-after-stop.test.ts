// Рішення Дениса 2026-12-28 (завдання 8.2d): (а) картка обмеження і (б) картка заміни після 🛑, (в) вага за два спокійні тренування,
// (ґ) недільний звіт. У кожного сценарію є історія вправ ДО болю. Екрани - літералами.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { prescribeSlot } from "../src/bot/prescribe";
import { blockingStop, type PainRow } from "../src/domain/pain";
import { DAY, T0, createFlowBot } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";

type Level = "mild" | "sharp";
const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const sent = () => bot.tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
const buttons = () => bot.view().buttons.map((b) => b.text);
const advice = (name: string) => `🩹 «${name}»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.`;

interface SessionOpts {
  code?: "A" | "B";
  hurt?: [exercise: number, level: Level][];
  skip?: number[];
  /** Що людина взяла насправді; типово - як призначено. */
  kg?: (exercise: number, target: number) => number;
  reps?: (exercise: number, target: number) => number;
  /** Оцінку поставлено кнопкою. */
  tap?: boolean;
  /** Кинуте, а не готове. */
  stop?: boolean;
  days?: number;
}
/** Тренування повз екрани, підходи - як призначив бот; повертає надіслане після оцінки. */
async function session(o: SessionOpts = {}): Promise<string[]> {
  const day = (await repo.getProgramDay(OWNER, o.code ?? "A"))!;
  const w = (await repo.startWorkout(OWNER, day.id, bot.now))!.workout.id;
  for (const s of day.slots) {
    const e = s.exercise.id;
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    const skipped = o.skip?.includes(e) ?? false;
    const kg = o.kg?.(e, p.weightKg) ?? p.weightKg;
    const reps = o.reps?.(e, p.targetReps) ?? p.targetReps;
    for (let n = 1; n <= s.sets; n++)
      await repo.upsertSet(OWNER, { workoutId: w, programExerciseId: s.id, exerciseId: e, setNo: n, weightKg: skipped ? null : kg, reps: skipped ? null : reps, prescribedWeightKg: p.weightKg, prescribedReps: p.targetReps, skipped });
  }
  for (const [exerciseId, level] of o.hurt ?? []) await repo.recordPain(OWNER, w, { exerciseId, level, setsDone: 1, lighterKg: null }, bot.now);
  bot.tg.calls.length = 0;
  if (o.stop) await repo.stopWorkout(OWNER, w, bot.now);
  else if (o.tap) await bot.tap(`f:${w}:3`);
  else await repo.finishWorkout(OWNER, w, 3, bot.now);
  bot.now += (o.days ?? 3) * DAY;
  return sent();
}
/** 🛑 посеред тренування; `open` - [🏁] ще не натиснули. */
async function stopOn(exerciseId: number, o: { code?: "A" | "B"; open?: boolean } = {}): Promise<void> {
  const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, o.code ?? "A"))!.id, bot.now))!.workout.id;
  await repo.recordPain(OWNER, w, { exerciseId, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
  if (!o.open) await repo.stopWorkout(OWNER, w, bot.now);
  bot.now += DAY;
}
/** Дні A і B спокійно: у кожної вправи є історія до болю. */
const history = async () => {
  await session();
  await session({ code: "B" });
};

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
  for (const e of [1, 2, 4, 6, 7, 9]) await repo.setStartWeight(OWNER, e, 60, 8, T0);
  await repo.upsertProfile(OWNER, { goal: "muscle", level: "novice", daysPerWeek: 3, sessionMin: 60, place: "gym" }, T0);
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls).filter((x) => !/^кнопка довша за 24 символи: (🔁 )?\p{Lu}/u.test(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("blockingStop: яка 🛑 замінює картку порадою", () => {
  const now = 100 * DAY;
  const row = (o: Partial<PainRow>): PainRow => ({ exerciseId: 1, workoutId: 1, at: 0, createdAt: now - DAY, level: "sharp", open: false, stress: ["knee"], ...o });
  it.each([
    ["закрита, інша зона", {}, false],
    ["закрита, та сама зона", { stress: ["back", "shoulder"] }, true],
    ["незакрита, інша зона", { open: true }, true],
    ["незакрита, без навантаження", { open: true, stress: [] }, true],
    ["закрита, без навантаження", { stress: [] }, false],
    ["закрита, навантаження невідоме", { stress: null }, true],
    ["незакритий дискомфорт у тій самій зоні", { level: "mild", open: true, stress: ["shoulder"] }, false],
    ["незакрита, рівно 60 днів тому", { open: true, createdAt: now - 60 * DAY }, true],
    ["незакрита, давніша за 60 днів", { open: true, createdAt: now - 60 * DAY - 1 }, false],
  ] as [string, Partial<PainRow>, boolean][])("%s", (_name, o, blocks) => {
    expect(blockingStop([row(o)], ["shoulder"], now) !== null).toBe(blocks);
  });
  it("зона картки невідома - будь-яка 🛑; кілька - найсвіжіша з тих, що заважають", () => {
    expect(blockingStop([row({})], null, now)?.exerciseId).toBe(1);
    const rows = [row({ exerciseId: 2, open: true, createdAt: now - 3 * DAY }), row({ exerciseId: 3, open: true, createdAt: now - 2 * DAY }), row({ exerciseId: 4 })];
    expect(blockingStop(rows, ["wrist"], now)?.exerciseId).toBe(3);
  });
});

describe("(а) картка обмеження після 🛑", () => {
  const LIMIT =
    "🩹 За 60 днів неприємно було у вправах «Жим лежачи» і «Жим гантелей сидячи», обидві навантажують плечі. Додати обмеження й підібрати план без таких вправ? Спершу покажу план.\nБолить і поза залом - покажись лікарю.";
  const shoulders: [number, Level][] = [[2, "mild"], [4, "mild"]];
  const limits = async () => (await repo.getProfile(OWNER))?.limits ?? "";
  const cards = (texts: string[]) => texts.filter((t) => t.startsWith("🩹"));

  it("🛑 на присіданнях закрито, болять плечі - картка обмеження дослівно; кнопка додає його", async () => {
    await history();
    await stopOn(1);
    expect(cards(await session({ hurt: shoulders, tap: true }))).toEqual([LIMIT]); // те саме тренування й закрило 🛑
    expect(buttons()).toEqual(["Додати й показати план", "Лишити як є"]);
    await bot.press("Додати й показати план");
    expect(await limits()).toBe("shoulder");
  });

  it("🛑 на присіданнях не закрито (їх пропускають) - порада про лікаря без кнопок", async () => {
    await history();
    await stopOn(1);
    expect(cards(await session({ hurt: shoulders, skip: [1], tap: true }))).toEqual([advice("Присідання зі штангою")]);
    expect(buttons()).toEqual([]);
  });

  it("🛑 закрито, але вона на ту саму зону - порада про лікаря", async () => {
    await history();
    await stopOn(9, { code: "B" });
    await session({ code: "B" });
    expect(cards(await session({ hurt: shoulders, tap: true }))).toEqual([advice("Жим від грудей у тренажері")]);
  });

  it("що навантажує вправа з 🛑, невідомо - порада, хоч її й закрито", async () => {
    await run("UPDATE exercises SET stress = NULL WHERE id = 7");
    await history();
    await stopOn(7, { code: "B" });
    await session({ code: "B" });
    expect(cards(await session({ hurt: shoulders, tap: true }))).toEqual([advice("Жим ногами")]);
  });

  it.each([
    ["закрита на коліна - обмеження додано", 1, false, true, "shoulder", []],
    ["незакрита на коліна - порада", 1, false, false, "", ["Присідання зі штангою"]],
    ["закрита на плечі - порада", 2, false, true, "", ["Жим лежачи"]],
    ["тренування з 🛑 ще відкрите - порада", 1, true, false, "", ["Присідання зі штангою"]],
  ] as [string, number, boolean, boolean, string, string[]][])("🛑 після показу картки, далі [Додати й показати план]: %s", async (_name, exercise, open, calm, saved, names) => {
    await history();
    await session({ hurt: shoulders, tap: true });
    const yes = bot.dataOf("Додати й показати план");
    await stopOn(exercise, { open });
    if (calm) await session();
    bot.tg.calls.length = 0;
    await bot.tap(yes);
    expect(await limits()).toBe(saved);
    expect(cards(sent())).toEqual(names.map(advice));
  });
});
