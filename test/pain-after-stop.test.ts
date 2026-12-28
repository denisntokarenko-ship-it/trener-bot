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
const all = async <T = Record<string, unknown>>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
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

describe("(б) картка заміни після 🛑", () => {
  const SWAP = "🩹 «Присідання зі штангою»: неприємно вже не вперше за 60 днів. Замінити в програмі на «Гоблет-присідання»? Вона менше навантажує спину.\nБолить і поза залом - покажись лікарю.";
  const cards = (texts: string[]) => texts.filter((t) => t.startsWith("🩹"));
  const slot = async (id: number) => (await all<{ e: number }>("SELECT exercise_id AS e FROM program_exercises WHERE id = ?", id))[0]!.e;
  const offers = async () => (await all<{ s: string }>("SELECT status AS s FROM novelty_offers")).map((r) => r.s);
  /** Присідання [коліна, спина] болять удруге; оцінка кнопкою. */
  const again = (o: SessionOpts = {}) => session({ hurt: [[1, "mild"]], tap: true, ...o });

  it.each([
    ["закрита 🛑 на плечі - картка заміни", 9, true, undefined, [SWAP]],
    ["незакрита 🛑 на плечі - порада", 9, false, undefined, [advice("Жим від грудей у тренажері")]],
    ["закрита 🛑 на коліна (жим ногами) - порада, а не інша вправа на коліна", 7, true, undefined, [advice("Жим ногами")]],
    ["закрита 🛑, навантаження вправи з нею невідоме - порада", 9, true, 9, [advice("Жим від грудей у тренажері")]],
    ["закрита 🛑, навантаження самих присідань невідоме - порада", 9, true, 1, [advice("Жим від грудей у тренажері")]],
  ] as [string, number, boolean, number | undefined, string[]][])("показ: %s", async (_name, stopped, closed, unknown, expected) => {
    await history();
    await session({ hurt: [[1, "mild"]] });
    await stopOn(stopped, { code: "B" });
    if (closed) await session({ code: "B" });
    if (unknown) await run("UPDATE exercises SET stress = NULL WHERE id = ?", unknown);
    expect(cards(await again())).toEqual(expected);
    expect(await offers()).toEqual(expected[0] === SWAP ? ["pending"] : []);
    expect(await slot(1)).toBe(1);
  });

  it("🛑 на самій вправі закрито, навантаження в каталозі порожнє - однаково порада", async () => {
    await run("UPDATE exercises SET stress = '' WHERE id = 3");
    await history();
    await stopOn(3);
    await session();
    expect(cards(await session({ hurt: [[3, "mild"]], tap: true }))).toEqual([advice("Тяга верхнього блока")]);
  });

  it("болять удруге дві вправи, заміну однієї 🛑 спиняє, іншої - ні: порада йде першою, хай та й старіша", async () => {
    await history();
    await stopOn(2); // жим лежачи [плечі]; далі його роблять спокійно
    await session({ hurt: [[1, "mild"]] });
    await session({ hurt: [[2, "mild"]], stop: true, days: 1 });
    expect(cards(await again())).toEqual([advice("Жим лежачи")]);
    // Контроль: без болю в жимі та сама закрита 🛑 на плечі присідань не спиняє.
    await bot.fresh();
    await history();
    await stopOn(2);
    await session({ hurt: [[1, "mild"]] });
    expect(cards(await again())).toEqual([SWAP]);
  });

  it.each([
    ["незакрита на плечі - порада", 2, false, false, ["Жим лежачи"]],
    ["закрита на плечі - заміна йде", 2, false, true, []],
    ["закрита на коліна - порада", 7, false, true, ["Жим ногами"]],
    ["тренування з 🛑 ще відкрите - порада", 2, true, false, ["Жим лежачи"]],
  ] as [string, number, boolean, boolean, string[]][])("🛑 після показу картки, далі [✅ Замінити]: %s", async (_name, exercise, open, calm, names) => {
    await history();
    await session({ hurt: [[1, "mild"]] });
    await again();
    const yes = bot.dataOf("✅ Замінити");
    const code = exercise === 7 ? "B" : "A";
    await stopOn(exercise, { code, open });
    if (calm) await session({ code });
    bot.tg.calls.length = 0;
    await bot.tap(yes);
    const stopped = names.length > 0;
    expect(sent()).toEqual(names.map((n) => `${advice(n)}\nПрограму поки не міняю.`));
    expect(await slot(1)).toBe(stopped ? 1 : 11);
    expect(await offers()).toEqual([stopped ? "expired" : "a"]);
    if (!stopped) return;
    expect(bot.tg.calls.filter((c) => c.method === "editMessageReplyMarkup")).toHaveLength(1);
    // Удруге - вже неактуально, без другої поради.
    await bot.tap(yes);
    expect([bot.answer(), sent().length, await slot(1)]).toEqual(["Ця пропозиція вже неактуальна", 1, 1]);
  });

  it("навантаження присідань стало невідомим - [✅ Замінити] після закритої 🛑 на плечі дає пораду", async () => {
    await history();
    await session({ hurt: [[1, "mild"]] });
    await again();
    const yes = bot.dataOf("✅ Замінити");
    await stopOn(2);
    await session();
    await run("UPDATE exercises SET stress = NULL WHERE id = 1");
    await bot.tap(yes);
    expect(await slot(1)).toBe(1);
  });

  it("[Лишити як є] після 🛑 - звичайна відповідь, без поради", async () => {
    await history();
    await session({ hurt: [[1, "mild"]] });
    await again();
    const no = bot.dataOf("Лишити як є");
    await stopOn(2);
    bot.tg.calls.length = 0;
    await bot.tap(no);
    expect([sent(), bot.view().text, await offers()]).toEqual([[], "👌 Лишаємо як є.", ["keep"]]);
  });
});
