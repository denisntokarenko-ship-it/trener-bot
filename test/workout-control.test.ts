// «Зайнято» й «Коротше» (7.3d): критерії P7.9, P7.10 і гонки Г13–Г16 з docs/spec/phase-7-workout.md (Г17 — rest-timer.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prescribeSlot } from "../src/bot/prescribe";
import { createDb } from "../src/db/client";
import { createRepo, type WorkoutDay } from "../src/db/repo";
import { shortPlan, type ShortSlot } from "../src/domain/novelty";
import type { Goal, Level, Limit } from "../src/domain/plan";
import { DAY, T0, createFlowBot, withoutControls, type Button } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";
import { catalog, programOf } from "./novelty-kit";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const active = async () => (await repo.getActiveWorkout(OWNER))!;
const activeDay = async (): Promise<WorkoutDay> => (await repo.getWorkoutDay(OWNER, await active()))!;
const order = async () => (await activeDay()).slots.map((s) => s.id);
const plan = async () => (await activeDay()).slots.map((s) => [s.id, s.sets, s.planSets]);
const setCount = async () => (await all<{ n: number }>("SELECT COUNT(*) AS n FROM workout_sets"))[0]!.n;
const program = () => all("SELECT * FROM program_exercises ORDER BY id");
const labels = () => bot.view().buttons.map((b) => b.text);
const rowsOf = (n = -1): Button[][] => {
  const shown = bot.tg.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(n)!;
  return (shown.payload.reply_markup as { inline_keyboard: Button[][] } | undefined)?.inline_keyboard ?? [];
};
/** Тренування дня A напряму: `short` — коротке; `reps(слот)` — повтори підходів, типово призначені. */
async function dayA(o: { short?: boolean; effort?: number; reps?: (slotId: number, target: number) => number; rate?: "tap" } = {}): Promise<number> {
  const day = (await repo.getProgramDay(OWNER, "A"))!;
  const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
  if (o.short) await bot.tap(`b:${w.id}`);
  for (const s of (await activeDay()).slots) {
    if (s.sets === 0) continue;
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    for (let n = 1; n <= s.sets; n++)
      expect(await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg: p.weightKg, reps: o.reps?.(s.id, p.targetReps) ?? p.targetReps, prescribedWeightKg: p.weightKg, prescribedReps: p.targetReps, skipped: false })).toBe(true);
  }
  if (o.rate === "tap") await bot.tap(`f:${w.id}:${o.effort ?? 3}`);
  else expect(await repo.finishWorkout(OWNER, w.id, o.effort ?? 3, bot.now)).toBe(true);
  bot.now += 3 * DAY;
  return w.id;
}
/** Що призначено слоту дня A наступного разу. */
async function next(slotId: number): Promise<[number, number]> {
  const s = (await repo.getProgramDay(OWNER, "A"))!.slots.find((x) => x.id === slotId)!;
  const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
  return [p.weightKg, p.targetReps];
}

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
});
afterEach(() => {
  const names = new Set([...catalog.values()].map((e) => `кнопка довша за 24 символи: ${(e as unknown as { nameUk: string }).nameUk}`));
  expect(outgoingProblems(bot.tg.calls).filter((x) => !names.has(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("P7.9 зайнятий тренажер", () => {
  it("P7.9.1 [⋯ Ще] → [⏳]: слот іде в кінець, програма й наступне тренування — у звичному порядку", async () => {
    const before = await program();
    await bot.start();
    await bot.press("+1");
    const screen = bot.view().text;
    await bot.press("⋯ Ще");
    expect(bot.view().text).toBe("⏳ <b>Зайнято чи незручно зараз?</b>\nПрисідання зі штангою: зроби цю вправу останньою або візьми схожу.");
    expect(rowsOf().map((r) => r.map((b) => b.text))).toEqual([["⏳ Зробити пізніше"], ["🩹 Болить"], ["🔁 Замінити"], ["↩️ Назад"]]);
    await bot.press("↩️ Назад");
    expect(bot.view().text).toBe(screen); // вибір +1 не загубився
    await bot.press("⋯ Ще");
    await bot.press("⏳");
    expect(bot.answer()).toBe("Гаразд, повернемось до неї пізніше");
    expect(await order()).toEqual([2, 3, 4, 5, 1]);
    expect(bot.view().text).toContain("вправа 1/5");
    expect(bot.view().text).toContain("Жим лежачи");
    await bot.finish();
    expect((await all<{ e: number }>("SELECT exercise_id AS e FROM workout_sets ORDER BY id")).at(-1)).toEqual({ e: 1 });
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    expect(bot.view().text).toContain("Підходів: <b>14 з 14</b>");
    expect(bot.view().text).not.toContain("⏱ Коротке");
    expect(await program()).toEqual(before);
    bot.now += 3 * DAY;
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    expect(await order()).toEqual([1, 2, 3, 4, 5]);
  }, 30_000);

  it.each(["✅", "⚖️ Вага", "🔁 Замінити", "⏭", "+1", "Техніка", "⋯ Ще"])("P7.9.2, Г15 стара кнопка «%s» відкладеної вправи — 0 рядків, поточна вправа", async (name) => {
    await bot.start();
    const old = bot.dataOf(name);
    await bot.press("⋯ Ще");
    await bot.press("⏳");
    await bot.tap(old);
    expect(bot.answer()).toBe("Кнопка застаріла");
    expect(bot.view().text).toContain("Жим лежачи");
    expect(await setCount()).toBe(0);
    expect((await active()).awaitInput).toBe(null);
  });

  it("P7.9.2 вагу чекали для відкладеної вправи — текст у нову не потрапляє", async () => {
    await bot.start();
    const more = bot.dataOf("⋯ Ще");
    await bot.press("⚖️ Вага");
    expect((await active()).awaitInput).not.toBe(null);
    await bot.tap(more);
    await bot.press("⏳");
    expect((await active()).awaitInput).toBe(null);
    await bot.say("60");
    expect(await setCount()).toBe(0);
    // Те саме, коли очікування записалось уже після перестановки (паралельне натискання «Вага»).
    const w = await active();
    await repo.setAwaitInput(OWNER, w.id, JSON.stringify({ p: 1, e: 1, n: 1, r: 8, m: 7 }));
    await bot.say("60");
    expect(await setCount()).toBe(0);
    expect(bot.view().text).toContain("Жим лежачи");
    expect(bot.view().text).not.toContain("60 кг");
  });

  it("P7.9.3, Г13 [⏳] двічі, послідовно й разом — один зсув; з іншою position чи підходом у слоті — 0 змін", async () => {
    await bot.start();
    await bot.press("⋯ Ще");
    const later = bot.dataOf("⏳");
    await Promise.all([bot.tap(later), bot.tap(later)]);
    expect(await order()).toEqual([2, 3, 4, 5, 1]);
    await bot.tap(later);
    expect(bot.answer()).toBe("Кнопка застаріла");
    expect(await order()).toEqual([2, 3, 4, 5, 1]);
    const w = await active();
    expect(await repo.postponeSlot(OWNER, w.id, 2, 1)).toBe(false); // position слота 2 — уже 2 зі старого порядку
    await bot.press("✅");
    await bot.press("⋯ Ще");
    expect(labels()).toEqual(["🩹 Болить", "↩️ Назад"]); // 8.2a: меню є завжди, відкласти почату вправу не можна
    expect(await repo.postponeSlot(OWNER, w.id, 2, 2)).toBe(false); // Г14: підхід записано першим
    expect(await repo.postponeSlot(222, w.id, 3, 3)).toBe(false);
    await bot.tap(`d:${w.id}:2`);
    await bot.tap(`d:${w.id}:4`); // не поточний слот
    expect(await order()).toEqual([2, 3, 4, 5, 1]);
  });

  it("Г14 відклали першими — ✅, що читало старий порядок, не записує", async () => {
    await bot.start();
    const w = await active();
    expect(await repo.postponeSlot(OWNER, w.id, 1, 1)).toBe(true);
    expect(await repo.upsertSet(OWNER, { workoutId: w.id, position: 1, programExerciseId: 1, exerciseId: 1, setNo: 1, weightKg: 60, reps: 8, prescribedWeightKg: 60, prescribedReps: 8, skipped: false })).toBe(false);
  });

  it("P7.9.5 тренування без знімка — знімок дописано, підходи на місці", async () => {
    await bot.start();
    for (let i = 0; i < 3; i++) await bot.press("✅");
    await run("DELETE FROM workout_slots");
    await bot.press("⋯ Ще");
    await bot.press("⏳");
    expect(await order()).toEqual([1, 3, 4, 5, 2]);
    expect(await setCount()).toBe(3);
    expect(await plan()).toEqual([[1, 3, 3], [3, 3, 3], [4, 2, 2], [5, 3, 3], [2, 3, 3]]);
    expect(bot.view().text).toContain("вправа 2/5");
  });

  it("P7.9.6 остання вправа — у [⋯ Ще] немає [⏳]; старе [⏳] нічого не робить", async () => {
    await bot.start();
    for (let i = 0; i < 4; i++) await bot.press("⏭");
    expect(bot.view().text).toContain("вправа 5/5");
    await bot.press("⋯ Ще");
    expect(labels()).toEqual(["🩹 Болить", "🔁 Замінити", "↩️ Назад"]);
    await bot.tap(`d:${(await active()).id}:5`);
    expect(bot.answer()).toBe("Кнопка застаріла");
    expect(await order()).toEqual([1, 2, 3, 4, 5]);
  });

  it("розбір «Чому ця вправа» після перестановки рахує вправи так само, як екран", async () => {
    await bot.start();
    await bot.press("⋯ Ще");
    await bot.press("⏳");
    await bot.press("🔁 Замінити");
    await bot.tap(bot.view().buttons.find((b) => b.callback_data?.startsWith("y:"))!.callback_data!);
    expect(bot.view().text).toContain("вправа 1/5");
    await bot.press("❓");
    expect(bot.view().text).toContain("вправа 1 з 5");
  });
});

describe("P7.10 коротке тренування", () => {
  it("P7.10.1 день A: присідання 3, жим 2, «вправа 1/2»; після п'яти підходів — оцінка й рядок у підсумку", async () => {
    await bot.say("/trening");
    expect(rowsOf().map((r) => r.map((b) => b.text))).toEqual([["✅ Розминку зроблено", "⏭ Пропустити"], ["⏱ Коротше, до 25 хв"]]);
    expect(bot.view().text.endsWith("\nМало часу чи сил? Зробимо головне.")).toBe(true);
    const warmup = bot.view().text;
    await bot.press("⏱");
    expect(await plan()).toEqual([[1, 3, 3], [2, 2, 3], [3, 0, 3], [4, 0, 2], [5, 0, 3]]);
    // Розминка лишається на екрані, лише третьої кнопки вже немає.
    expect(bot.view().text).toBe(warmup.replace("Мало часу чи сил? Зробимо головне.", "⏱ Сьогодні коротко, до 25 хв: <b>Присідання зі штангою, Жим лежачи</b>"));
    expect(rowsOf().map((r) => r.map((b) => b.text))).toEqual([["✅ Розминку зроблено", "⏭ Пропустити"]]);
    await bot.press("✅ Розминку");
    expect(bot.view().text).toContain("вправа 1/2");
    for (let i = 0; i < 5; i++) await bot.press("✅");
    expect(bot.view().text).toContain("Готово!");
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    expect(bot.view().text).toContain("Складність: <b>3/5</b>\n⏱ Коротке тренування: робимо головне.");
    expect(bot.view().text).toContain("Підходів: <b>5 з 5</b>");
    expect(bot.view().text).toContain("Наступне тренування: <b>Все тіло B")
  });

  it("P7.10.2 будь-який план анкети: ≤ 25 хв, дві вправи й більше, слот не більший, ніж у програмі", () => {
    // Хвилини пораховано тут наново: розминка 10 хв, підхід 40/80 с, відпочинок 120/90 с, перехід 30 с.
    const minutes = (slots: readonly ShortSlot[], sets: ReadonlyMap<number, number>): number =>
      Math.ceil(10 + slots.reduce((t, s) => t + (sets.get(s.id) ? sets.get(s.id)! * ((s.kind === "compound" ? 120 : 90) + (s.unilateral ? 80 : 40)) + 30 : 0), 0) / 60);
    let days = 0;
    for (const goal of ["muscle", "strength", "health", "lose_fat"] as Goal[])
      for (const level of ["novice", "mid", "adv"] as Level[])
        for (const daysPerWeek of [2, 3, 4, 5])
          for (const sessionMin of [30, 60, 90])
            for (const place of ["gym", "home"] as const)
              for (const limits of [[], ["knee"], ["back"], ["shoulder"], ["wrist"], ["knee", "back", "shoulder", "wrist"]] as Limit[][])
                for (const day of programOf({ goal, level, daysPerWeek, sessionMin, place, limits }) ?? []) {
                  const slots = day.slots.map((s): ShortSlot => ({ id: s.id, planSets: s.sets, kind: catalog.get(s.exerciseId)!.kind, unilateral: catalog.get(s.exerciseId)!.unilateral }));
                  for (const cut of [new Set<number>(), new Set([slots[1]!.id])]) {
                    const sets = shortPlan(slots, cut);
                    const why = JSON.stringify({ goal, level, daysPerWeek, sessionMin, place, limits, slots, sets: [...sets] });
                    expect(minutes(slots, sets), why).toBeLessThanOrEqual(25);
                    expect([...sets.values()].filter((n) => n > 0).length, why).toBeGreaterThanOrEqual(2);
                    for (const s of slots) expect(sets.get(s.id)!, why).toBeLessThanOrEqual(s.planSets);
                  }
                  days++;
                }
    expect(days).toBeGreaterThan(1000);
  });

  it("менше двох базових — добираємо за порядком; лишився час — ще вправа по два підходи", () => {
    const slot = (id: number, planSets: number, kind: "compound" | "accessory"): ShortSlot => ({ id, planSets, kind });
    expect([...shortPlan([slot(1, 3, "accessory"), slot(2, 3, "compound"), slot(3, 3, "accessory")], new Set())]).toEqual([[1, 2], [2, 3], [3, 0]]);
    expect([...shortPlan([slot(1, 2, "accessory"), slot(2, 2, "accessory"), slot(3, 3, "accessory"), slot(4, 3, "accessory")], new Set())]).toEqual([[1, 2], [2, 2], [3, 2], [4, 0]]);
    expect([...shortPlan([slot(1, 3, "compound")], new Set())]).toEqual([[1, 3]]);
  });

  it("P7.10.3 скорочена сесія — не крок ні вгору, ні вниз; друга поспіль уже рахується", async () => {
    await repo.setStartWeight(OWNER, 2, 65, 6, T0);
    expect(await next(2)).toEqual([65, 6]);
    // Жим (слот 2) скорочено 3 → 2, доки слот 1 має повну сесію; далі черга міняється, тож скорочення ставимо самі.
    const short = async (reps: number) => {
      const day = (await repo.getProgramDay(OWNER, "A"))!;
      const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
      expect(await repo.shortenWorkout(OWNER, w.id, new Map([[1, 0], [2, 2], [3, 0], [4, 0], [5, 0]]))).toBe(true);
      for (const n of [1, 2]) await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: 2, exerciseId: 2, setNo: n, weightKg: 65, reps, prescribedWeightKg: 65, prescribedReps: 6, skipped: false });
      await repo.finishWorkout(OWNER, w.id, 3, bot.now);
      bot.now += 3 * DAY;
    };
    const full = async (reps: number) => dayA({ reps: (id, t) => (id === 2 ? reps : t) });
    await full(6);
    const usual = await next(2);
    await short(10);
    expect(await next(2)).toEqual(usual);
    await short(10);
    expect(await next(2)).toEqual([70, 6]);
    await bot.fresh();
    await repo.setStartWeight(OWNER, 2, 65, 6, T0);
    await full(6);
    await short(5);
    expect(await next(2)).toEqual(usual);
    await short(5);
    expect(await next(2)).toEqual([65, 6]);
    await short(5);
    expect((await next(2))[0]).toBeLessThan(65); // дві невдачі — звичайне розвантаження
  });

  it("P7.10.4 перша сесія вправи скорочена, 40 × 8, 8 — далі 40 × 9, а не мінімальна вага", async () => {
    await repo.setStartWeight(OWNER, 2, 40, 8, T0);
    await dayA({ short: true, reps: (id, t) => (id === 2 ? 8 : t) });
    expect(await all("SELECT sets, plan_sets FROM workout_slots WHERE program_exercise_id = 2")).toEqual([{ sets: 2, plan_sets: 3 }]);
    expect(await next(2)).toEqual([40, 9]);
  });

  it("P7.10.5, Г16 є підхід — 0 змін і «Тренування вже йде»; повтор до підходів — ті самі підходи", async () => {
    await bot.say("/trening");
    const short = bot.dataOf("⏱");
    await Promise.all([bot.tap(short), bot.tap(short)]);
    const cut = await plan();
    expect(cut.map((x) => x[1])).toEqual([3, 2, 0, 0, 0]);
    await bot.tap(short);
    expect(await plan()).toEqual(cut);
    await bot.press("Пропустити");
    await bot.press("✅");
    await bot.tap(short);
    expect(bot.answer()).toBe("Тренування вже йде");
    expect(bot.view().text).toContain("Підхід 2/3");
    expect(await plan()).toEqual(cut);
    // Повне тренування, у якому підхід записано першим.
    await bot.fresh();
    await bot.start();
    await bot.press("✅");
    const w = await active();
    await bot.tap(`b:${w.id}`);
    expect(bot.answer()).toBe("Тренування вже йде");
    expect(await repo.shortenWorkout(OWNER, w.id, new Map([[1, 1]]))).toBe(false);
    expect(await repo.shortenWorkout(222, w.id, new Map([[2, 1]]))).toBe(false);
    expect((await plan()).every(([, sets, planned]) => sets === planned)).toBe(true);
  });

  it("P7.10.6 п'ятірка після короткого не знімає підходу; картки немає, а в лічильник блоку воно йде", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await dayA({ effort: 5 });
    const before = await program();
    const sent = bot.tg.calls.filter((c) => c.method === "sendMessage").length;
    await dayA({ short: true, effort: 5, rate: "tap" });
    expect(await program()).toEqual(before);
    expect(bot.view().text).not.toContain("➖");
    await dayA({ effort: 5, rate: "tap" }); // а повне з п'ятіркою — друга п'ятірка поспіль
    expect(await program()).not.toEqual(before);
    expect(bot.tg.calls.filter((c) => c.method === "sendMessage")).toHaveLength(sent);
    for (let i = 0; i < 9; i++) await dayA({ reps: () => 7 + (i % 2) });
    await dayA({ short: true, rate: "tap" }); // 13-те: блок минув, та після короткого не питаємо
    expect(await all("SELECT id FROM novelty_offers")).toEqual([]);
    await dayA({ rate: "tap" });
    expect(bot.view().text).toContain("14 тренувань позаду");
  }, 30_000);

  it("P7.9.7, P7.10.7 кнопок не натискали — решта клавіатури й тексти ті самі, що без новизни", async () => {
    bot.noveltyEnabled = false;
    const off = await bot.play();
    bot.noveltyEnabled = true;
    const on = await bot.play();
    expect(JSON.stringify(on)).toContain("⋯ Ще");
    expect(withoutControls(on)).toEqual(withoutControls(off));
    expect(await all("SELECT COUNT(*) AS n FROM workout_slots WHERE sets <> plan_sets")).toEqual([{ n: 0 }]);
  }, 30_000);

  it("P7.3.7 вимкнено — «Коротше» й [⏳] немає, старі «неактуально», 0 змін", async () => {
    bot.noveltyEnabled = false;
    await bot.say("/trening");
    expect(rowsOf()).toHaveLength(1);
    expect(bot.view().text).not.toContain("Мало часу");
    await bot.press("Пропустити");
    await bot.press("⋯ Ще");
    expect(labels()).toEqual(["🩹 Болить", "🔁 Замінити", "↩️ Назад"]);
    const w = await active();
    for (const data of [`b:${w.id}`, `d:${w.id}:1`]) {
      const shown = bot.view().text;
      await bot.tap(data);
      expect(bot.answer(), data).toBe("Це вже неактуально");
      expect(bot.view().text).toBe(shown);
    }
    expect(await plan()).toEqual([[1, 3, 3], [2, 3, 3], [3, 3, 3], [4, 2, 2], [5, 3, 3]]);
  });

  it.each([
    [3, 3, [60, 10], [65, 6]],
    [4, 3, [65, 9], [65, 9]],
    [4, 4, [65, 9], [65, 9]],
    [5, 5, [65, 9], [65, 9]],
  ])("P7.10.8 вісім коротких днів поспіль, опори %i і %i підходів — ростуть обидві", async (a, b, squat, bench) => {
    await run("UPDATE program_exercises SET sets = ? WHERE id = 1", a);
    await run("UPDATE program_exercises SET sets = ? WHERE id = 2", b);
    for (const id of [1, 2]) await repo.setStartWeight(OWNER, id, 60, 6, T0);
    for (let i = 0; i < 8; i++) await dayA({ short: true });
    expect([await next(1), await next(2)]).toEqual([squat, bench]);
    const full = await all<{ slot: number; n: number }>("SELECT program_exercise_id AS slot, COUNT(*) AS n FROM workout_slots WHERE sets = plan_sets AND sets > 0 GROUP BY 1 ORDER BY 1");
    expect(full).toEqual(a === 3 ? [{ slot: 1, n: 4 }, { slot: 2, n: 4 }] : b === 3 ? full : []);
  }, 30_000);

  it("черга повних підходів: коротке тренування, яке кинули без підходів, її не збиває", async () => {
    await dayA({ short: true }); // присідання повні, жим скорочено
    await bot.say("/trening");
    await repo.finishWorkout(OWNER, (await active()).id, 3, bot.now); // день B — не рахується
    await run("UPDATE workouts SET status = 'abandoned', effort = NULL WHERE id = 2");
    const { workout: w } = (await repo.startWorkout(OWNER, 1, bot.now))!;
    await bot.tap(`b:${w.id}`);
    expect((await plan()).map((x) => x[1])).toEqual([2, 3, 0, 0, 0]);
    bot.now += 5 * 60 * 60_000;
    await repo.abandonStale(OWNER, bot.now); // не зробили жодного підходу
    const { workout: again } = (await repo.startWorkout(OWNER, 1, bot.now))!;
    await bot.tap(`b:${again.id}`);
    expect((await plan()).map((x) => x[1])).toEqual([2, 3, 0, 0, 0]);
  });

  it("день B: друга вправа — з іншої половини тіла, а не другий день ніг; відкладені вправи вибору не міняють", async () => {
    const b = async () => (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "B"))!.id, bot.now))!.workout;
    const w = await b();
    expect(await repo.postponeSlot(OWNER, w.id, 6, 1)).toBe(true);
    await bot.tap(`b:${w.id}`);
    expect(bot.view().text).toContain("<b>Тяга горизонтального блока, Румунська тяга зі штангою</b>");
    expect((await plan()).filter((x) => x[1]! > 0)).toEqual([[8, 2, 3], [6, 3, 3]]);
    const lower = (id: number, l: boolean): ShortSlot => ({ id, planSets: 3, kind: "compound", lower: l });
    const kept = (slots: ShortSlot[]) => [...shortPlan(slots, new Set())].filter(([, n]) => n > 0).map(([id]) => id);
    expect(kept([lower(1, true), lower(2, true), lower(3, false)])).toEqual([1, 3]);
    expect(kept([lower(1, false), lower(2, false), lower(3, true)])).toEqual([1, 3]);
    expect(kept([lower(1, true), lower(2, true), lower(3, true)])).toEqual([1, 2]);
  });

  it("черга повних підходів — за тим самим днем: скорочене в дні A не чіпає дня B; забута оцінка й наступний день — як завжди", async () => {
    const short = async (): Promise<number[]> => {
      await bot.say("/trening");
      await bot.press("⏱");
      const sets = (await plan()).map((x) => x[1]!).filter((n) => n > 0);
      await bot.press("Пропустити");
      await bot.finish();
      await bot.tap(bot.view().buttons[2]!.callback_data!);
      bot.now += 3 * DAY;
      return sets;
    };
    // A, B, A, B: у кожному дні перша й друга вправи по черзі мають три підходи.
    expect([await short(), await short(), await short(), await short()]).toEqual([[3, 2], [3, 2], [2, 3], [2, 3]]);
  });

  it("день уже влазить у 25 хв — «Коротше» не пропонуємо", async () => {
    await run("UPDATE program_exercises SET sets = 2 WHERE id = 1");
    await run("UPDATE program_exercises SET sets = 1 WHERE id IN (2, 3, 4)");
    await run("DELETE FROM program_exercises WHERE id IN (4, 5)");
    await bot.say("/trening");
    expect(rowsOf()).toHaveLength(1);
    expect(bot.view().text).not.toContain("Мало часу");
  });

  it("після короткого дня екран не бреше: показано справді останні підходи й чесну причину", async () => {
    await repo.setStartWeight(OWNER, 2, 40, 10, T0);
    await dayA({ reps: (id, t) => (id === 2 ? 10 : t) });
    await dayA({ short: true, reps: (id, t) => (id === 1 ? 6 : t) }); // жим 45 × 6, 6
    const screen = async () => {
      await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
      await bot.say("/trening");
      await bot.press("⏭");
      return bot.view().text;
    };
    expect(await screen()).toContain("ціль <b>45 кг × 6</b>\n<i>Минулого разу: 45 × 6, 6</i>\n<i>Було коротко, тож ціль та сама</i>");
  });

  it("у короткий день людина сама взяла більшу вагу — вона лишається; меншу — ні", async () => {
    const after = async (weight: number): Promise<[number, number]> => {
      await bot.fresh();
      await repo.setStartWeight(OWNER, 2, 40, 10, T0);
      await dayA({ reps: (id, t) => (id === 2 ? 10 : t) });
      const { workout: w } = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!;
      await bot.tap(`b:${w.id}`);
      for (const n of [1, 2]) await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: 2, exerciseId: 2, setNo: n, weightKg: weight, reps: 8, prescribedWeightKg: 45, prescribedReps: 6, skipped: false });
      await repo.finishWorkout(OWNER, w.id, 3, bot.now);
      bot.now += 3 * DAY;
      const state = (await repo.setNovelty(OWNER, "some", T0), await repo.getNoveltyState(OWNER))!.sessions.get(2)!;
      expect(state).toHaveLength(weight > 45 ? 2 : 1);
      return next(2);
    };
    expect(await after(55)).toEqual([55, 9]);
    expect(await after(40)).toEqual([45, 6]);
  });

  it("закрите тренування не відкладається й не скорочується; «Коротше» знімає очікування ваги", async () => {
    await bot.start();
    const w = await active();
    await bot.press("⚖️ Вага");
    await bot.tap(`b:${w.id}`);
    expect((await active()).awaitInput).toBe(null);
    await run("UPDATE workouts SET status = 'abandoned', finished_at = 1");
    const before = await all("SELECT * FROM workout_slots ORDER BY position");
    expect(await repo.postponeSlot(OWNER, w.id, 1, 1)).toBe(false);
    expect(await repo.shortenWorkout(OWNER, w.id, new Map([[1, 1], [2, 1]]))).toBe(false);
    expect(await all("SELECT * FROM workout_slots ORDER BY position")).toEqual(before);
  });

  it("замін немає — меню [⋯ Ще] їх і не обіцяє", async () => {
    await run("DELETE FROM exercise_substitutes");
    await bot.start();
    await bot.press("⋯ Ще");
    expect(bot.view().text).toBe("⏳ <b>Зайнято чи незручно зараз?</b>\nПрисідання зі штангою: зроби цю вправу останньою.");
    expect(labels()).toEqual(["⏳ Зробити пізніше", "🩹 Болить", "↩️ Назад"]);
  });

  it("P7.10.9 тренування без знімка — «Коротше» дописує його для всіх слотів", async () => {
    await bot.say("/trening");
    await run("DELETE FROM workout_slots");
    await bot.press("⏱");
    expect(await all("SELECT program_exercise_id AS p, sets, plan_sets FROM workout_slots ORDER BY position")).toEqual([
      { p: 1, sets: 3, plan_sets: 3 }, { p: 2, sets: 2, plan_sets: 3 }, { p: 3, sets: 0, plan_sets: 3 }, { p: 4, sets: 0, plan_sets: 2 }, { p: 5, sets: 0, plan_sets: 3 },
    ]);
  });

  it("P7.10.10 свіжа вправа в короткий день — назад до звичної; наступного разу та сама новинка", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await bot.say("/trening");
    const fresh = await all("SELECT program_exercise_id AS slot, exercise_id AS e FROM workout_slots WHERE fresh = 1");
    expect(fresh).toHaveLength(1);
    await bot.press("⏱");
    expect(await all("SELECT COUNT(*) AS n FROM workout_slots WHERE fresh = 1")).toEqual([{ n: 0 }]);
    expect((await activeDay()).slots.every((s) => s.exercise.id === s.base.id)).toBe(true);
    await bot.press("Пропустити");
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    bot.now += 3 * DAY;
    await bot.start(); // день B
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    bot.now += 3 * DAY;
    await bot.say("/trening");
    expect(await all("SELECT program_exercise_id AS slot, exercise_id AS e FROM workout_slots WHERE fresh = 1 AND workout_id = (SELECT MAX(id) FROM workouts)")).toEqual(fresh);
  });
});

describe("7.3d, рев'ю: причина після короткого дня, «важча» сесія", () => {
  type Done = [weightKg: number, reps: number] | "skip";
  const dayOfA = async () => (await repo.getProgramDay(OWNER, "A"))!;
  const exerciseOf = async (slotId: number) => (await dayOfA()).slots.find((x) => x.id === slotId)!;
  /** Тренування дня A лише зі слотом `slotId`: `done` — підходи, `prescribed` — що було на екрані; `cut` — скорочене до стількох підходів. */
  async function session(slotId: number, done: readonly Done[], prescribed: [number, number], o: { cut?: boolean } = {}): Promise<void> {
    const day = await dayOfA();
    const exerciseId = (await exerciseOf(slotId)).exercise.id;
    const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
    if (o.cut) expect(await repo.shortenWorkout(OWNER, w.id, new Map(day.slots.map((s) => [s.id, s.id === slotId ? done.length : 0])))).toBe(true);
    for (const [i, set] of done.entries())
      expect(await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: slotId, exerciseId, setNo: i + 1, weightKg: set === "skip" ? null : set[0], reps: set === "skip" ? null : set[1], prescribedWeightKg: prescribed[0], prescribedReps: prescribed[1], skipped: set === "skip" })).toBe(true);
    expect(await repo.finishWorkout(OWNER, w.id, 3, bot.now)).toBe(true);
    bot.now += 3 * DAY;
  }
  /** Екран вправи на місці `place` у дні `code`: тренування відкрите напряму, тож /trening показує вправу без розминки. */
  async function screenAt(code: string, place: number): Promise<string> {
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, code))!.id, bot.now);
    await bot.say("/trening");
    for (let i = 1; i < place; i++) await bot.press("⏭");
    return bot.view().text;
  }
  const prescription = async (slotId: number) => {
    const slot = await exerciseOf(slotId);
    return prescribeSlot(repo, OWNER, slot.exercise, slot, bot.now, true);
  };
  const full = (weight: number, reps: number): Done[] => [[weight, reps], [weight, reps], [weight, reps]];

  it("Д7: після паузи утримували 40 × 12, скорочено — тепер 45 × 8, тож «тож ціль та сама» не кажемо; пауза рахується від скороченої сесії", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await session(3, full(40, 12), [40, 12]);
    for (let i = 0; i < 9; i++) await session(1, full(60, 8), [60, 8]); // 30 днів без тяги, але не без тренувань
    expect(await next(3)).toEqual([40, 12]);
    await session(3, [[40, 12], [40, 12]], [40, 12], { cut: true });
    expect(await next(3)).toEqual([45, 8]); // `latestAt`: вправу робили три дні тому, паузи вже немає
    const text = await screenAt("A", 3);
    expect(text).toContain("ціль <b>45 кг × 8</b>\n<i>Минулого разу: 40 × 12, 12</i>");
    expect(text).not.toMatch(/<i>Минулого разу: [^<]*<\/i>\n<i>(?!Розігрів)/); // причини немає; розігрів — не причина
  }, 30_000);

  it("Д7: вправа в двох днях з різними повторами — у дні з іншими повторами причини немає", async () => {
    const lat = (await exerciseOf(3)).exercise.id;
    await run("UPDATE program_exercises SET exercise_id = ?, rep_min = 12, rep_max = 15 WHERE id = 10", lat);
    await session(3, full(40, 10), [40, 10]);
    await session(3, [[40, 11], [40, 11]], [40, 11], { cut: true });
    expect(await screenAt("A", 3)).toContain("<i>Було коротко, тож ціль та сама</i>");
    await repo.abandonStale(OWNER, bot.now + DAY);
    const text = await screenAt("B", 5);
    expect(text).toContain("40 кг × 12</b>\n<i>Минулого разу: 40 × 11, 11</i>");
    expect(text).not.toContain("коротко");
  });

  it.each([
    [40, 11, true],
    [35, 11, false],
    [40, 12, false],
  ])("Д7: на скороченій було %i × %i, тепер ціль 40 × 11 — причина є: %s", async (weight, reps, shown) => {
    await session(3, full(40, 10), [40, 10]);
    await session(3, [[weight, reps], [weight, reps]], [weight, reps], { cut: true });
    expect(await next(3)).toEqual([40, 11]);
    const text = await screenAt("A", 3);
    expect(text).toContain(`<i>Минулого разу: ${weight} × ${reps}, ${reps}</i>`); // екран саме цієї вправи
    expect(text.includes("<i>Було коротко, тож ціль та сама</i>")).toBe(shown);
  });

  it("Д9: після перерви причина — повернення, хоч на скороченій було те саме", async () => {
    await session(2, full(40, 10), [40, 10]);
    bot.now += 17 * DAY;
    const eased = await next(2);
    await session(2, [eased, eased], eased, { cut: true });
    const p = await prescription(2);
    expect([p.reason, p.short, p.weightKg, p.targetReps]).toEqual(["return", { weightKg: eased[0], reps: eased[1] }, ...eased]);
    expect(await screenAt("A", 2)).not.toContain("коротко");
  });

  it("Д9: «давно не робив» рахуємо від справді останньої сесії, а не від останньої зарахованої", async () => {
    await session(3, full(40, 10), [40, 10]);
    bot.now += 32 * DAY;
    await session(3, [[40, 11], [40, 11]], [40, 11], { cut: true });
    expect((await prescription(3)).why).toEqual({ code: "back", weeks: 0 });
  });

  it("Д9: сесія з більшою вагою в короткий день лишається неповною — підходів стільки, як у програмі", async () => {
    await session(2, full(40, 10), [40, 10]);
    await session(2, [[55, 10], [55, 10]], [45, 6], { cut: true });
    // Два підходи з двох по 10 дали б +5 кг; з двох із трьох — та сама вага.
    expect(await next(2)).toEqual([55, 10]);
  });

  it.each([
    ["80 × 2, потім 50 × 10: відступив — не важча", [[80, 2], [45, 10]], false],
    ["45, потім 55: закінчив важче", [[45, 8], [55, 8]], true],
    ["55, потім пропуск: пропуск не рахується", [[55, 8], "skip"], true],
  ] as [string, Done[], boolean][])("Д8: %s", async (_name, done, heavier) => {
    await repo.setNovelty(OWNER, "some", T0);
    await session(2, full(40, 10), [40, 10]);
    await session(2, done, [45, 6], { cut: true });
    expect((await repo.getNoveltyState(OWNER))!.sessions.get(2)!).toHaveLength(heavier ? 2 : 1);
    expect((await repo.getExerciseHistory(OWNER, (await exerciseOf(2)).exercise.id, 12, "skip"))).toHaveLength(heavier ? 2 : 1);
  });
});
