// Картки після оцінки й ±1 підхід (7.3c): критерії P7.2.1, P7.2.5, P7.3.4, P7.5-P7.7 з docs/spec/phase-7-criteria.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prescribeSlot } from "../src/bot/prescribe";
import { createDb } from "../src/db/client";
import { createRepo, type WorkoutDaySlot } from "../src/db/repo";
import { DAY, MIN, T0, createFlowBot } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";
import { idOf } from "./novelty-kit";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const offers = () => all<{ kind: string; status: string }>("SELECT kind, status FROM novelty_offers ORDER BY id");
const program = () => all<{ id: number; exercise_id: number; sets: number }>("SELECT id, exercise_id, sets FROM program_exercises ORDER BY id");
const exercises = async () => (await program()).map((x) => x.exercise_id);
const setsOf = async (id: number) => (await program()).find((x) => x.id === id)!.sets;
const sent = () => bot.tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
const buttons = () => bot.view().buttons.map((b) => b.text);

type Rows = (slot: WorkoutDaySlot, n: number) => { weight: number; reps: number } | null;
/** Повтори «вгору-вниз» у кожному дні: ні росту двічі поспіль, ні застою. */
const wave = (n: number): number => 7 + (Math.floor(n / 2) % 2);
/** Рівна робота без росту: застій можливий лише там, де тест його просить. */
const steady: Rows = (_s, n) => ({ weight: 40, reps: wave(n) });

/** Тренування наступного дня: підходи — напряму, оцінка — кнопкою, коли `rate` не вимкнено. */
async function workout(n: number, rows: Rows = steady, o: { effort?: number; tap?: boolean; cut?: boolean } = {}): Promise<number> {
  const day = (await repo.getProgramDay(OWNER, n % 2 ? "B" : "A"))!;
  const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
  for (const slot of (await repo.getWorkoutDay(OWNER, w))!.slots)
    for (let i = 1; i <= slot.sets; i++) {
      const r = rows(slot, n);
      expect(
        await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: i, weightKg: r?.weight ?? null, reps: r?.reps ?? null, prescribedWeightKg: r?.weight ?? 40, prescribedReps: 8, skipped: !r }),
      ).toBe(true);
    }
  // Скорочений слот: за програмою підходів було більше.
  if (o.cut) await run("UPDATE workout_slots SET plan_sets = plan_sets + 1 WHERE workout_id = ? AND position = 1", w.id);
  bot.now += 40 * MIN;
  if (o.tap) await bot.tap(`f:${w.id}:${o.effort ?? 3}`);
  else expect(await repo.finishWorkout(OWNER, w.id, o.effort ?? 3, bot.now)).toBe(true);
  bot.now += 2 * DAY;
  return w.id;
}
/** `count` тренувань поспіль (A, B, A…), останнє оцінено кнопкою. */
async function series(count: number, rows: Rows = steady, o: { effort?: number; from?: number } = {}): Promise<void> {
  const from = o.from ?? 0;
  for (let n = from; n < from + count; n++) await workout(n, rows, { ...o, tap: n === from + count - 1 });
}

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
  await repo.setNovelty(OWNER, "some", T0);
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls)).toEqual([]);
  vi.restoreAllMocks();
});

describe("P7.5 оновлення блоку", () => {
  it("P7.5.1, P7.5.2 після 12-го тренування — картка з двома варіантами; наступна — ще через 12", async () => {
    await series(11);
    expect(await offers()).toEqual([]);
    await series(1, steady, { from: 11 });
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    expect(bot.view().text).toBe(
      [
        "🔄 <b>12 тренувань позаду</b>",
        "Виросло: Підйом ніг у висі 7 → 8 повт.",
        "Оновимо допоміжні вправи? Базові лишаються.",
        "<i>Чому: ці вправи ти робиш найдовше без змін.</i>",
        "<b>А:</b> Тяга верхнього блока → <b>Верхній блок вузько</b>; Тяга горизонтального блока → <b>Тяга гантелі в нахилі</b>",
        "<b>Б:</b> Тяга верхнього блока → <b>Верхній блок, одна рука</b>; Тяга горизонтального блока → <b>Тяга гантелей на лаві</b>",
      ].join("\n"),
    );
    expect(buttons()).toEqual(["Взяти А", "Взяти Б", "Лишити як є"]);
    await series(11, steady, { from: 12 });
    expect((await offers()).filter((o) => o.kind === "block")).toHaveLength(1);
    await series(1, steady, { from: 23 });
    expect((await offers()).filter((o) => o.kind === "block").map((o) => o.status)).toEqual(["expired", "pending"]);
  }, 20_000);

  it("що виросло — у картці, вага з одиницями", async () => {
    await series(12, (s, n) => ({ weight: s.id === 1 ? 40 + 5 * Math.floor(n / 4) : 40, reps: s.id === 1 ? 6 : wave(n) }));
    expect(bot.view().text).toContain("Виросло: Присідання зі штангою 40 → 50 кг");
  });

  it("P8.2.19 картка блоку не пропонує вправу з позначкою «боліло»", async () => {
    await series(1);
    const first = (await all<{ id: number }>("SELECT id FROM workouts"))[0]!.id;
    const narrow = (await all<{ id: number }>("SELECT id FROM exercises WHERE name_uk = 'Верхній блок вузько'"))[0]!.id;
    await run("INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) VALUES (?, ?, ?, 'mild', 0, ?)", OWNER, first, narrow, bot.now);
    await series(11, steady, { from: 1 });
    expect(bot.view().text).toContain("<b>А:</b> Тяга верхнього блока → ");
    expect(bot.view().text).not.toContain("Верхній блок вузько");
  });

  it("P7.5.4 «Взяти А» — змінились лише вправи двох слотів; історія ціла", async () => {
    await series(12);
    const before = await all("SELECT id, position, sets, rep_min, rep_max FROM program_exercises ORDER BY id");
    const sets = await all("SELECT * FROM workout_sets ORDER BY id");
    await bot.press("Взяти А");
    expect(await exercises()).toEqual([1, 2, 44, 4, 5, 6, 7, 16, 9, 10]);
    expect(await all("SELECT id, position, sets, rep_min, rep_max FROM program_exercises ORDER BY id")).toEqual(before);
    expect(await all("SELECT * FROM workout_sets ORDER BY id")).toEqual(sets);
    expect(bot.view()).toEqual({ text: "✅ Програму оновлено: Тяга верхнього блока → <b>Верхній блок вузько</b>; Тяга горизонтального блока → <b>Тяга гантелі в нахилі</b>. Уся історія на місці.", buttons: [] });
    await bot.say("/prohrama");
    expect(bot.view().text).toContain("Тяга гантелі в нахилі");
  });

  it("P7.5.5, Г5 «А» і «Б» з двох вкладок — застосовано один варіант цілком, другий «Вже вибрано»", async () => {
    await series(12);
    const [a, b] = [bot.dataOf("Взяти А"), bot.dataOf("Взяти Б")];
    await Promise.all([bot.tap(a), bot.tap(b)]);
    const now = await exercises();
    expect([[44, 16], [45, 40]]).toContainEqual([now[2], now[7]]);
    await bot.tap(now[2] === 44 ? b : a);
    expect(bot.answer()).toBe("Вже вибрано");
    expect(await exercises()).toEqual(now);
  });

  it("P7.5.6, Г6 під час тренування — 0 змін, картка чекає; після оцінки та сама кнопка діє", async () => {
    await series(12);
    const a = bot.dataOf("Взяти А");
    const { workout: w } = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!;
    await bot.tap(a);
    expect(bot.answer()).toBe("Спершу закінчи тренування");
    expect(await exercises()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    await repo.finishWorkout(OWNER, w.id, 3, bot.now + 1);
    await bot.tap(a);
    expect((await exercises())[2]).toBe(44);
  });

  it("P7.5.7, Г7 один зі слотів уже інший або план новий — 0 змін в обох слотах, картка погасла", async () => {
    await series(12);
    await run("UPDATE program_exercises SET exercise_id = 40 WHERE id = 8");
    await bot.tap(bot.dataOf("Взяти А"));
    expect(bot.answer()).toBe("Програма вже змінилась");
    expect((await exercises())[2]).toBe(3);
    expect(await offers()).toEqual([{ kind: "block", status: "expired" }]);
  });

  it("P7.5.7 після картки прийнято новий план — 0 змін у старому", async () => {
    await series(12);
    await run("UPDATE programs SET active = 0");
    await bot.tap(bot.dataOf("Взяти А"));
    expect(bot.answer()).toBe("Програма вже змінилась");
    expect(await exercises()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("та сама вправа в двох днях — у картці видно, де який день", async () => {
    await run("UPDATE program_exercises SET exercise_id = 3 WHERE id = 8");
    await series(12);
    expect(bot.view().text).toMatch(/<b>А:<\/b> Тяга верхнього блока \(Все тіло A\) → <b>.+<\/b>; Тяга верхнього блока \(Все тіло B\) → /);
    await bot.press("Взяти А");
    expect(bot.view().text).toMatch(/^✅ Програму оновлено: Тяга верхнього блока \(Все тіло A\) → <b>.+<\/b>; Тяга верхнього блока \(Все тіло B\) → /);
  });

  it("міняємо вправу в одному дні, а в іншому вона лишається — день підписано", async () => {
    await run("UPDATE program_exercises SET exercise_id = 1 WHERE id = 6");
    await series(7, (s, n) => ({ weight: 60, reps: s.exercise.id === 1 ? 8 : wave(n) }));
    expect(bot.view().text).toContain("<b>Присідання зі штангою (Все тіло A)</b> - давно без зростання.");
  });

  it("після скороченого тренування картки немає, рівня не питають; наступне повне — питає", async () => {
    await series(11);
    await workout(11, steady, { tap: true, cut: true });
    expect(await offers()).toEqual([]);
    await series(1, steady, { from: 12 });
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    await bot.fresh();
    await series(5);
    await workout(5, steady, { tap: true, cut: true });
    const asked = () => sent().filter((t) => t.includes("Додати трохи новизни"));
    expect(asked()).toEqual([]);
    await series(1, steady, { from: 6 });
    expect(asked()).toHaveLength(1);
  });

  it("підсумок не дійшов — заявку рівня знято, спитаємо після наступного", async () => {
    await run("UPDATE users SET novelty = NULL");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await series(5);
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/editMessageText") ? new Response(JSON.stringify({ ok: false, error_code: 500, description: "x" }), { status: 500 }) : bot.tg.fetch(input, init)) as typeof fetch;
    await workout(5, steady, { tap: true }).catch(() => undefined);
    expect(await all("SELECT novelty_offered_at AS at FROM users WHERE id = ?", OWNER)).toEqual([{ at: null }]);
    expect(await all("SELECT status FROM workouts WHERE id = 6")).toEqual([{ status: "done" }]);
  });

  it("«Без змін» натиснули, поки бот рахував, — ні картки, ні ±1", async () => {
    const programId = (await repo.getNoveltyState(OWNER))!.programId;
    const card = { programId, kind: "swap" as const, slotId: 1, payload: { a: [[1, 1, 7]] as [number, number, number][], b: [] } };
    expect(await repo.createNoveltyOffer(OWNER, card, T0)).not.toBe(null);
    await repo.setNovelty(OWNER, "off", T0);
    expect(await repo.createNoveltyOffer(OWNER, card, T0)).toBe(null);
    expect(await repo.changeSlotSets(OWNER, 1, 3, 4)).toBe(false);
    expect(await offers()).toEqual([{ kind: "swap", status: "expired" }]);
  });

  it("P7.5.7 нова вправа вже стоїть у програмі — 0 змін", async () => {
    await series(12);
    await run("UPDATE program_exercises SET exercise_id = 16 WHERE id = 9");
    await bot.tap(bot.dataOf("Взяти А"));
    expect(bot.answer()).toBe("Програма вже змінилась");
    expect((await exercises())[2]).toBe(3);
  });

  it("P7.5.8, Г8 обмеження додано після картки — 0 змін, картка погасла; той самий захист — у самому операторі", async () => {
    await series(12);
    const id = (await all<{ id: number }>("SELECT id FROM novelty_offers"))[0]!.id;
    const limit = (await all<{ stress: string }>("SELECT stress FROM exercises WHERE id IN (44, 16) AND stress <> ''"))[0]!.stress.split(",")[0]!;
    await repo.upsertProfile(OWNER, { limits: limit }, bot.now);
    expect(await repo.decideNoveltyOffer(OWNER, id, "a", bot.now)).toBe("changed");
    expect(await repo.decideNoveltyOffer(OWNER, id, "a", bot.now)).toBe("expired");
    expect(await exercises()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await run("UPDATE novelty_offers SET status = 'pending', decided_at = NULL");
    await bot.tap(bot.dataOf("Взяти А"));
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect(await exercises()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("P7.5.8 рівень знизили після картки (fitsUser рівня не знає) — теж 0 змін", async () => {
    await repo.upsertProfile(OWNER, { level: "adv" }, T0);
    await series(12);
    await run("UPDATE novelty_offers SET payload_json = '{\"a\":[[5,5,52]],\"b\":[]}'"); // носки до перекладини, рівень 3
    await repo.upsertProfile(OWNER, { level: "novice" }, bot.now);
    await bot.tap(bot.dataOf("Взяти А"));
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect((await exercises())[4]).toBe(5);
  });

  it("P7.5.9, Г10 подвійна оцінка — одна картка; блок має перевагу над застоєм", async () => {
    const flat: Rows = (s, n) => ({ weight: 40, reps: s.id === 1 ? 8 : wave(n) });
    await series(11, flat);
    const id = await workout(11, flat, {});
    await run("UPDATE workouts SET status = 'active', effort = NULL, finished_at = NULL WHERE id = ?", id);
    await run("DELETE FROM novelty_offers");
    const before = sent().length;
    await Promise.all([bot.tap(`f:${id}:3`), bot.tap(`f:${id}:4`)]);
    expect(sent().slice(before).map((t) => t.slice(0, 2))).toEqual(["🔄"]);
    expect((await offers()).filter((o) => o.kind === "block")).toHaveLength(1);
  });

  it("P7.5.10 чужа картка — «неактуально», 0 змін", async () => {
    await series(12);
    await repo.upsertUser(222, "Інший", 0);
    for (const data of [bot.dataOf("Взяти А"), bot.dataOf("Лишити")]) {
      await bot.tap(data, 222);
      expect(bot.answer()).toBe("Це вже неактуально");
    }
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    expect((await exercises())[2]).toBe(3);
  });

  it("P7.5.3 міняти нема на що — картки немає, рядок expired, лічильник іде з нуля", async () => {
    await run("DELETE FROM exercise_substitutes");
    await run("UPDATE exercises SET pool = NULL WHERE id NOT IN (SELECT exercise_id FROM program_exercises)");
    await series(12);
    expect(await offers()).toEqual([{ kind: "block", status: "expired" }]);
    expect(sent().filter((x) => !x.startsWith("🎯"))).toEqual([]); // лише виклик дня: він останній у черзі
    await series(1, steady, { from: 12 });
    expect((await offers()).filter((o) => o.kind === "block")).toHaveLength(1);
  });

  it("картка не дійшла — рядка немає, підсумок є; після наступного тренування вона приходить", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await series(11);
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(init?.body).includes("позаду") ? new Response(JSON.stringify({ ok: false, error_code: 500, description: "x" }), { status: 500 }) : bot.tg.fetch(input, init)) as typeof fetch;
    await series(1, steady, { from: 11 });
    expect(await offers()).toEqual([]);
    expect(bot.view().text).toContain("Підходів: <b>15 з 15</b>");
    expect(warn.mock.calls.map((c) => c[0])).toContain("novelty_card_failed");
    bot.fetch = undefined;
    await series(1, steady, { from: 12 });
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    expect(bot.view().text).toContain("13 тренувань позаду");
  });

  it("повідомлення з карткою щойно видалили — рішення записано, збою немає", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await series(12);
    const data = bot.dataOf("Взяти А");
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/editMessageText") ? new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message to edit not found" }), { status: 400 }) : bot.tg.fetch(input, init)) as typeof fetch;
    await bot.tap(data);
    await bot.tap("z:l:more");
    expect(await offers()).toEqual([{ kind: "block", status: "a" }]);
    expect(await all("SELECT novelty FROM users WHERE id = ?", OWNER)).toEqual([{ novelty: "more" }]);
    expect(error).not.toHaveBeenCalled();
  });

  it("P7.3.4 «Без змін» гасить картку; її кнопка нічого не міняє; новинок немає", async () => {
    await series(12);
    const a = bot.dataOf("Взяти А");
    await bot.tap("s:n:off");
    expect(await offers()).toEqual([{ kind: "block", status: "expired" }]);
    await bot.tap(a);
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect((await exercises())[2]).toBe(3);
    await bot.say("/trening");
    expect(await all("SELECT SUM(fresh) AS f FROM workout_slots WHERE workout_id = (SELECT MAX(id) FROM workouts)")).toEqual([{ f: 0 }]);
  });

  it("«Трохи» → «Більше» відкриту картку не гасить: та сама кнопка діє", async () => {
    await series(12);
    const a = bot.dataOf("Взяти А");
    await bot.tap("s:n:more");
    expect(await offers()).toEqual([{ kind: "block", status: "pending" }]);
    await bot.tap(a);
    expect(await offers()).toEqual([{ kind: "block", status: "a" }]);
    expect((await exercises())[2]).not.toBe(3);
  });

  it.each(["off", null] as const)("P7.5.11, P7.6.6, P7.7.7 рівень %s: 24 тренування, застій, ріст і п'ятірки — ні карток, ні змін", async (level) => {
    await run("UPDATE users SET novelty = ?, novelty_offered_at = 1", level);
    const before = await program();
    await series(23, (s) => ({ weight: 40, reps: s.id === 1 ? 8 : 9 }));
    await series(1, (s, n) => ({ weight: 40 + n, reps: 10 }), { from: 23, effort: 5 });
    expect(await offers()).toEqual([]);
    expect(await program()).toEqual(before);
    expect(sent()).toEqual([]);
    expect(bot.view().text).not.toMatch(/➕|➖/);
  }, 20_000);

  it("P7.3.7 вимкнено, а рівень some — ні карток, ні змін; стара кнопка «неактуально»", async () => {
    await series(12);
    const a = bot.dataOf("Взяти А");
    bot.noveltyEnabled = false;
    await bot.tap(a);
    expect(bot.answer()).toBe("Це вже неактуально");
    expect((await exercises())[2]).toBe(3);
    await run("DELETE FROM novelty_offers");
    await series(1, steady, { from: 12 });
    expect(await offers()).toEqual([]);
  });
});

describe("P7.6 застій і важчий варіант", () => {
  const flat: Rows = (s, n) => ({ weight: 60, reps: s.id === 1 ? 8 : wave(n) });

  it("P7.6.1, P7.6.4 чотири однакові присідання — картка заміни; «Лишити» — до кінця блоку не питаємо", async () => {
    await series(7, flat);
    expect(bot.view().text).toBe("🔁 <b>Присідання зі штангою</b> - давно без зростання. Можна змінити на <b>Гоблет-присідання</b>.\n<i>Чому: 4 тренування без зростання, зараз 60 кг.</i>");
    expect(buttons()).toEqual(["Спробувати", "Лишити"]);
    expect(await offers()).toEqual([{ kind: "swap", status: "pending" }]);
    await bot.press("Лишити");
    expect(bot.view().text).toBe("👌 Лишаємо як є.");
    await series(4, flat, { from: 7 });
    expect(await offers()).toEqual([{ kind: "swap", status: "keep" }]);
  });

  it("P7.6.1 «Спробувати» — опору замінено, стара історія лишилась", async () => {
    await series(7, flat);
    await bot.press("Спробувати");
    const now = await exercises();
    expect(now[0]).not.toBe(1);
    expect(now.slice(1)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await repo.getExerciseHistory(OWNER, 1, 10)).toHaveLength(4);
  });

  it("P7.6.1 вага з відкатами росте й рекорд сьогодні — картки заміни немає; відкат до того ж рівня вдруге — є", async () => {
    const weights = (list: number[]): Rows => (s, n) => (s.id === 1 ? { weight: list[n / 2]!, reps: 6 } : { weight: 40, reps: wave(n) });
    await series(11, weights([45, 40, 45, 40, 45, 50]));
    expect(bot.view().text).toContain("Присідання зі штангою — <b>50 кг");
    expect((await offers()).filter((o) => o.kind === "swap")).toEqual([]);
    await bot.fresh();
    await repo.setNovelty(OWNER, "some", T0);
    await series(9, weights([40, 45, 40, 45, 40]));
    expect(bot.view().text).toContain("<i>Чому: вага вдруге відкотилась, зараз 40 кг.</i>");
  });

  it("вправу щойно повернула картка — після одного тренування знову міняти не пропонуємо; застій рахуємо наново", async () => {
    await series(7, flat);
    await run("UPDATE novelty_offers SET payload_json = '{\"a\":[[1,7,1]],\"b\":[]}', kind = 'swap', status = 'a', decided_at = ?, created_at = ?", bot.now - 1, T0 - 1);
    await run("UPDATE programs SET created_at = ?", bot.now - 1); // до кінця блоку далеко
    await series(4, flat, { from: 7 }); // дні A після картки: 8, 10
    expect((await offers()).length).toBe(1);
    await series(2, flat, { from: 11 }); // 12 — третій
    expect((await offers()).length).toBe(1);
    await series(2, flat, { from: 13 }); // 14 — четвертий
    expect((await offers()).filter((o) => o.kind === "swap")).toHaveLength(2);
  });

  it("опорі, що щойно отримала +1, заміни не пропонуємо", async () => {
    const reps = [6, 6, 6, 6, 7, 8];
    await series(11, (s, n) => (s.id === 1 ? { weight: [45, 40, 45, 40, 40, 40][n / 2]!, reps: reps[n / 2]! } : { weight: 40, reps: wave(n) }));
    expect(bot.view().text).toContain("➕ Присідання зі штангою");
    expect(await offers()).toEqual([]);
  });

  it("опорі, що щойно віддала підхід (−1), заміни теж не пропонуємо", async () => {
    await run("UPDATE program_exercises SET sets = 4 WHERE id = 1");
    await series(5, flat);
    await workout(5, flat, { effort: 5 });
    await workout(6, flat, { effort: 5, tap: true });
    expect(bot.view().text).toContain("➖ Присідання зі штангою: наступного разу 3 підходи");
    expect(await offers()).toEqual([]);
  });

  it("скорочена сесія не йде у вікно застою", async () => {
    for (let n = 0; n < 8; n++) await workout(n, flat, { cut: n === 4 });
    const counts = (await repo.getNoveltyState(OWNER))!.sessions;
    expect(counts.get(1)!.map((s) => s.startedAt)).toHaveLength(3);
    expect(counts.get(2)).toHaveLength(4);
  });

  /** Допоміжним міняти нема на що, а тязі з підлоги (опора дня B) — є. */
  const onlyHinge = () => run("UPDATE exercises SET pool = NULL WHERE COALESCE(pool, '') <> 'hinge' AND id NOT IN (SELECT exercise_id FROM program_exercises)");
  const flatB: Rows = (s, n) => ({ weight: 60, reps: s.id === 6 ? 8 : wave(n) });

  it("блок скінчився, а міняти нема на що — черга йде далі, до застою; у тому ж блоці вдруге не питаємо", async () => {
    await onlyHinge();
    await series(12, flatB);
    expect(await offers()).toEqual([{ kind: "block", status: "expired" }, { kind: "swap", status: "pending" }]);
    await bot.press("Лишити");
    await run("UPDATE novelty_offers SET created_at = (SELECT MIN(created_at) FROM novelty_offers)");
    for (const n of [12, 13, 14, 15]) await series(1, flatB, { from: n });
    expect(await offers()).toEqual([{ kind: "block", status: "expired" }, { kind: "swap", status: "keep" }]);
  });

  it("порожній блок не гасить відкритої картки; у новому блоці про той самий застій питаємо знову", async () => {
    await onlyHinge();
    await series(8, flatB);
    const take = bot.dataOf("Спробувати");
    await series(4, flatB, { from: 8 });
    expect((await offers()).slice(0, 2)).toEqual([{ kind: "swap", status: "pending" }, { kind: "block", status: "expired" }]);
    await series(4, flatB, { from: 12 });
    expect(await offers()).toEqual([{ kind: "swap", status: "expired" }, { kind: "block", status: "expired" }, { kind: "swap", status: "pending" }]);
    await bot.tap(take);
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect((await exercises())[5]).toBe(6);
  });

  it("P7.5.10 щойно вирішили блок: два тренування картка застою мовчить, на третьому приходить", async () => {
    await series(12, flat);
    await run("UPDATE novelty_offers SET status = 'keep', decided_at = 1");
    await run("DELETE FROM novelty_offers WHERE kind <> 'block'");
    for (const n of [12, 13]) await series(1, flat, { from: n });
    expect((await offers()).map((o) => o.kind)).toEqual(["block"]);
    await series(1, flat, { from: 14 });
    expect((await offers()).map((o) => o.kind)).toEqual(["block", "swap"]);
  });

  it("P7.6.2, P7.6.7 стеля → важчий варіант → дві невдачі → повернення", async () => {
    await repo.upsertProfile(OWNER, { level: "adv" }, T0);
    const HANG = idOf("hanging-leg-raise");
    const TOES = idOf("toes-to-bar");
    expect((await exercises())[9]).toBe(HANG);
    const top: Rows = (s, n) => (s.exercise.id === HANG ? { weight: 0, reps: s.repMax } : { weight: 40, reps: wave(n) });
    await series(4, top);
    expect(bot.view().text).toMatch(/^💪 <b>Підйом ніг у висі<\/b>: верхня межа вже двічі\. Готовий важчий варіант - <b>.+<\/b>\.\nЛегше почати: .+\n<i>Чому: двічі поспіль \d × \d+\.<\/i>$/);
    await bot.press("Спробувати");
    expect((await exercises())[9]).toBe(TOES);
    const hard: Rows = (s, n) => (s.exercise.id === TOES ? { weight: 0, reps: 3 } : { weight: 40, reps: wave(n) });
    await series(2, hard, { from: 4 });
    expect((await offers()).filter((o) => o.kind === "easier")).toEqual([]);
    await series(2, hard, { from: 6 });
    expect(bot.view().text).toMatch(/^↩️ <b>.+<\/b> поки заважко\. Повернути <b>Підйом ніг у висі<\/b>\?\n<i>Чому: двічі не вийшло \d+ повторів\.<\/i>$/);
    expect(buttons()).toEqual(["Повернути", "Лишити"]);
    await bot.press("Повернути");
    expect((await exercises())[9]).toBe(HANG);
  });
});

describe("P7.7 підходи за прогресом", () => {
  /** Присідання росте щоразу, решта тупцює. */
  const grow: Rows = (s, n) => ({ weight: s.id === 1 ? 40 + 5 * n : 40, reps: s.id === 1 ? 6 : wave(n) });

  it("P7.7.5, P7.2.5 +1: рядок у підсумку, наступний день A — 4 підходи; повторний показ — «14 з 14» без рядка", async () => {
    await series(5, grow);
    expect(await setsOf(1)).toBe(4);
    expect(bot.view().text).toContain("➕ Присідання зі штангою: наступного разу 4 підходи");
    expect(bot.view().text).toContain("Підходів: <b>14 з 14</b>");
    await bot.tap("f:5:3");
    expect(bot.view().text).toContain("Підходів: <b>14 з 14</b>");
    expect(bot.view().text).not.toContain("➕");
    bot.now += DAY;
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    await bot.say("/trening");
    expect(bot.view().text).toContain("Підхід 1/4");
  });

  it("P7.2.1, P7.2.2 +1 не перераховує минулих сесій — і зі знімком, і без нього", async () => {
    const top: Rows = (s) => ({ weight: 60, reps: s.id === 1 ? 10 : 8 });
    for (const snapshot of [true, false]) {
      await bot.fresh();
      await repo.setNovelty(OWNER, "some", T0);
      await workout(0, top);
      if (!snapshot) await run("DELETE FROM workout_slots");
      expect(await repo.changeSlotSets(OWNER, 1, 3, 4)).toBe(true);
      const slot = (await repo.getProgramDay(OWNER, "A"))!.slots[0]!;
      expect(slot.sets).toBe(4);
      expect(await prescribeSlot(repo, OWNER, slot.exercise, slot, bot.now, true)).toMatchObject({ weightKg: 65, targetReps: 6 });
      expect(await repo.changeSlotSets(OWNER, 1, 4, 3)).toBe(true);
      expect((await repo.getExerciseHistory(OWNER, 1, 5)).map((s) => s.plannedSets)).toEqual([3]);
    }
  });

  it("P7.7.3 дві п'ятірки поспіль — мінус підхід опорі, з поясненням", async () => {
    const total = async () => (await program()).reduce((a, x) => a + x.sets, 0);
    const before = await total();
    await workout(0, steady, { effort: 5 });
    await workout(1, steady, { effort: 5, tap: true });
    expect(bot.view().text).toMatch(/➖ .+: наступного разу 2 підходи, щоб відновитись/);
    expect(await total()).toBe(before - 1);
  });

  it("вправа у двох днях — у рядку про підходи названо день, у якому їх змінили", async () => {
    await run("UPDATE program_exercises SET exercise_id = 1 WHERE id = 7"); // присідання і в дні B
    await workout(0, steady, { effort: 5 });
    await workout(1, steady, { effort: 5, tap: true });
    expect(bot.view().text).toContain("➖ Присідання зі штангою (Все тіло B): наступного разу 2 підходи, щоб відновитись");
    expect(await setsOf(7)).toBe(2);
    expect(await setsOf(1)).toBe(3);
  });

  it("P7.7.6, Г9 нове тренування почалось раніше — sets не змінено; чуже, неактуальне чи інше `from` — теж", async () => {
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, T0);
    expect(await repo.changeSlotSets(OWNER, 1, 3, 4)).toBe(false);
    await run("DELETE FROM workout_slots");
    await run("DELETE FROM workouts");
    expect(await repo.changeSlotSets(222, 1, 3, 4)).toBe(false);
    expect(await repo.changeSlotSets(OWNER, 1, 2, 3)).toBe(false);
    expect(await setsOf(1)).toBe(3);
    await run("UPDATE programs SET active = 0");
    expect(await repo.changeSlotSets(OWNER, 1, 3, 4)).toBe(false);
  });

  it("P7.7.6 запис +1 не пройшов — рядка в підсумку немає", async () => {
    await series(4, grow);
    const real = env.DB;
    bot.env = {
      ...env,
      DB: new Proxy(real, {
        get: (t, k) => {
          const v = Reflect.get(t, k) as unknown;
          // Нове тренування встигло початись між читанням стану й записом.
          if (k === "prepare") return (q: string) => t.prepare(q.replace("UPDATE program_exercises SET sets = ? WHERE id = ?", "UPDATE program_exercises SET sets = ? WHERE id = ? AND 0"));
          return typeof v === "function" ? (v as () => unknown).bind(t) : v;
        },
      }),
    };
    await series(1, grow, { from: 4 });
    expect(await setsOf(1)).toBe(3);
    expect(bot.view().text).not.toContain("➕");
  });

  it("забута оцінка: +1 діє, картки немає", async () => {
    await series(11, grow);
    const id = await workout(12, grow, { effort: 3 });
    await run("UPDATE program_exercises SET sets = 3 WHERE id = 1");
    await run("DELETE FROM workout_slots WHERE program_exercise_id = 1");
    await run("DELETE FROM novelty_offers");
    await run("UPDATE workouts SET status = 'abandoned', effort = NULL WHERE id = ?", id);
    const before = sent().length;
    await run("DELETE FROM workout_sets WHERE program_exercise_id = 1 AND set_no > 3");
    await bot.tap(`f:${id}:3`);
    expect(bot.view().text).toContain("➕ Присідання зі штангою");
    expect(sent().length).toBe(before);
    expect(await offers()).toEqual([]);
  });

  it("збій новизни після оцінки — підсумок є, оцінку збережено, у лозі novelty_after_failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await series(4, grow);
    bot.env = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (t, k) => {
          const v = Reflect.get(t, k) as unknown;
          if (k === "prepare") return (q: string) => { if (q.includes("DENSE_RANK")) throw new Error("D1_ERROR"); return t.prepare(q); };
          return typeof v === "function" ? (v as () => unknown).bind(t) : v;
        },
      }),
    };
    await series(1, grow, { from: 4 });
    expect(bot.view().text).toContain("Підходів: <b>14 з 14</b>");
    expect(warn.mock.calls.map((c) => c[0])).toContain("novelty_after_failed");
    expect(await all("SELECT status FROM workouts WHERE id = 5")).toEqual([{ status: "done" }]);
  });

  it("бюджет D1 на оцінку: off і NULL ≤ +1, some ≤ +6 — і з карткою, і зі зміною підходів", async () => {
    let n = 0;
    const counting = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (t, k) => {
          const v = Reflect.get(t, k) as unknown;
          if (k === "batch") return (s: D1PreparedStatement[]) => { n += 1 - s.length; return t.batch(s); };
          if (k === "prepare") return (q: string) => { n++; return t.prepare(q); };
          return typeof v === "function" ? (v as () => unknown).bind(t) : v;
        },
      }),
    };
    const cost = async (level: "some" | "off" | null, enabled: boolean, count: number) => {
      await bot.fresh();
      await run("UPDATE users SET novelty = ?, novelty_offered_at = 1", level);
      bot.noveltyEnabled = enabled;
      await series(count - 1, grow);
      const id = await workout(count - 1, grow);
      await run("UPDATE workouts SET status = 'active', effort = NULL, finished_at = NULL WHERE id = ?", id);
      bot.env = counting;
      n = 0;
      await bot.tap(`f:${id}:3`);
      const out = n;
      bot.env = env;
      return out;
    };
    for (const count of [5, 12]) {
      const base = await cost(null, false, count);
      expect((await cost(null, true, count)) - base).toBeLessThanOrEqual(1);
      expect((await cost("off", true, count)) - base).toBeLessThanOrEqual(1);
      expect((await cost("some", true, count)) - base).toBeLessThanOrEqual(6);
    }
  }, 30_000);
});
