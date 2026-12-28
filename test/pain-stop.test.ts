// Після 🛑 бот не пом'якшує власної поради (рев'ю R-8, docs/reviews/phase-8.md): В1-В4, Д1, Д3, Д4 і мутанти рецензента.
// Екрани - літералами: константа з коду нічого б не перевіряла.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { prescribeSlot } from "../src/bot/prescribe";
import { runCron } from "../src/cron";
import { createWorkoutFlow } from "../src/bot/workout-flow";
import { painGuard, type PainRow } from "../src/domain/pain";
import { seedStatements } from "../scripts/seed-core";
import { DAY, MIN, T0, createFlowBot } from "./flow-kit";
import { OWNER, STRANGER, env, outgoingProblems, scriptedTelegram } from "./helpers";

const REST =
  "🛑 <b>Поки не тренуйся</b>, навіть якщо вже минуло: після зупинки пройшло замало часу.\n\n" +
  "<b>Телефонуй 103</b> і не сідай за кермо, якщо болить або тисне в грудях, важко дихати, перекосило обличчя, плутається мова, ослабла чи оніміла одна сторона тіла або обидві ноги.\n\n" +
  "Сильний біль, оніміння, рука чи нога не рухається: до лікаря сьогодні.\n" +
  "Запаморочення не минає або повертається - теж до лікаря.\n" +
  "Повертайся, коли нічого не болить.";
const DOCTOR_FIRST = "Боліло чи тиснуло в грудях, важко дихалось, німіло, слабла рука чи нога, плуталась мова, перекосило обличчя - спершу лікар, навіть якщо минуло. Паморочилось і повертається - теж.";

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

/** Готове тренування з призначеними вагами повз бота; `skip` - вправа, яку пропустили; `tap` - оцінку поставлено кнопкою, повертає надіслане після неї. */
async function train(o: { code?: string; effort?: number; skip?: number; tap?: boolean; days?: number } = {}): Promise<string[]> {
  const day = await dayOf(OWNER, o.code);
  const w = (await repo.startWorkout(OWNER, day.id, bot.now))!.workout.id;
  for (const s of day.slots) {
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    const skipped = s.exercise.id === o.skip;
    for (let n = 1; n <= s.sets; n++)
      await repo.upsertSet(OWNER, { workoutId: w, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg: skipped ? null : p.weightKg, reps: skipped ? null : p.targetReps, prescribedWeightKg: p.weightKg, prescribedReps: p.targetReps, skipped });
  }
  bot.tg.calls.length = 0;
  if (o.tap) await bot.tap(`f:${w}:${o.effort ?? 2}`);
  else await repo.finishWorkout(OWNER, w, o.effort ?? 2, bot.now);
  bot.now += (o.days ?? 3) * DAY;
  return sent();
}
const program = () => all<{ e: number; sets: number }>("SELECT exercise_id AS e, sets FROM program_exercises ORDER BY id");
const count = async (table: "novelty_offers" | "challenges") => (await all(`SELECT id FROM ${table}`)).length;
/** Рівень новизни вибрано; профіль - досвідчений, 90 хв: вміщається ще один підхід. */
const novel = async (level: "some" | "more") => {
  await repo.setNovelty(OWNER, level, T0);
  await repo.upsertProfile(OWNER, { place: "gym", limits: "", level: "adv", sessionMin: 90 }, T0);
};

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls).filter((x) => !/^кнопка довша за 24 символи: (🔁 )?\p{Lu}/u.test(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("В1: тієї ж доби й 12 годин після 🛑 тренування не починається", () => {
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
      expect(sent()).toEqual([REST]);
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
    expect(sent()).toEqual([REST]);
    bot.now = Date.parse("2025-10-10T04:00:00Z");
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
  });

  it("🛑 о 23:55: опівночі ще рано, перші 12 годин - відмова, рівно через 12 - розминка", async () => {
    const at = MIDNIGHT - 5 * MIN;
    bot.now = at;
    await past({ hurt: 1 });
    for (const now of [MIDNIGHT + 5 * MIN, at + 12 * 60 * MIN - 1]) {
      bot.now = now;
      bot.tg.calls.length = 0;
      await bot.say("/trening");
      expect(sent()).toEqual([REST]);
    }
    expect(await workouts()).toHaveLength(1);
    bot.now = at + 12 * 60 * MIN;
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
  });

  it("тренування почалось учора, 🛑 натиснуто вже після півночі - рахується сьогодні", async () => {
    bot.now = MIDNIGHT - 20 * MIN;
    await bot.start();
    bot.now = MIDNIGHT + MIN;
    await stop("🏁");
    bot.now = MIDNIGHT + 13 * 60 * MIN; // понад 12 годин: тримає саме доба
    await bot.say("/trening");
    expect(bot.view().text).toBe(REST);
  });

  it("🛑 без [🏁], тренування закрилось за часом - теж", async () => {
    await bot.start();
    await stop();
    bot.now += 5 * 60 * MIN;
    await bot.say("/trening");
    expect(bot.view().text).toBe(REST);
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

describe("В2: після 🛑 бот не додає навантаження", () => {
  const plus = () => bot.view().text.split("\n").filter((l) => l.startsWith("➕"));

  /** П'ять легких тренувань A, перед ними - подія на вправі дня B (сесії A її не закривають); оцінка останнього - кнопкою. */
  const grown = async (before: () => Promise<unknown>, days = 3) => {
    await bot.fresh();
    await novel("some");
    await before();
    bot.now += DAY;
    const was = await program();
    for (let i = 0; i < 4; i++) await train({ days });
    const after = await train({ tap: true, days });
    return { after, changed: JSON.stringify(await program()) !== JSON.stringify(was) };
  };

  it("+1 підхід: без болю - є; незакрита 🛑, хоч і давніша за 14 днів, - ні, і карток та виклику теж", async () => {
    expect((await grown(async () => undefined)).changed).toBe(true);
    expect(plus()).toHaveLength(1);
    // 🛑 на «Жимі ногами» 16 днів тому, з того часу його не робили.
    const { after, changed } = await grown(() => past({ code: "B", hurt: 7 }));
    expect([changed, plus(), after]).toEqual([false, [], []]);
    expect([await count("novelty_offers"), await count("challenges")]).toEqual([0, 0]);
    // Контроль: дискомфорт у тій самій вправі підходу іншій не забирає.
    expect((await grown(() => past({ code: "B", hurt: 7, level: "mild" }))).changed).toBe(true);
  });

  it("🛑 вже закрито спокійною сесією, але минуло менше 14 днів - теж тиша; пізніше - як завжди", async () => {
    const closed = async () => {
      await past({ hurt: 1 });
      bot.now += DAY;
    };
    // Присідання робили спокійно щоразу: 🛑 закрито, минуло 2 + 4×2 = 10 днів.
    expect(await grown(closed, 2)).toEqual({ after: [], changed: false });
    expect(await count("challenges")).toBe(0);
    expect((await grown(closed, 4)).changed).toBe(true);
  });

  it("після 🛑 підхід можна зняти: друге «важко» поспіль дає −1", async () => {
    await novel("some");
    await past({ code: "B", hurt: 7 });
    bot.now += DAY;
    await train({ effort: 5 });
    expect(await train({ effort: 5, tap: true })).toEqual([]);
    expect(bot.view().text).toContain("➖ Жим лежачи: наступного разу 2 підходи, щоб відновитись");
    expect((await program()).find((x) => x.e === 2)!.sets).toBe(2);
  });

  it("пізня оцінка: незакрита 🛑 - підходу не додаємо; база мовчить про біль - теж", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const late = async (before: () => Promise<unknown>, broken = false) => {
      await bot.fresh();
      await novel("some");
      await before();
      bot.now += DAY;
      for (let i = 0; i < 4; i++) await train();
      const was = await program();
      await repo.startWorkout(OWNER, (await dayOf(OWNER)).id, bot.now);
      await bot.say("/trening");
      await bot.finish();
      bot.now += 5 * 60 * MIN;
      await bot.say("/trening");
      const prepare = env.DB.prepare.bind(env.DB);
      if (broken)
        vi.spyOn(env.DB, "prepare").mockImplementation((q) => {
          if (q.includes("AS unclosed") && q.includes("w.status IN")) throw new Error("D1");
          return prepare(q);
        });
      await bot.tap(bot.view().buttons[1]!.callback_data!);
      vi.restoreAllMocks();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect((await workouts()).at(-1)!.status).toBe("done");
      return JSON.stringify(await program()) !== JSON.stringify(was);
    };
    expect(await late(async () => undefined)).toBe(true);
    expect(await late(() => past({ code: "B", hurt: 7 }))).toBe(false);
    expect(await late(async () => undefined, true)).toBe(false);
  });

  it("S8 картка про біль: новизна мовчить уся й до запису - ні +1 підходу, ні картки, ні виклику", async () => {
    await novel("some");
    await past({ code: "B", hurt: 9, level: "mild" });
    bot.now += DAY;
    for (let i = 0; i < 4; i++) await train();
    await past({ code: "B", hurt: 9, level: "mild" });
    bot.now += DAY;
    const was = await program();
    const after = await train({ tap: true });
    expect(after).toEqual([
      "🩹 «Жим від грудей у тренажері»: неприємно вже не вперше за 60 днів.\nМʼякшої заміни в мене немає. Покажи техніку тренеру, а болить і поза залом - лікарю.",
    ]);
    expect(await program()).toEqual(was);
    expect(plus()).toEqual([]);
    expect(await count("challenges")).toBe(0);
  });

  it("S8 те саме, коли черга виклику дня: лише картка про біль", async () => {
    await novel("more");
    const second = async (hurt: boolean) => {
      await bot.fresh();
      await novel("more");
      if (hurt) await past({ code: "B", hurt: 9, level: "mild" });
      bot.now += DAY;
      await train();
      if (hurt) await past({ code: "B", hurt: 9, level: "mild" });
      bot.now += DAY;
      return train({ tap: true });
    };
    expect((await second(false)).map((t) => t.split("\n")[0])).toEqual([expect.stringContaining("🎯 <b>Виклик дня</b>")]);
    expect((await second(true)).map((t) => t.split("\n")[0])).toEqual(["🩹 «Жим від грудей у тренажері»: неприємно вже не вперше за 60 днів."]);
  });

  /** Друге готове тренування на рівні «Більше»: черга виклику дня. */
  const challenged = async (hurt?: number, level: "mild" | "sharp" = "mild"): Promise<string[]> => {
    await bot.fresh();
    await novel("more");
    if (hurt) await past({ code: "B", hurt, level });
    bot.now += DAY;
    await train();
    await train({ tap: true });
    return (await all<{ code: string }>("SELECT code FROM challenges")).map((r) => r.code);
  };

  it("виклик дня: після 🛑 немає, після дискомфорту - не на зону, що болить", async () => {
    expect(await challenged()).toEqual(["pushup"]);
    expect(await challenged(7, "sharp")).toEqual([]);
    expect(await challenged(9)).toEqual(["wallsit"]); // плечі: ні віджимань, ні планки
    expect(await challenged(7)).toEqual(["pushup"]); // коліна: віджимання їх не навантажують
  });

  it("пропозиція рівня новизни після 🛑 не йде й не згорає", async () => {
    const offered = async () => (await all<{ at: number | null }>("SELECT novelty_offered_at AS at FROM users"))[0]!.at;
    await past({ code: "B", hurt: 7 });
    bot.now += DAY;
    for (let i = 0; i < 6; i++) await train();
    expect(await train({ tap: true })).toEqual([]);
    expect(await offered()).toBeNull();
    await train({ code: "B" }); // жим ногами спокійно, 🛑 давніша за 14 днів
    expect((await train({ tap: true })).join()).toContain("Додати трохи новизни?");
    expect(await offered()).not.toBeNull();
  });

  it("картка новизни, показана до 🛑: важчий варіант після неї не приймаємо, повернення до легшого - так", async () => {
    await novel("some");
    const offer = async (kind: "harder" | "easier", to: number) => {
      const id = (await repo.getActiveProgram(OWNER))!.id;
      return (await repo.createNoveltyOffer(OWNER, { programId: id, kind, slotId: 5, payload: { a: [[5, 5, to]], b: [] } }, bot.now))!;
    };
    const fit = 29; // «Мертвий жук»: той самий пул, без навантаження на болюче
    const harder = await offer("harder", fit);
    await past({ code: "B", hurt: 7 });
    await bot.tap(`z:o:${harder}:a`);
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect((await program())[4]!.e).toBe(5);
    await bot.tap(`z:o:${await offer("easier", fit)}:a`);
    expect((await program())[4]!.e).toBe(fit);
  });

  it.each([["block", "a"], ["block", "b"], ["swap", "a"]] as const)("T3 картку «%s» (варіант %s), показану до 🛑, після неї не приймаємо; без 🛑 - приймаємо", async (kind, choice) => {
    const press = async (stopped: boolean) => {
      await bot.fresh();
      await novel("some");
      const to: [number, number, number][] = [[5, 5, 29]];
      const id = (await repo.createNoveltyOffer(OWNER, { programId: (await repo.getActiveProgram(OWNER))!.id, kind, slotId: kind === "block" ? null : 5, payload: { a: to, b: kind === "block" ? to : [] } }, bot.now))!;
      if (stopped) await past({ code: "B", hurt: 7 });
      const was = await program();
      await bot.tap(`z:o:${id}:${choice}`);
      return { same: JSON.stringify(await program()) === JSON.stringify(was), status: (await all<{ s: string }>("SELECT status AS s FROM novelty_offers"))[0]!.s, answer: bot.answer() };
    };
    expect(await press(false)).toEqual({ same: false, status: choice, answer: undefined });
    expect(await press(true)).toEqual({ same: true, status: "expired", answer: "Ця пропозиція вже неактуальна" });
  });

  it("контроль: без 🛑 та сама картка приймається", async () => {
    await novel("some");
    const id = (await repo.createNoveltyOffer(OWNER, { programId: (await repo.getActiveProgram(OWNER))!.id, kind: "harder", slotId: 5, payload: { a: [[5, 5, 29]], b: [] } }, bot.now))!;
    await past({ code: "B", hurt: 7, level: "mild" });
    await bot.tap(`z:o:${id}:a`);
    expect((await program())[4]!.e).toBe(29);
  });
});

describe("В2, В3: свіжі вправи", () => {
  const fresh = () => all<{ slot: number; e: number }>("SELECT program_exercise_id AS slot, exercise_id AS e FROM workout_slots WHERE fresh = 1 ORDER BY workout_id");
  const close = () => run("UPDATE workouts SET status = 'abandoned', finished_at = 1 WHERE status = 'active'");

  it("🛑 закрито: рівно 14 днів після неї свіжих ще немає, далі - є", async () => {
    await novel("more");
    const at = bot.now;
    await past({ hurt: 1 });
    bot.now += DAY;
    await past({ calm: 1 });
    bot.now = at + 14 * DAY;
    await bot.say("/trening");
    expect(await fresh()).toEqual([]);
    await close();
    bot.now = at + 14 * DAY + 1;
    await bot.say("/trening");
    expect(await fresh()).toHaveLength(1);
  });

  it("🛑 не закрито: свіжих немає й через 50 днів; пропуск вправи, чужа сесія й дискомфорт у ній не закривають", async () => {
    await novel("more");
    await past({ code: "B", hurt: 7 });
    bot.now += DAY;
    await past({ code: "B", calm: 7, skipped: true });
    bot.now += DAY;
    await past({ code: "B", calm: 7, hurt: 7, level: "mild" });
    await stranger();
    await past({ user: STRANGER, code: "B", calm: 7 });
    bot.now += 50 * DAY;
    await bot.say("/trening");
    expect(await fresh()).toEqual([]);
  });

  it.each(["sharp", "mild"] as const)("T2 спокійна сесія вправи до болю позначки не закриває (%s)", async (level) => {
    await novel("more");
    await past({ code: "B", calm: 7, done: true });
    bot.now += DAY;
    await past({ code: "B", hurt: 7, level });
    bot.now += 20 * DAY;
    expect(painGuard(await repo.getPainRows(OWNER), bot.now)).toEqual({ quiet: level === "sharp", open: new Set([7]), zones: ["knee"] });
    await bot.say("/trening");
    expect(await fresh()).toHaveLength(level === "sharp" ? 0 : 1);
  });

  /** Десять тренувань поспіль (A, B, A…): які слоти були свіжими; вправу, що боліла, пропускаємо - позначка лишається незакритою. */
  const rounds = async (hurt?: number) => {
    await bot.fresh();
    await novel("more");
    if (hurt) await past({ hurt, level: "mild" });
    bot.now += DAY;
    for (let i = 0; i < 10; i++) {
      await bot.say("/trening");
      const w = (await repo.getActiveWorkout(OWNER))!;
      for (const s of (await repo.getWorkoutDay(OWNER, w))!.slots) {
        const skipped = s.exercise.id === hurt;
        for (let n = 1; n <= s.sets; n++)
          await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg: skipped ? null : 40, reps: skipped ? null : 8, prescribedWeightKg: 40, prescribedReps: 8, skipped });
      }
      await repo.finishWorkout(OWNER, w.id, 3, bot.now);
      bot.now += 2 * DAY;
    }
    const rows = await fresh();
    const stress = await repo.getStress(rows.map((r) => r.e));
    return { slots: new Set(rows.map((r) => r.slot)), zones: new Set(rows.flatMap((r) => stress.get(r.e) ?? [])) };
  };

  it("слот із незакритим дискомфортом свіжим не стає, і свіжа не навантажує ту саму зону", async () => {
    const usual = await rounds();
    for (const slot of [4, 5]) expect(usual.slots).toContain(slot);
    expect(usual.zones).toContain("shoulder");
    const shoulders = await rounds(4);
    expect(shoulders.slots.size).toBeGreaterThan(0);
    expect(shoulders.slots).not.toContain(4);
    expect(shoulders.zones).not.toContain("shoulder");
    // Скручування [спина] можна було б замінити руками, але біль ще не минув: лишаємо звичну з попередженням.
    const core = await rounds(5);
    expect(core.slots.size).toBeGreaterThan(0);
    expect(core.slots).not.toContain(5);
  });

  it("у слоті, що болів, - звична вправа, легша вага й чинне попередження", async () => {
    await novel("more");
    await repo.setStartWeight(OWNER, 5, 30, 8, T0);
    // Слоти 3 і 4 - опори іншого дня: свіжою могла б стати лише вправа слота 5.
    await run("UPDATE program_exercises SET exercise_id = id + 3 WHERE id IN (3, 4)");
    await bot.say("/trening");
    expect((await fresh()).map((r) => r.slot)).toEqual([5]);
    await close();
    await run("DELETE FROM workout_slots");
    await past({ hurt: 5, level: "mild" });
    bot.now += DAY;
    await bot.say("/trening");
    expect(await fresh()).toEqual([]);
    await bot.press("Пропустити");
    for (let n = 0; n < 40 && !bot.view().text.includes("вправа 5/5"); n++) await bot.press("✅");
    const lines = bot.view().text.split("\n");
    expect(lines.slice(1, 3)).toEqual(["<b>Скручування на блоці</b>", "Підхід 1/3 · ціль <b>20 кг × 10</b>"]);
    expect(lines).toContain("🩹 Минулого разу тут було неприємно, починаємо легше. Заболить - зупинись.");
  });

  it("painGuard: невідоме навантаження - усі зони; закрите не рахується, 🛑 на вправі без навантаження зон не дає", () => {
    const row = (o: Partial<PainRow>): PainRow => ({ exerciseId: 1, workoutId: 1, at: 0, createdAt: 0, level: "mild", open: true, stress: ["knee"], ...o });
    const now = 100 * DAY;
    expect(painGuard([], now)).toEqual({ quiet: false, open: new Set(), zones: [] });
    expect(painGuard([row({}), row({ exerciseId: 2, stress: ["wrist"], open: false })], now)).toEqual({ quiet: false, open: new Set([1]), zones: ["knee"] });
    expect(painGuard([row({ stress: null })], now).zones).toEqual(["knee", "back", "shoulder", "wrist"]);
    expect(painGuard([row({ level: "sharp", stress: [] })], now)).toEqual({ quiet: true, open: new Set([1]), zones: [] });
    expect(painGuard([row({ level: "sharp", open: false })], now).quiet).toBe(false);
  });
});

describe("В4: нагадування й недільний звіт після 🛑", () => {
  // T0 - четвер, 9 жовтня; тренувальні дні Пн, Ср, Пт о 08:00 (05:00Z), звіт у неділю о 19:00 (16:00Z).
  const FRI = Date.parse("2025-10-10T05:00:00Z");
  const MON = Date.parse("2025-10-13T05:00:00Z");
  const SUN = Date.parse("2025-10-12T16:00:00Z");
  const LINE = `🩹 Минулого разу зупинились через самопочуття. Не минуло - не тренуйся, покажись лікарю.\n${DOCTOR_FIRST}`;
  const REMIND = `${LINE}\nБуло інше, і все минуло - сьогодні за планом <b>Все тіло A (ноги, груди, спина)</b>: /trening`;
  let logs: ReturnType<typeof vi.spyOn>[] = [];

  beforeEach(async () => {
    logs = (["log", "warn", "error"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    await run("UPDATE users SET weigh_time = NULL");
  });
  const tick = async (now: number, ai?: typeof fetch) => {
    const tg = scriptedTelegram();
    const c = await runCron(env, now, { fetch: tg.fetch, timeoutMs: 50, ...(ai ? { anthropicApiKey: "sk-ant-test-0000000000", anthropicFetch: ai } : {}) });
    expect(outgoingProblems(tg.calls)).toEqual([]);
    return { texts: tg.texts(), errors: c.errors };
  };

  it("наступного тренувального дня - порада й день без ваг і вправ, дослівно", async () => {
    await past({ hurt: 1 });
    expect((await tick(FRI)).texts).toEqual([REMIND]);
    expect(logs.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c)).join("\n")).not.toMatch(/pain|sharp|hurt|stop|бол[іи]|🩹|самопочут/i);
  });

  it.each([
    ["нічого не було", async () => undefined, true],
    ["дискомфорт, а не 🛑", async () => run("UPDATE pain_events SET level = 'mild'"), false],
    ["спокійне готове", async () => past({ calm: 2, done: true }), false],
    ["спокійне, але кинуте", async () => past({ calm: 2 }), false],
    ["порожнє кинуте", async () => past(), true],
    ["готове, де все пропущено", async () => past({ calm: 2, skipped: true, done: true }), true],
    ["готове з дискомфортом", async () => past({ calm: 2, hurt: 2, level: "mild", done: true }), false],
    ["ще одна 🛑", async () => past({ calm: 2, hurt: 2 }), true],
    ["спокійне готове іншої людини", async () => (await stranger(), past({ user: STRANGER, calm: 2, done: true })), true],
  ] as [string, () => Promise<unknown>, boolean][])("між 🛑 і понеділком: %s - порада: %s", async (_name, between, advice) => {
    await past({ hurt: 1 });
    bot.now += DAY;
    await between();
    await run("UPDATE users SET remind_time = NULL WHERE id <> ?", OWNER);
    const { texts } = await tick(MON);
    expect(texts).toHaveLength(1);
    expect(texts[0]!.startsWith(LINE)).toBe(advice);
    expect(texts[0]!.includes("🏋️ <b>Сьогодні тренування")).toBe(!advice);
    expect(/ кг|калібрування/.test(texts[0]!)).toBe(!advice);
    // Розминка каже те саме: правило одне.
    bot.now = MON;
    await bot.say("/trening");
    expect(bot.view().text.includes("🩹 Минулого разу зупинились")).toBe(advice);
  });

  it("T9 порада не має строку: через 32 дні без тренувань - та сама", async () => {
    await past({ hurt: 1 });
    await run("DELETE FROM reminders_sent");
    expect((await tick(MON + 28 * DAY + 60 * MIN)).texts).toEqual([REMIND]); // 10 листопада вже зимовий час
  });

  it("T8 доба - за поясом людини: 🛑 о 00:30 за Нью-Йорком, нагадування о 18:00 того ж дня немає", async () => {
    const at = Date.parse("2025-10-10T04:30:00Z"); // у Києві 07:30 п'ятниці, а о 18:00 за Нью-Йорком там уже субота
    await run("UPDATE users SET tz = 'America/New_York', remind_time = '18:00'");
    bot.now = at - 40 * MIN;
    const w = (await repo.startWorkout(OWNER, (await dayOf(OWNER)).id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "sharp", setsDone: 0, lighterKg: null }, at);
    await repo.stopWorkout(OWNER, w, at);
    expect((await tick(Date.parse("2025-10-10T22:00:00Z"))).texts).toEqual([]);
    expect((await tick(Date.parse("2025-10-13T22:00:00Z"))).texts).toEqual([REMIND]);
  });

  it("🛑 після півночі в учорашньому тренуванні - зранку тієї ж доби не кличемо зовсім", async () => {
    bot.now = FRI - 9 * 60 * MIN;
    const w = (await repo.startWorkout(OWNER, (await dayOf(OWNER)).id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "sharp", setsDone: 0, lighterKg: null }, FRI - 7 * 60 * MIN);
    await repo.stopWorkout(OWNER, w, FRI - 7 * 60 * MIN);
    expect((await tick(FRI)).texts).toEqual([]);
    expect((await tick(MON)).texts).toEqual([REMIND]);
  });

  it("стан не прочитався - звичайного заклику немає; наступний тік надсилає пораду", async () => {
    await past({ hurt: 1 });
    const prepare = env.DB.prepare.bind(env.DB);
    const broken = vi.spyOn(env.DB, "prepare").mockImplementation((q) => {
      if (q.includes("AS last_at")) throw new Error("D1");
      return prepare(q);
    });
    expect(await tick(FRI)).toEqual({ texts: [], errors: 1 });
    broken.mockRestore();
    expect((await tick(FRI + 15 * MIN)).texts).toEqual([REMIND]);
  });

  /** Недільний звіт і скільки разів питали ШІ. */
  const report = async () => {
    const asked: string[] = [];
    const ai = (async (_u: unknown, init?: RequestInit) => {
      asked.push(String(init?.body));
      return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: "Так тримати!" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { texts: (await tick(SUN, ai)).texts, asked };
  };

  it("звіт без готових тренувань: порада, без «Нічого страшного» й без заклику; ШІ не питаємо", async () => {
    await run("INSERT INTO body_weights (user_id, local_date, weight_dg, updated_at) VALUES (?, '2025-10-08', 800, 1)", OWNER);
    await past({ hurt: 1 });
    const { texts, asked } = await report();
    expect(texts).toEqual([
      `📊 <b>Тиждень 6–12 жовтня</b>\n${LINE}\nГотових тренувань цього тижня не було.\n⚖️ Середня вага <b>80,0 кг</b> (1 зваж.)\nБуло інше, і все минуло - далі: Все тіло A (ноги, груди, спина).`,
    ]);
    expect(asked).toEqual([]);
  });

  // Звіт іде в неділю о 19:00: «ще рано» тоді - це 🛑 тієї ж неділі (8.2d).
  it.each([
    ["у неділю о 18:00", "2025-10-12T15:00:00Z", false],
    ["у неділю о 00:10, тренування почали в суботу", "2025-10-11T21:10:00Z", false],
    ["у суботу о 23:55", "2025-10-11T20:55:00Z", true],
  ])("🛑 %s: порада у звіті є, наступний день - лише коли вже можна", async (_name, at, shown) => {
    await past({ calm: 2, done: true });
    bot.now = Date.parse(at);
    const w = (await repo.startWorkout(OWNER, (await dayOf(OWNER, "B")).id, bot.now - 40 * MIN))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 7, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    const { texts, asked } = await report();
    expect(texts).toEqual([
      `📊 <b>Тиждень 6–12 жовтня</b>\n${LINE}\nТренувань: <b>1 з 3</b> · Підходів: <b>1</b> · Обсяг: <b>320 кг</b>${shown ? "\nБуло інше, і все минуло - далі: Все тіло B (ноги, спина, груди)." : ""}`,
    ]);
    expect(asked).toEqual([]);
  });

  it.each([
    ["є готове за тиждень", async () => past({ calm: 2, done: true }), "Тренувань: <b>1 з 3</b> · Підходів: <b>1</b> · Обсяг: <b>320 кг</b>"],
    ["готових цього тижня немає", async () => {
      bot.now = T0 - 6 * DAY;
      await past({ calm: 2, done: true });
    }, "Готових тренувань цього тижня не було."],
  ] as [string, () => Promise<unknown>, string][])("🛑 у неділю о 18:30, [🏁] не натиснуто (%s): порада, без заклику, наступного дня й ШІ", async (_name, week, line) => {
    await week();
    bot.now = SUN - 30 * MIN;
    await bot.start();
    await stop();
    expect((await workouts()).at(-1)!.status).toBe("active");
    const { texts, asked } = await report();
    expect(texts).toEqual([`📊 <b>Тиждень 6–12 жовтня</b>\n${LINE}\n${line}`]);
    expect(asked).toEqual([]);
  });

  it("🛑 у суботу без [🏁]: у неділю порада є і вже можна назвати наступний день", async () => {
    await past({ calm: 2, done: true });
    bot.now = SUN - 25 * 60 * MIN;
    await bot.start();
    await stop();
    const { texts, asked } = await report();
    expect(texts[0]).toContain(LINE);
    expect(texts[0]).toContain("Було інше, і все минуло - далі: ");
    expect([texts.length, asked]).toEqual([1, []]);
  });

  it("звіт із готовими: цифри лишаються, заклику /trening немає; після спокійного - звіт звичайний, із коментарем", async () => {
    await past({ calm: 2, done: true });
    bot.now += DAY;
    await past({ code: "B", hurt: 7 });
    const first = await report();
    expect(first.texts).toEqual([
      `📊 <b>Тиждень 6–12 жовтня</b>\n${LINE}\nТренувань: <b>1 з 3</b> · Підходів: <b>1</b> · Обсяг: <b>320 кг</b>\nБуло інше, і все минуло - далі: Все тіло B (ноги, спина, груди).`,
    ]);
    expect(first.asked).toEqual([]);
    await run("DELETE FROM reminders_sent");
    bot.now += DAY;
    await past({ code: "B", calm: 7, done: true });
    const second = await report();
    expect(second.texts[0]).toContain("Далі: Все тіло A (ноги, груди, спина) — /trening");
    expect(second.texts[0]).toContain("💬 Так тримати!");
    expect(second.texts[0]).not.toContain("🩹");
    expect(second.asked).toHaveLength(1);
    expect(second.asked.join()).not.toMatch(/pain|sharp|бол[іи]|самопочут|зупин/i);
  });
});

describe("Д3, Д4", () => {
  const warned = () => bot.view().text.split("\n").filter((l) => l.startsWith("⚠️"));

  it("Д3 розминка: лише сьогоднішні вправи й де змінити; день без вправ на обмеження - рядка немає", async () => {
    await repo.upsertProfile(OWNER, { limits: "knee", level: "mid", place: "gym" }, T0);
    await bot.say("/trening");
    expect(warned()).toEqual(["⚠️ У програмі є вправи, що навантажують коліна: «Присідання зі штангою». Змінити після тренування: /prohrama"]);
    await run("UPDATE workouts SET status = 'done', effort = 3, finished_at = 1");
    // У дні B коліна навантажує лише «Жим ногами» (слот 7): без нього рядка немає, хоч у дні A присідання лишились.
    await run("UPDATE program_exercises SET exercise_id = 25 WHERE id = 7");
    bot.now += DAY;
    await bot.say("/trening");
    expect(bot.view().text).toContain("🔥 <b>Розминка</b> · <i>Все тіло B</i>");
    expect(warned()).toEqual([]);
    await bot.say("/prohrama");
    expect(warned()).toEqual(["⚠️ У програмі є вправи, що навантажують коліна: «Присідання зі штангою»."]);
  });

  it("T7 розминка: замість звичної вправи сьогодні свіжа - про звичну не попереджаємо", async () => {
    await repo.setNovelty(OWNER, "more", T0);
    await repo.upsertProfile(OWNER, { limits: "back", level: "mid", place: "gym" }, T0);
    // Слоти 3 і 4 - опори іншого дня: свіжою може стати лише вправа слота 5, «Скручування на блоці» [спина].
    await run("UPDATE program_exercises SET exercise_id = id + 3 WHERE id IN (3, 4)");
    await bot.say("/trening");
    expect(await all("SELECT program_exercise_id AS slot FROM workout_slots WHERE fresh = 1")).toEqual([{ slot: 5 }]);
    expect(warned()).toEqual(["⚠️ У програмі є вправи, що навантажують спину: «Присідання зі штангою», «Румунська тяга зі штангою». Змінити після тренування: /prohrama"]);
  });

  const KEEP = "Памʼятатиму про це 60 днів.";
  const EASIER = "Памʼятатиму про це 60 днів, щоб почати легше.";
  const last = () => bot.view().text.split("\n").at(-1);

  it.each([["🛑", "🏁"], ["🩹 Дискомфорт", "🏁"]])("Д4 Е3 після %s: «почати легше» - лише коли наступного разу справді легше", async (level, finish) => {
    const end = async () => {
      await bot.start();
      for (const b of ["⋯ Ще", "🩹 Болить", level, finish]) await bot.press(b);
      const promised = last();
      bot.now += 2 * DAY;
      await bot.start();
      return { promised, eased: bot.view().text.includes("починаємо легше") };
    };
    expect(await end()).toEqual({ promised: KEEP, eased: false }); // найменша вага, найменше повторів
    await bot.fresh();
    await repo.setStartWeight(OWNER, 1, 50, 8, T0);
    expect(await end()).toEqual({ promised: EASIER, eased: true });
  });

  it("Д4 боліла заміна, якої в програмі немає, - легшого не обіцяємо; збій розрахунку Е3 не забирає", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await repo.setStartWeight(OWNER, 1, 50, 8, T0);
    await repo.setStartWeight(OWNER, 7, 50, 8, T0);
    await bot.start();
    await bot.press("🔁 Замінити");
    await bot.press("Жим ногами");
    await stop("🏁");
    expect(last()).toBe(KEEP);
    await bot.fresh();
    await repo.setStartWeight(OWNER, 1, 50, 8, T0);
    await bot.start();
    await stop();
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((q) => {
      if (q.includes("active_started_at")) throw new Error("D1");
      return prepare(q);
    });
    await bot.tap(bot.dataOf("🏁"));
    expect(bot.view().text.split("\n").slice(1)).toEqual(["Щось із написаного вище про тебе - не чекай: 103 або лікар сьогодні. Повертайся, коли нічого не болить.", KEEP]);
  });

  it("Д4 мʼякша теж заболіла: легше буде вправа програми - обіцяємо", async () => {
    await repo.setStartWeight(OWNER, 1, 50, 8, T0);
    await bot.start();
    for (const b of ["⋯ Ще", "🩹 Болить", "🩹 Дискомфорт", "🔁", "⋯ Ще", "🩹 Болить", "🩹 Дискомфорт", "🏁"]) await bot.press(b);
    expect(last()).toBe(EASIER);
    expect(await all("SELECT level FROM pain_events")).toHaveLength(2);
  });
});

describe("мутанти рецензента й борг N3, N4", () => {
  const lines = () => bot.view().text.split("\n");
  /** Екран, який намалював би таймер відпочинку. */
  const timer = async () => {
    const w = (await repo.getActiveWorkout(OWNER))!;
    const day = (await repo.getWorkoutDay(OWNER, w))!;
    return (await createWorkoutFlow(repo, () => bot.now, undefined, true).exerciseScreen(OWNER, w, day, await repo.getWorkoutSets(OWNER, w.id), null))!.text;
  };

  it("S1 розігрів після [🪶] - від полегшеної ваги, що на екрані", async () => {
    await repo.setStartWeight(OWNER, 1, 60, 8, T0);
    await bot.start();
    const ramp = () => lines().filter((l) => l.includes("Розігрів, без запису"));
    expect(ramp()).toEqual(["<i>Розігрів, без запису: 30 кг × 8, 45 кг × 4</i>"]);
    for (const b of ["⋯ Ще", "🩹 Болить", "🩹 Дискомфорт", "🪶"]) await bot.press(b);
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>45 кг × 6</b>");
    expect(ramp()).toEqual(["<i>Розігрів, без запису: 20 кг × 8, 30 кг × 4</i>"]);
  });

  it("S2 [Коротше] лишає рядок про минулу 🛑", async () => {
    await past({ hurt: 1 });
    bot.now += DAY;
    await bot.say("/trening");
    await bot.press("Коротше");
    expect(bot.view().text).toContain("⏱ Сьогодні коротко");
    expect(lines().slice(1, 3)).toEqual(["🩹 Минулого разу зупинились через самопочуття. Не минуло - тренування почекає.", DOCTOR_FIRST]);
  });

  it("S4 нагадування таймера знає про дискомфорт: легша вага й «теж навантажує», як у /trening", async () => {
    await repo.setStartWeight(OWNER, 2, 50, 8, T0);
    await bot.start();
    for (let i = 0; i < 5; i++) await bot.press("✅"); // присідання й два підходи жиму
    for (const b of ["⋯ Ще", "🩹 Болить", "🩹 Дискомфорт", "🪶"]) await bot.press(b);
    expect(lines()[2]).toBe("Підхід 3/3 · ціль <b>40 кг × 6</b>");
    expect((await timer()).split("\n")[2]).toBe("Підхід 3/3 · ціль <b>40 кг × 6</b>");
    for (let i = 0; i < 5; i++) await bot.press("✅"); // жим, тяга й перший підхід жиму сидячи
    expect(lines()).toContain("🩹 Теж навантажує плечі. Неприємно - пропусти.");
    expect(await timer()).toContain("🩹 Теж навантажує плечі. Неприємно - пропусти.");
  });

  it("S7 мʼякша заміна, яку щойно заборонило обмеження, не записується - і позначки немає", async () => {
    await bot.say("/trening");
    const w = (await workouts())[0]!.id;
    const pain = { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null } as const;
    const slot = async () => (await repo.getWorkoutDay(OWNER, (await repo.getActiveWorkout(OWNER))!))!.slots[0]!.exercise.id;
    await repo.upsertProfile(OWNER, { limits: "knee" }, T0);
    expect(await repo.recordPain(OWNER, w, pain, bot.now, { id: 1, to: 7 })).toBe(false);
    expect([await slot(), await all("SELECT id FROM pain_events")]).toEqual([1, []]);
    await repo.upsertProfile(OWNER, { limits: "" }, T0);
    expect(await repo.recordPain(OWNER, w, pain, bot.now, { id: 1, to: 7 })).toBe(true);
    expect(await slot()).toBe(7);
  });

  const sore = async (...events: [number, "mild" | "sharp"][]) => {
    for (const [hurt, level] of events) {
      await past({ hurt, level });
      bot.now += DAY;
    }
    return train({ tap: true });
  };

  it("N3 🛑 були на кількох вправах - порада називає найсвіжішу", async () => {
    const advice = (name: string) => [`🩹 «${name}»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.`];
    // Вправ дня B в останньому тренуванні немає - 🛑 незакриті.
    expect(await sore([7, "sharp"], [8, "sharp"], [2, "mild"], [4, "mild"])).toEqual(advice("Тяга горизонтального блока"));
    await bot.fresh();
    expect(await sore([8, "sharp"], [7, "sharp"], [2, "mild"], [4, "mild"])).toEqual(advice("Жим ногами"));
  });

  it("N4 🛑 разом із болем в іншій зоні - тиша: ні картки, ні поради", async () => {
    expect(await sore([1, "sharp"], [2, "mild"])).toEqual([]);
  });
});
