// Після 🛑 бот не пом'якшує власної поради (рев'ю R-8, docs/reviews/phase-8.md): В1-В4, Д1, Д3, Д4 і мутанти рецензента.
// Екрани - літералами: константа з коду нічого б не перевіряла.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { seedStatements } from "../scripts/seed-core";
import { DAY, MIN, T0, createFlowBot } from "./flow-kit";
import { OWNER, STRANGER, env, outgoingProblems } from "./helpers";

const TODAY =
  "🛑 <b>Сьогодні більше не тренуйся</b>, навіть якщо вже минуло.\n\n" +
  "<b>Телефонуй 103</b> і не сідай за кермо, якщо болить або тисне в грудях, важко дихати, перекосило обличчя, плутається мова, ослабла чи оніміла одна сторона тіла або обидві ноги.\n\n" +
  "Сильний біль, оніміння, рука чи нога не рухається: до лікаря сьогодні.\n" +
  "Запаморочення не минає або повертається - теж до лікаря.";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T = Record<string, unknown>>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const workouts = () => all<{ id: number; status: string }>("SELECT id, status FROM workouts ORDER BY id");
const sent = () => bot.tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
/** [⋯ Ще] → [🩹 Болить] → 🛑 і, якщо треба, далі. */
const stop = async (...then: string[]) => {
  for (const b of ["⋯ Ще", "🩹 Болить", "🛑", ...then]) await bot.press(b);
};
/** Інша людина з власною програмою. */
const stranger = async () => {
  await repo.upsertUser(STRANGER, "Інший", T0);
  await env.DB.batch(seedStatements(0).map((q) => env.DB.prepare(q)));
};
const dayOf = async (user: number, code = "A") => (await repo.getProgramDay(user, code))!;
/** Закінчене тренування повз бот: `hurt` - що боліло; у `calm` зроблено один підхід цієї вправи. */
async function past(o: { user?: number; hurt?: number; level?: "mild" | "sharp"; calm?: number; skipped?: boolean; done?: boolean; code?: string } = {}): Promise<number> {
  const user = o.user ?? OWNER;
  const day = await dayOf(user, o.code);
  const w = (await repo.startWorkout(user, day.id, bot.now))!.workout.id;
  if (o.calm) {
    const s = day.slots.find((x) => x.exercise.id === o.calm)!;
    await repo.upsertSet(user, { workoutId: w, programExerciseId: s.id, exerciseId: o.calm, setNo: 1, weightKg: o.skipped ? null : 40, reps: o.skipped ? null : 8, prescribedWeightKg: 40, prescribedReps: 8, skipped: o.skipped ?? false });
  }
  if (o.hurt) await repo.recordPain(user, w, { exerciseId: o.hurt, level: o.level ?? "sharp", setsDone: 0, lighterKg: null }, bot.now);
  if (o.done) await repo.finishWorkout(user, w, 3, bot.now);
  else await repo.stopWorkout(user, w, bot.now);
  return w;
}

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls).filter((x) => !/^кнопка довша за 24 символи: (🔁 )?\p{Lu}/u.test(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("В1: тієї ж доби після 🛑 тренування не починається", () => {
  // T0 - 11:53 за Києвом (UTC+3), тож доба закінчується о 21:00Z.
  const MIDNIGHT = Date.parse("2025-10-09T21:00:00Z");

  it("🛑 → [🏁] → /trening: коротка відповідь дослівно, без кнопок і без нового тренування; опівночі - знову розминка", async () => {
    await bot.start();
    await bot.press("✅");
    await stop("🏁");
    for (const at of [bot.now + 10 * MIN, MIDNIGHT - 1]) {
      bot.now = at;
      bot.tg.calls.length = 0;
      await bot.say("/trening");
      expect(sent()).toEqual([TODAY]);
      expect(bot.view().buttons).toEqual([]);
      expect(await workouts()).toHaveLength(1);
    }
    bot.now = MIDNIGHT;
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
    expect(await workouts()).toHaveLength(2);
  });

  it("доба - за поясом людини, а не за Києвом", async () => {
    await run("UPDATE users SET tz = 'America/New_York'");
    await past({ hurt: 1 });
    bot.now = MIDNIGHT; // у Нью-Йорку ще 17:00
    await bot.say("/trening");
    expect(sent()).toEqual([TODAY]);
    bot.now = Date.parse("2025-10-10T04:00:00Z");
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
  });

  it("тренування почалось учора, 🛑 натиснуто вже після півночі - рахується сьогодні", async () => {
    bot.now = MIDNIGHT - 20 * MIN;
    await bot.start();
    bot.now = MIDNIGHT + MIN;
    await stop("🏁");
    bot.now = MIDNIGHT + 9 * 60 * MIN;
    await bot.say("/trening");
    expect(bot.view().text).toBe(TODAY);
  });

  it("🛑 без [🏁], тренування закрилось за часом - теж", async () => {
    await bot.start();
    await stop();
    bot.now += 5 * 60 * MIN;
    await bot.say("/trening");
    expect(bot.view().text).toBe(TODAY);
    expect((await workouts()).map((w) => w.status)).toEqual(["abandoned"]);
  });

  it("[↩️ Помилково] повертає звичайну поведінку: те саме тренування, а після нього - нове того ж дня", async () => {
    await bot.start();
    await stop("↩️ Помилково");
    await bot.say("/trening");
    expect(bot.view().text).toContain("вправа 1/");
    await bot.finish();
    await bot.tap(`f:${(await workouts())[0]!.id}:3`);
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
    expect(await workouts()).toHaveLength(2);
  });

  it("дискомфорт і чужа 🛑 нового тренування не спиняють", async () => {
    await past({ hurt: 1, level: "mild" });
    await stranger();
    await past({ user: STRANGER, hurt: 1 });
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
  });
});
