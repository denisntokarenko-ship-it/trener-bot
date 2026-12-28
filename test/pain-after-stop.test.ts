// Рішення Дениса 2026-12-28 (завдання 8.2d): (а) картка обмеження і (б) картка заміни після 🛑, (в) вага за два спокійні тренування,
// (ґ) недільний звіт. У кожного сценарію є історія вправ ДО болю. Екрани - літералами.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { runTool } from "../src/ai/tools";
import { prescribeSlot } from "../src/bot/prescribe";
import { blockingStop, calmLeft, type PainRow } from "../src/domain/pain";
import { halfwayStep } from "../src/domain/return-break";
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
  /** «Коротше»: у вправи один підхід. */
  cut?: number;
  /** Замість вправи зробили іншу (свіжу чи заміну). */
  other?: [exercise: number, instead: number];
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
  if (o.cut) await run("UPDATE workout_slots SET sets = 1 WHERE workout_id = ? AND exercise_id = ?", w, o.cut);
  if (o.other) await run("UPDATE workout_slots SET exercise_id = ?, fresh = 1 WHERE workout_id = ? AND exercise_id = ?", o.other[1], w, o.other[0]);
  for (const s of (await repo.getWorkoutDay(OWNER, (await repo.getActiveWorkout(OWNER))!))!.slots) {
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

describe("(в) повна вага після 🛑 - за два спокійні тренування", () => {
  const WEIGHT = "🩹 Після зупинки повертаємо вагу поступово, сьогодні вона ще не повна. Заболить - зупинись.";
  const REPS = "🩹 Після зупинки повертаємо повтори поступово, сьогодні їх ще менше. Заболить - зупинись.";
  const codeOf = (e: number): "A" | "B" => (e <= 5 ? "A" : "B");
  const next = async (e: number): Promise<[number, number]> => {
    const s = (await repo.getProgramDay(OWNER, codeOf(e)))!.slots.find((x) => x.exercise.id === e)!;
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    return [p.weightKg, p.targetReps];
  };
  const kg = async (e = 1) => (await next(e))[0];
  /** Стартова вага з анкети й одне спокійне тренування: далі 60 × 7. */
  const before = async (e = 1, start?: [number, number]) => {
    if (start) await repo.setStartWeight(OWNER, e, start[0], start[1], T0);
    await session({ code: codeOf(e), ...(start ? { reps: (x: number, t: number) => (x === e ? start[1] : t) } : {}) });
    return next(e);
  };
  const calm = (e = 1, o: SessionOpts = {}) => session({ code: codeOf(e), ...o });

  it.each([
    ["присідання 60 кг", 1, [60, 6], [45, 6], [50, 6], [60, 7]],
    ["жим лежачи 100 кг", 2, [100, 8], [80, 6], [90, 6], [100, 9]],
    ["гантелі 24 кг", 4, [24, 8], [18, 8], [20, 8], [24, 9]],
    ["гантелі 10 кг: проміжної за кроком 2 кг немає - ще раз легша", 4, [10, 8], [8, 8], [8, 8], [10, 9]],
    ["жим ногами 20 кг: проміжної за кроком 5 кг немає", 7, [20, 8], [15, 8], [15, 8], [20, 9]],
    ["тренажер 10 кг: легшої ваги немає - повтори", 9, [10, 11], [10, 9], [10, 10], [10, 12]],
    ["тренажер 5 кг: між повторами проміжної немає", 9, [5, 8], [5, 8], [5, 8], [5, 9]],
    ["власна вага: лише повтори", 10, [0, 11], [0, 9], [0, 10], [0, 12]],
  ] as [string, number, [number, number], [number, number], [number, number], [number, number]][])("%s", async (_name, e, start, eased, half, full) => {
    if (start[0] === 0) await session({ code: "B", reps: (x, t) => (x === e ? start[1] : t) });
    else await before(e, start);
    expect(await next(e)).toEqual(full);
    await stopOn(e, { code: codeOf(e) });
    expect(await next(e)).toEqual(eased);
    await calm(e);
    expect(await next(e)).toEqual(half);
    await calm(e);
    expect(await next(e)).toEqual(full); // рівно те, що було б без болю
  });

  it("після дискомфорту - один крок, як і було: 45, далі повна", async () => {
    expect(await before()).toEqual([60, 7]);
    await calm(1, { hurt: [[1, "mild"]] });
    expect(await next(1)).toEqual([45, 6]);
    expect((await repo.getPrescriptionHistory(OWNER, 1, 12, "skip")).halfway).toBeNull();
    await calm();
    expect(await next(1)).toEqual([60, 7]);
  });

  it.each(["mild", "sharp"] as const)("біль на проміжному кроці (%s): знову 45 і ще два спокійні", async (level) => {
    await before();
    await stopOn(1);
    await calm();
    expect(await kg()).toBe(50);
    await calm(1, { hurt: [[1, level]], stop: level === "sharp" });
    const path = [await kg()];
    for (let i = 0; i < 3; i++) {
      await calm();
      path.push(await kg());
    }
    expect(path.slice(0, 3)).toEqual([45, 50, 60]);
    expect(path[3]).toBe(60);
  });

  it("K1 🛑, далі дискомфорт, і лише тоді спокійні: 45 → 45 → 50 → 60", async () => {
    await before();
    await stopOn(1);
    const path = [await kg()];
    await calm(1, { hurt: [[1, "mild"]] });
    path.push(await kg());
    for (let i = 0; i < 2; i++) {
      await calm();
      path.push(await kg());
    }
    expect(path).toEqual([45, 45, 50, 60]);
  });

  it("K4 🛑 на присіданнях не змінює жиму: 50 × 8 лишається 50 × 8 на кожному кроці", async () => {
    await before(2, [50, 6]);
    await calm();
    expect(await next(2)).toEqual([50, 8]);
    await stopOn(1);
    expect([await kg(1), await next(2)]).toEqual([45, [50, 8]]);
    await calm(1, { skip: [2] });
    expect([await kg(1), await next(2)]).toEqual([50, [50, 8]]);
  });

  it("друга 🛑 на 45 і дискомфорт уже після повернення: перше - спочатку, друге - один крок", async () => {
    await before();
    await stopOn(1);
    await stopOn(1);
    await calm();
    expect(await kg()).toBe(50);
    await calm();
    expect(await kg()).toBe(60);
    await calm(1, { hurt: [[1, "mild"]] });
    expect(await kg()).toBe(45);
    await calm();
    expect(await kg()).toBe(60);
  });

  it("пропущена вправа й інша замість неї спокійним тренуванням не рахуються - на жодному кроці", async () => {
    await before();
    await stopOn(1);
    for (const o of [{ skip: [1] }, { other: [1, 11] as [number, number] }]) {
      await calm(1, o);
      expect(await kg()).toBe(45);
    }
    await calm();
    for (const o of [{ skip: [1] }, { other: [1, 11] as [number, number] }]) {
      await calm(1, o);
      expect(await kg()).toBe(50);
    }
    await calm();
    expect(await kg()).toBe(60);
  });

  it("кинуте, але зроблене без болю - спокійне; скорочене («Коротше») - теж", async () => {
    await before();
    await stopOn(1);
    await calm(1, { stop: true });
    expect(await kg()).toBe(50);
    await calm();
    expect(await kg()).toBe(60);
    await stopOn(1);
    await calm(1, { cut: 1 });
    expect(await kg()).toBe(50);
    await calm(1, { cut: 1 });
    expect(await kg()).toBeGreaterThanOrEqual(60);
  });

  it.each([
    ["55 замість 45: нижче за взяте не даємо, але й повної ще ні", [55], [55, 60]],
    ["60 замість 45: людина вже на повній - повернення закінчено", [60], [60]],
    ["30 замість 45: її вибір, далі звичайна прогресія від 30", [30], [30, 30]],
    ["45 і ще раз 45 замість 50: далі від 45", [45, 45], [45]],
    ["45, а тоді 60 замість 50: повна", [45, 60], [60]],
  ] as [string, number[], number[]][])("людина сама ставить вагу: %s", async (_name, took, then) => {
    await before();
    await stopOn(1);
    for (const w of took) await calm(1, { kg: (e, t) => (e === 1 ? w : t) });
    const path = [];
    for (let i = 0; i < then.length; i++) {
      path.push(await kg());
      await calm();
    }
    expect(path).toEqual(then);
  });

  it("власна вага: менше повторів, ніж просили, - її вибір, далі звичайна прогресія", async () => {
    await session({ code: "B", reps: (x, t) => (x === 10 ? 11 : t) });
    await stopOn(10, { code: "B" });
    expect(await next(10)).toEqual([0, 9]);
    await calm(10, { reps: (x, t) => (x === 10 ? 8 : t) });
    expect(await next(10)).toEqual([0, 9]);
    await calm(10);
    expect(await next(10)).toEqual([0, 10]);
  });

  it("не вийшло й на 45 - лишаємось на 45, без проміжної", async () => {
    await before();
    await stopOn(1);
    await calm(1, { reps: (e, t) => (e === 1 ? 4 : t) });
    expect(await next(1)).toEqual([45, 6]);
  });

  it("калібрування: рівня до болю немає - від узятої звичайною прогресією; боліло вже в першому тренуванні - рівнем стає вага з нього", async () => {
    await stopOn(1); // вагу 60 назвали в анкеті, вправи ще не робили
    expect(await next(1)).toEqual([45, 6]);
    await calm();
    expect(await next(1)).toEqual([45, 7]);
    await bot.fresh();
    await repo.setStartWeight(OWNER, 1, 60, 8, T0);
    await session({ hurt: [[1, "sharp"]], stop: true });
    const path = [await kg()];
    for (let i = 0; i < 2; i++) {
      await calm();
      path.push(await kg());
    }
    expect(path).toEqual([45, 50, 60]);
  });

  it("перерва посеред повернення: діє легше з двох; пояснення - одне", async () => {
    await before();
    await stopOn(1);
    await calm();
    bot.now += 30 * DAY;
    const s = (await repo.getProgramDay(OWNER, "A"))!.slots[0]!;
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    expect([p.weightKg, p.easedFrom?.weightKg, p.pain]).toEqual([45, 60, null]);
    bot.now -= 18 * DAY; // 15 днів: перерва дала б ті самі 50 - пояснює її рядок
    const q = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    expect([q.weightKg, q.easedFrom?.weightKg, q.pain]).toEqual([50, 60, null]);
    // Жим ногами 15 кг із кроком 5: перерва лишила б 15 і зняла повтори, після 🛑 легше - ще раз 10, і пояснює це рядок про зупинку.
    await bot.fresh();
    await before(7, [15, 10]);
    await stopOn(7, { code: "B" });
    await calm(7);
    bot.now += 9 * DAY;
    const leg = (await repo.getProgramDay(OWNER, "B"))!.slots.find((x) => x.exercise.id === 7)!;
    const r = await prescribeSlot(repo, OWNER, leg.exercise, leg, bot.now, true);
    expect([r.reason, r.weightKg, r.easedFrom, r.pain]).toEqual(["return", 10, null, { level: "sharp", lighter: true, back: "weight" }]);
  });

  it.each([
    ["після одного спокійного: далі звичайна прогресія від узятих 45, без стрибка до 60", 1, 45, [[45, 7], [45, 8]]],
    ["посеред: узяли 45 і 50 - від 50", 2, 50, [[50, 7], [50, 8]]],
  ] as [string, number, number, [number, number][]][])("позначку стер крон %s", async (_name, done, took, then) => {
    await before();
    const at = bot.now;
    await stopOn(1);
    // Вісім тижнів людина тренується без присідань (перерви немає), далі повертається до них.
    for (let i = 0; i < 6; i++) await calm(1, { skip: [1], days: 8 });
    for (let i = 0; i < done; i++) await calm();
    expect((await all<{ kg: number }>("SELECT weight_kg AS kg FROM workout_sets WHERE exercise_id = 1 ORDER BY id DESC LIMIT 1"))[0]!.kg).toBe(took);
    bot.now = at + 60 * DAY + 1;
    expect(await kg()).toBe(done === 1 ? 50 : 60); // доки позначка є
    expect(await repo.purgePain(OWNER, at + 1)).toBe(1);
    const path = [];
    for (let i = 0; i < then.length; i++) {
      path.push(await next(1));
      await calm();
    }
    expect(path).toEqual(then);
  });

  const lines = () => bot.view().text.split("\n");
  const open = async (e: number) => {
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, codeOf(e)))!.id, bot.now);
    await bot.say("/trening");
  };
  const quit = () => run("UPDATE workouts SET status = 'abandoned', finished_at = 1 WHERE status = 'active'");

  it("екран: на проміжному кроці - чому вага не повна, лише перед першим підходом; на 45 - чинний рядок; на 60 - нічого", async () => {
    await before();
    await stopOn(1);
    await open(1);
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>45 кг × 6</b>");
    expect(lines()).toContain("🩹 Минулого разу тут зупинились, починаємо легше. Не минуло - пропусти й покажись лікарю.");
    expect(lines()).not.toContain(WEIGHT);
    await quit();
    await calm();
    await open(1);
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>50 кг × 6</b>");
    expect(lines().filter((l) => l.startsWith("🩹"))).toEqual([WEIGHT]);
    expect(bot.view().text).not.toMatch(/коротко|вийшли всі|Вага та сама|Після перерви/);
    // Людина ставить повну сама - «ще не повна» вже неправда; меншу - правда.
    await bot.press("⚖️ Вага");
    await bot.say("60");
    expect([lines()[2], lines().filter((l) => l.startsWith("🩹"))]).toEqual(["Підхід 1/3 · ціль <b>60 кг × 6</b>", []]);
    await bot.press("⚖️ Вага");
    await bot.say("40");
    expect(lines()).toContain(WEIGHT);
    await bot.press("✅");
    expect(lines()).not.toContain(WEIGHT);
    await quit();
  });

  it("екран на повній вазі після двох спокійних - без жодного слова про зупинку", async () => {
    await before();
    await stopOn(1);
    await calm();
    await calm();
    await open(1);
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>60 кг × 7</b>");
    expect(bot.view().text).not.toContain("🩹");
  });

  it("екран вправи без легшої ваги - про повтори", async () => {
    await before(9, [10, 11]);
    await stopOn(9, { code: "B" });
    await calm(9);
    await open(9);
    for (let n = 0; n < 40 && !bot.view().text.includes("Жим від грудей"); n++) await bot.press("✅");
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>10 кг × 10</b>");
    expect(lines().filter((l) => l.startsWith("🩹"))).toEqual([REPS]);
  });

  it.each([["🛑", "🏁"], ["🩹 Дискомфорт", "🏁"]])("Е3 на проміжному кроці (%s): «щоб почати легше» - правда", async (level, finish) => {
    await before();
    await stopOn(1);
    await calm();
    await open(1);
    for (const b of ["⋯ Ще", "🩹 Болить", level, finish]) await bot.press(b);
    expect(lines().at(-1)).toBe("Памʼятатиму про це 60 днів, щоб почати легше.");
    bot.now += 2 * DAY;
    expect(await kg()).toBe(45);
  });

  it("ШІ бачить проміжну вагу з нейтральною причиною; правила росту - без обох перевірних", async () => {
    await before();
    await stopOn(1);
    await calm();
    const out = await runTool({ repo, userId: OWNER, tz: "Europe/Kyiv", now: bot.now }, "get_exercise_history", { exercise_id: 1 });
    expect((JSON.parse(out.content) as { next_prescription: unknown }).next_prescription).toEqual({ weight_kg: 50, reps: 6, reason: "deload" });
    await calm();
    const sessions = (await repo.getNoveltyState(OWNER))!.sessions as unknown as ReadonlyMap<number, readonly unknown[]>;
    expect([sessions.get(1)!.length, sessions.get(2)!.length]).toEqual([1, 3]);
  });

  it("calmLeft: скільки спокійних лишається", () => {
    const m = (at: number, level: Level = "sharp") => ({ at, level });
    expect(calmLeft([1, 2], [])).toEqual({ before: [0, 0], now: 0 });
    expect(calmLeft([], [m(1)])).toEqual({ before: [], now: 2 });
    expect(calmLeft([2, 4, 6, 8], [m(3)])).toEqual({ before: [0, 2, 1, 0], now: 0 });
    expect(calmLeft([2, 4], [m(3)]).now).toBe(1);
    expect(calmLeft([2, 4], [m(3, "mild")])).toEqual({ before: [0, 1], now: 0 });
    expect(calmLeft([4, 6], [m(2, "mild"), m(3)]).before).toEqual([2, 1]);
    expect(calmLeft([4, 6, 8], [m(3), m(5, "mild")])).toEqual({ before: [2, 2, 1], now: 0 });
    expect(calmLeft([4, 6, 8], [m(3), m(7, "mild")])).toEqual({ before: [2, 1, 1], now: 0 });
    expect(calmLeft([4], [m(3), m(5, "mild")]).now).toBe(2);
  });

  it("halfwayStep: повторів узято менше за найменші в програмі - нижче за них не опускаємось", () => {
    const ex = { weightStepKg: 0, minWeightKg: 0 };
    expect(halfwayStep({ weightKg: 0, targetReps: 5 }, { weightKg: 0, targetReps: 8 }, ex, { repMin: 8, repMax: 12 })).toEqual({ weightKg: 0, targetReps: 8 });
  });

  it("halfwayStep: для будь-яких ваг проміжна не нижча за взяте й не повна; узяли повну - кроку немає", () => {
    const slot = { repMin: 6, repMax: 10 };
    for (const step of [0, 1, 2, 2.5, 5, 10])
      for (let kg = step || 10; kg <= 200; kg += step || 10)
        for (const reps of [6, 7, 8, 10]) {
          const ex = { weightStepKg: step, minWeightKg: step };
          const top = { weightKg: kg, targetReps: reps };
          const below = (a: typeof top, b: typeof top) => a.weightKg < b.weightKg || (a.weightKg === b.weightKg && a.targetReps < b.targetReps);
          expect(halfwayStep(top, top, ex, slot)).toBeNull();
          for (const pct of [0.5, 0.8, 0.95]) {
            const taken = step === 0 ? { weightKg: kg, targetReps: Math.max(6, Math.floor(reps * pct)) } : { weightKg: Math.max(step, Math.floor((kg * pct) / step) * step), targetReps: 6 };
            const next = halfwayStep(taken, top, ex, slot);
            if (!below(taken, top)) continue;
            if (next === null) expect(taken.weightKg).toBe(kg);
            else expect([below(next, taken), below(next, top)]).toEqual([false, true]);
          }
        }
  });
});
