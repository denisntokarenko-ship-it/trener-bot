// Розігрів перед важкою вправою (8.1): критерії P8.1 з docs/spec/phase-8-warmup.md. Очікуване — літералами.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOG } from "../scripts/seed-core";
import { screenText } from "../src/bot/workout-view";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { rampSets } from "../src/domain/warmup";
import { T0, createFlowBot } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot();
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();

const item = (slug: string) => CATALOG.find((e) => e.slug === slug)!;
const of = (slug: string) => ({ kind: item(slug).kind, equipment: item(slug).equipment, weightStepKg: item(slug).stepKg, minWeightKg: item(slug).minKg });
const ramp = (slug: string, weightKg: number): string => rampSets(weightKg, of(slug)).map((s) => `${s.weightKg} × ${s.reps}`).join(", ");
/** Рядок розігріву на екрані; немає — null. */
const line = (): string | null => /<i>(Розігрів, без запису: [^<]*)<\/i>/.exec(bot.view().text)?.[1] ?? null;
const title = () => bot.view().text.split("\n")[1];

beforeEach(async () => {
  await bot.fresh();
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls)).toEqual([]);
});

const startWeight = (slug: string, kg: number) => repo.setStartWeight(OWNER, item(slug).id, kg, 8, T0);
/** Відкриває тренування дня напряму й показує поточний екран (без загальної розминки). */
async function open(code: "A" | "B"): Promise<void> {
  await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, code))!.id, bot.now);
  await bot.say("/trening");
}
/** Ставить вправу в слот програми (id слота: день A — 1..5, день B — 6..10). */
const put = (slot: number, slug: string) => run("UPDATE program_exercises SET exercise_id = ? WHERE id = ?", item(slug).id, slot);

describe("сходинки", () => {
  it.each([
    ["barbell-squat", 20, ""],
    ["barbell-squat", 25, ""],
    ["barbell-squat", 30, "20 × 8"],
    ["barbell-squat", 35, "20 × 8, 25 × 4"],
    ["barbell-squat", 60, "30 × 8, 45 × 4"],
    ["barbell-squat", 42.5, "20 × 8, 30 × 4"],
    ["barbell-squat", 100, "50 × 8, 75 × 4"],
    ["seated-dumbbell-press", 4, ""],
    ["seated-dumbbell-press", 6, "2 × 8, 4 × 4"],
    ["seated-dumbbell-press", 20, "10 × 8, 14 × 4"],
    ["lat-pulldown", 10, ""],
    ["lat-pulldown", 15, "5 × 8, 10 × 4"],
    ["lat-pulldown", 20, "10 × 8, 15 × 4"],
    ["leg-press", 15, ""],
    ["leg-press", 100, "50 × 8, 75 × 4"],
    ["cable-crunch", 100, ""], // ізоляція
    ["dumbbell-lunge", 40, ""], // допоміжна
    ["pull-up", 80, ""], // вага тіла
  ])("%s, %s кг → «%s»", (slug, weight, expected) => {
    expect(ramp(slug as string, weight as number)).toBe(expected);
  });

  it("вага тіла без рядка, хоч би крок і був; крок 2,5 не губить грамів", () => {
    expect(rampSets(80, { kind: "compound", equipment: "bodyweight", weightStepKg: 5, minWeightKg: 0 })).toEqual([]);
    expect(rampSets(15, { kind: "compound", equipment: "cable", weightStepKg: 2.5, minWeightKg: 2.5 })).toEqual([{ weightKg: 7.5, reps: 8 }, { weightKg: 10, reps: 4 }]);
  });

  it("увесь каталог × ваги 0–300 кг: сходинка легша за робочу, не нижче мінімуму, кратна кроку, росте; не більше двох", () => {
    let shown = 0;
    for (const e of CATALOG) {
      const exercise = of(e.slug);
      for (let w = 0; w <= 3000; w += 5) {
        const weight = w / 10;
        const sets = rampSets(weight, exercise);
        const why = `${e.slug} ${weight}: ${JSON.stringify(sets)}`;
        if (e.kind !== "compound" || e.equipment === "bodyweight") expect(sets, why).toEqual([]);
        expect(sets.length, why).toBeLessThanOrEqual(2);
        for (const [i, s] of sets.entries()) {
          expect(s.weightKg, why).toBeLessThan(weight);
          expect(s.weightKg, why).toBeGreaterThanOrEqual(e.minKg);
          expect(s.weightKg === e.minKg || Math.round(s.weightKg * 1000) % Math.round(e.stepKg * 1000) === 0, why).toBe(true);
          if (i > 0) expect(s.weightKg, why).toBeGreaterThan(sets[i - 1]!.weightKg);
        }
        if (sets.length) {
          expect(weight - sets[0]!.weightKg, why).toBeGreaterThanOrEqual(2 * e.stepKg);
          shown++;
        }
        // Важка вага базової вправи з вагою — сходинки є, і обидві.
        if (e.kind === "compound" && e.equipment !== "bodyweight" && weight >= e.minKg + 10 * e.stepKg) expect(sets.length, why).toBe(2);
      }
    }
    expect(shown).toBeGreaterThan(10_000);
  }, 30_000);
});

describe("P8.1 розігрів на екрані вправи", () => {
  it("P8.1.1 присідання 60 кг: рядок під поясненнями перед першим підходом; після ✅ його немає", async () => {
    await startWeight("barbell-squat", 60);
    await open("A");
    expect(bot.view().text).toBe("🏋️ <i>Все тіло A · вправа 1/5</i>\n<b>Присідання зі штангою</b>\nПідхід 1/3 · ціль <b>60 кг × 6</b>\n<i>Калібрування: підбери робочу вагу кнопкою ⚖️ — таку, щоб лишалось 1–2 повтори в запасі</i>\n<i>Розігрів, без запису: 30 кг × 8, 45 кг × 4</i>");
    await bot.press("✅");
    expect(line()).toBeNull();
    expect(bot.view().text).toContain("Підхід 2/3");
    // P8.1.7: записано лише сам підхід, сходинки нікуди не пишуться.
    expect(await all("SELECT set_no, weight_kg, reps, prescribed_weight_kg FROM workout_sets")).toEqual([{ set_no: 1, weight_kg: 60, reps: 6, prescribed_weight_kg: 60 }]);
  });

  it("P8.1.2 вагу поставили самі — сходинки від неї; легка — рядка немає", async () => {
    await startWeight("barbell-squat", 60);
    await open("A");
    await bot.press("⚖️");
    await bot.say("100");
    expect(line()).toBe("Розігрів, без запису: 50 кг × 8, 75 кг × 4");
    await bot.press("⚖️");
    await bot.say("25");
    expect(line()).toBeNull();
    expect(bot.view().text).toContain("ціль <b>25 кг × 6</b>");
  });

  it("P8.1.2 заміна: рядок — про нову вправу та її одиниці", async () => {
    await startWeight("barbell-squat", 60);
    await startWeight("goblet-squat", 20);
    await open("A");
    await bot.press("🔁");
    await bot.press("Гоблет-присідання");
    expect(title()).toBe("<b>Гоблет-присідання</b>");
    expect(line()).toBe("Розігрів, без запису: 10 кг × 8, 14 кг × 4 (на гантель)");
  });

  it("P8.1.3 ізоляція й легка вага — екран такий самий, як без розігріву", async () => {
    await put(1, "leg-extension");
    await open("A");
    expect(bot.view().text).not.toContain("Розігрів");
    const model = { workoutId: 1, dayName: "День", slotIndex: 0, slotCount: 1, programExerciseId: 1, sets: 3, exercise: (await repo.getExercise(1))!, setNo: 1, weightKg: 20, reps: 6, calibration: false, easedFrom: null, last: [], reason: null, done: [], canSwap: false, showCues: false };
    expect(screenText({ ...model, ramp: [] })).toBe(screenText(model));
  });

  it("P8.1.4 друга базова на ноги — без рядка (і з пам'яті, і з БД); інша група — з рядком", async () => {
    for (const [slug, kg] of [["barbell-romanian-deadlift", 60], ["leg-press", 100], ["seated-cable-row", 40]] as const) await startWeight(slug, kg);
    await open("B");
    expect(line()).toBe("Розігрів, без запису: 30 кг × 8, 45 кг × 4");
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(title()).toBe("<b>Жим ногами</b>");
    expect(line()).toBeNull();
    await bot.say("/trening"); // той самий екран, уже з підходами з БД
    expect(title()).toBe("<b>Жим ногами</b>");
    expect(line()).toBeNull();
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(title()).toBe("<b>Тяга горизонтального блока</b>");
    expect(line()).toBe("Розігрів, без запису: 20 кг × 8, 30 кг × 4");
  });

  it("P8.1.4 базова на один підхід розігріває вже на наступному екрані, ще до перезавантаження", async () => {
    await run("UPDATE program_exercises SET sets = 1 WHERE id = 6");
    await startWeight("leg-press", 100);
    await open("B");
    await bot.press("✅");
    expect(title()).toBe("<b>Жим ногами</b>");
    expect(line()).toBeNull();
  });

  it("P8.1.1 у слоті вже є рядок, хай і пропущений, — це не перший підхід, рядка немає", async () => {
    await startWeight("barbell-squat", 60);
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
    expect(await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: 1, exerciseId: 1, setNo: 1, weightKg: null, reps: null, prescribedWeightKg: 60, prescribedReps: 6, skipped: true })).toBe(true);
    await bot.say("/trening");
    expect(bot.view().text).toContain("Підхід 2/3");
    expect(line()).toBeNull();
  });

  it("P8.1.4 пропущена базова не розігріла: наступна на ту саму групу — з рядком", async () => {
    await startWeight("leg-press", 100);
    await open("B");
    await bot.press("⏭");
    expect(title()).toBe("<b>Жим ногами</b>");
    expect(line()).toBe("Розігрів, без запису: 50 кг × 8, 75 кг × 4");
  });

  it("P8.1.4 ізоляція тієї самої групи не рахується, базова з вагою тіла — рахується", async () => {
    await put(6, "dumbbell-calf-raise");
    await startWeight("leg-press", 100);
    await open("B");
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(title()).toBe("<b>Жим ногами</b>");
    expect(line()).toBe("Розігрів, без запису: 50 кг × 8, 75 кг × 4");
    await bot.say("/trening");
    expect(line()).toBe("Розігрів, без запису: 50 кг × 8, 75 кг × 4");

    await bot.fresh();
    await put(1, "dips");
    await startWeight("barbell-bench-press", 60);
    await open("A");
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(title()).toBe("<b>Жим лежачи</b>");
    expect(line()).toBeNull();
  });

  it("P8.1.6 гантельна одностороння — вага однієї гантелі й повтори на кожну руку", async () => {
    await put(1, "dumbbell-row");
    await startWeight("dumbbell-row", 20);
    await open("A");
    expect(line()).toBe("Розігрів, без запису: 10 кг × 8, 14 кг × 4 (на гантель, на кожну руку)");
  });
});
