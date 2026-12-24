// Згода на новизну й свіжий слот на екрані (7.3b): критерії P7.3 і P7.4 з docs/spec/phase-7-criteria.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOVELTY_ENABLED } from "../src/config";
import { createDb } from "../src/db/client";
import { createRepo, type WorkoutDay } from "../src/db/repo";
import { pickFresh, referenceExercises, type Novelty } from "../src/domain/novelty";
import { buildPlan, fitsProfile, type Limit, type PlanProfile } from "../src/domain/plan";
import { createWorkoutFlow } from "../src/bot/workout-flow";
import { prescribeSlot } from "../src/bot/prescribe";
import { DAY, MIN, T0, createFlowBot, withoutControls } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";
import { AB, catalog, planCatalog } from "./novelty-kit";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const user = async (id = OWNER) => (await all<{ novelty: Novelty | null; novelty_offered_at: number | null }>("SELECT novelty, novelty_offered_at FROM users WHERE id = ?", id))[0]!;
const freshRows = () => all<{ slot: number; e: number; workout_id: number }>("SELECT workout_id, program_exercise_id AS slot, exercise_id AS e FROM workout_slots WHERE fresh = 1 ORDER BY workout_id, position");
const activeDay = async (): Promise<WorkoutDay> => (await repo.getWorkoutDay(OWNER, (await repo.getActiveWorkout(OWNER))!))!;
const texts = () => bot.tg.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").map((c) => String(c.payload.text));
const offers = () => texts().filter((t) => t.includes("Додати трохи новизни"));

/** Дійти до слота `position`: попередні пропускаємо кнопкою ⏭. */
async function goTo(position: number): Promise<void> {
  for (let i = 0; i < 6 && !bot.view().text.includes(`вправа ${position}/5`); i++) await bot.press("⏭");
}
/** Готове тренування наступного дня без екранів: усі підходи вправами знімка. */
async function doneWorkout(weight = 40, reps = 8): Promise<number> {
  await bot.say("/trening");
  const w = (await repo.getActiveWorkout(OWNER))!;
  for (const s of (await activeDay()).slots)
    for (let n = 1; n <= s.sets; n++)
      expect(await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg: weight, reps, prescribedWeightKg: weight, prescribedReps: reps, skipped: false })).toBe(true);
  await bot.press("Пропустити");
  await bot.tap(bot.view().buttons[2]!.callback_data!);
  bot.now += 2 * DAY;
  return w.id;
}

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
});
afterEach(() => {
  // Назви в меню «🔁» — з каталогу, по одній у рядку: ліміт 24 символи — лише для підписів бота.
  const names = new Set([...catalog.values()].map((e) => `кнопка довша за 24 символи: ${(e as unknown as { nameUk: string }).nameUk}`));
  expect(outgoingProblems(bot.tg.calls).filter((x) => !names.has(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("P7.3 згода", () => {
  it("P7.3.7 новизну ввімкнено з 7.4; false — відкат видимого, решта тестів P7.3.7 тримає його дію", () => {
    expect(NOVELTY_ENABLED).toBe(true);
  });

  it.each([null, "off"] as const)("P7.3.1 рівень %s: 13 тренувань — програма та сама, жодної свіжої", async (level) => {
    if (level) await repo.setNovelty(OWNER, level, T0);
    const program = await all("SELECT * FROM program_exercises ORDER BY id");
    for (let i = 0; i < 13; i++) await doneWorkout();
    expect(await all("SELECT * FROM program_exercises ORDER BY id")).toEqual(program);
    expect(await freshRows()).toEqual([]);
    expect(await all("SELECT COUNT(*) AS n FROM workout_slots")).toEqual([{ n: 65 }]);
    expect(offers()).toHaveLength(level ? 0 : 1);
    expect(texts().some((t) => t.includes("🆕 Сьогодні"))).toBe(false);
  }, 30_000);

  it("P7.3.2 картка рівня — рівно одна, після 6-го done; на 5-му й далі без відповіді — немає", async () => {
    for (let i = 0; i < 5; i++) await doneWorkout();
    expect(offers()).toHaveLength(0);
    await doneWorkout();
    expect(offers()).toHaveLength(1);
    const card = [...bot.tg.calls].reverse().find((c) => String(c.payload.text).includes("Додати трохи новизни"))!;
    expect((card.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard).toEqual([
      [{ text: "Трохи", callback_data: "z:l:some" }, { text: "Більше", callback_data: "z:l:more" }],
      [{ text: "Без змін", callback_data: "z:l:off" }],
    ]);
    expect(String(card.payload.text)).toBe(
      "🆕 <b>Додати трохи новизни?</b>\nБазові без твоєї згоди не міняю. Допоміжні інколи будуть іншими:\n<b>Трохи</b> - час від часу одна, ростимуть трохи повільніше.\n<b>Більше</b> - одна майже на кожному тренуванні, ростимуть помітно повільніше.\nПідходи базових бот підлаштує сам.\n<i>Обмеження з анкети враховую: /profil</i>",
    );
    for (let i = 0; i < 2; i++) await doneWorkout();
    expect(offers()).toHaveLength(1);
  }, 30_000);

  it("P7.3.2 базові вже на межі підходів — картка не обіцяє, що бот додасть", async () => {
    await run("UPDATE program_exercises SET sets = 4");
    for (let i = 0; i < 6; i++) await doneWorkout();
    expect(offers()[0]).toContain("Якщо двічі поспіль буде на межі, бот зніме один підхід.");
    expect(offers()[0]).not.toContain("підлаштує");
  }, 30_000);

  it("P7.3.3 [Трохи] двічі — some; чужий рівень не змінено; битий формат — «неактуально»", async () => {
    await repo.upsertUser(222, "Інший", 0);
    await bot.tap("z:l:some");
    expect(bot.view().text).toBe("✅ Новизна: <b>Трохи</b>. Змінити - /nalashtuvannia");
    await bot.tap("z:l:some");
    expect([await user(), await user(222)]).toEqual([{ novelty: "some", novelty_offered_at: null }, { novelty: null, novelty_offered_at: null }]);
    for (const data of ["z:l:max", "z:l", "z:o:1:a", "z:1"]) {
      await bot.tap(data);
      expect(bot.answer(), data).toBe("Це вже неактуально");
    }
    expect((await user()).novelty).toBe("some");
  });

  it("P7.3.5 картка не дійшла — заявку знято, підсумок лишився, наступного разу питаємо знову", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (let i = 0; i < 5; i++) await doneWorkout();
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(init?.body).includes("Додати трохи новизни") ? new Response(JSON.stringify({ ok: false, error_code: 500, description: "x" }), { status: 500 }) : bot.tg.fetch(input, init)) as typeof fetch;
    await doneWorkout();
    expect((await user()).novelty_offered_at).toBe(null);
    expect(bot.view().text).toContain("Підходів");
    expect(texts()).not.toContain("Щось пішло не так");
    bot.fetch = undefined;
    await doneWorkout();
    expect(offers()).toHaveLength(1);
  }, 30_000);

  it("P7.3.6, P7.4.12 off і NULL з увімкненою новизною — ті самі виклики Telegram, що й без неї; pickFresh не читає бази", async () => {
    bot.noveltyEnabled = false;
    const before = withoutControls(await bot.play());
    bot.noveltyEnabled = true;
    expect(withoutControls(await bot.play())).toEqual(before);
    expect(withoutControls(await bot.play(undefined, () => repo.setNovelty(OWNER, "off", T0)))).toEqual(before);
  }, 30_000);

  it("P7.3.7 вимкнено і збережений some — усе як до 7.3b, старі кнопки «неактуально», 0 записів", async () => {
    bot.noveltyEnabled = false;
    const before = await bot.play();
    expect(await bot.play(undefined, () => repo.setNovelty(OWNER, "some", T0))).toEqual(before);
    expect(await freshRows()).toEqual([]);
    const settings = async () => (await bot.say("/nalashtuvannia"), bot.view());
    const shown = await settings();
    expect(JSON.stringify(shown)).not.toContain("овизн");
    await run("UPDATE users SET novelty = NULL");
    expect(await settings()).toEqual(shown);
    for (const data of ["z:l:more", "s:n", "s:n:more"]) {
      await bot.tap(data);
      expect(bot.answer(), data).toBe("Це вже неактуально");
    }
    expect((await user()).novelty).toBe(null);
  }, 30_000);

  it("P7.3.7 вимкнено: після 7 готових тренувань картки рівня немає й заявки не взято", async () => {
    bot.noveltyEnabled = false;
    for (let i = 0; i < 7; i++) await doneWorkout();
    expect(offers()).toEqual([]);
    expect(await user()).toEqual({ novelty: null, novelty_offered_at: null });
  }, 30_000);

  it("заявку знімає лише той, хто її взяв", async () => {
    await run("UPDATE users SET novelty_offered_at = 5");
    await repo.releaseNoveltyOffer(OWNER, 4);
    expect((await user()).novelty_offered_at).toBe(5);
    await repo.releaseNoveltyOffer(OWNER, 5);
    expect((await user()).novelty_offered_at).toBe(null);
  });

  it("P7.3.7 тренування зі свіжою вправою, почате до вимкнення, закінчується звичайно", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await bot.start();
    bot.noveltyEnabled = false;
    await goTo(3);
    expect(bot.view().text).toContain("🆕 Сьогодні нове");
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    expect(await all("SELECT status FROM workouts")).toEqual([{ status: "done" }]);
    expect(await all("SELECT DISTINCT exercise_id AS e FROM workout_sets WHERE program_exercise_id = 3")).toEqual([{ e: 44 }]);
  });

  it("налаштування: рядок, екран рівня, вибір; діє з наступного тренування", async () => {
    await bot.start();
    await bot.say("/nalashtuvannia");
    expect(bot.view().text).toContain("🆕 Новизна: Без змін");
    await bot.press("🆕 Новизна");
    expect(bot.view().text).toContain("<b>Новизна: Без змін</b>");
    await bot.press("Більше");
    expect(bot.answer()).toBe("Збережено");
    expect(bot.view().text).toContain("<b>Новизна: Більше</b>");
    expect(bot.view().text).toContain("<b>Більше</b> - одна інша майже на кожному тренуванні.");
    expect((await user()).novelty).toBe("more");
    await bot.press("Назад");
    expect(bot.view().text).toContain("🆕 Новизна: Більше");
    await bot.say("/trening");
    expect(await freshRows()).toEqual([]);
    await bot.say("/prohrama");
    expect(bot.view().text).toContain("🆕 Майже на кожному тренуванні одна допоміжна вправа буде іншою");
    await repo.setNovelty(OWNER, "some", T0);
    await bot.say("/prohrama");
    expect(bot.view().text).toContain("🆕 Час від часу одна допоміжна вправа буде іншою");
  });

  it("/prohrama: з новизною базові вправи позначено ⭐, без неї — текст як був", async () => {
    await bot.say("/prohrama");
    const plain = bot.view().text;
    expect(plain).not.toContain("⭐");
    await repo.setNovelty(OWNER, "off", T0);
    await bot.say("/prohrama");
    expect(bot.view().text).toBe(plain);
    await repo.setNovelty(OWNER, "some", T0);
    await bot.say("/prohrama");
    const marked = bot.view().text.split("\n").filter((l) => l.endsWith(" ⭐"));
    expect(marked.map((l) => l.replace(/^\d\. (.*) — .*/, "$1"))).toEqual(["Присідання зі штангою", "Жим лежачи", "Румунська тяга зі штангою", "Жим ногами"]);
    expect(bot.view().text).toContain("\n\n⭐ базова вправа: без твоєї згоди її не міняю\n\n");
  });
});

describe("P7.4 свіжий слот на екрані", () => {
  beforeEach(() => repo.setNovelty(OWNER, "some", T0));

  it("P7.4.1 сім тренувань через бота — ті самі слоти й вправи, що в таблиці спеки", async () => {
    for (let i = 0; i < 7; i++) await doneWorkout();
    expect((await freshRows()).map((r) => [r.workout_id, r.slot, r.e])).toEqual([[1, 3, 44], [2, 8, 16], [5, 4, 22], [6, 9, 12]]);
  }, 30_000);

  it("P7.4.9, P7.4.11 перший показ: «🆕», «Чому», техніка розкрита; після ✅ рядків немає", async () => {
    await bot.start();
    expect(bot.view().text).not.toContain("🆕");
    await goTo(3);
    const day = await activeDay();
    const slot = day.slots[2]!;
    expect([slot.fresh, slot.exercise.id, slot.base.id]).toEqual([true, 44, 3]);
    const text = bot.view().text;
    expect(text).toContain(`<b>${slot.exercise.nameUk}</b>`);
    expect(text).toContain("🆕 Сьогодні нове - замість «Тяга верхнього блока». Почни з легкої ваги.\n<i>Чому: ще не пробували, а працює на те саме, що звична.</i>");
    expect(text).toContain("💡 <b>Техніка</b>");
    // Нагадування таймера бере той самий екран.
    const w = (await repo.getActiveWorkout(OWNER))!;
    const seen = await createWorkoutFlow(repo, () => bot.now, undefined, true).exerciseScreen(OWNER, w, day, await repo.getWorkoutSets(OWNER, w.id), null);
    expect(seen).toMatchObject({ text, exerciseName: slot.exercise.nameUk });
    await bot.say("/trening");
    expect(bot.view().text).toBe(text);
    await bot.press("+1");
    expect(bot.view().text).not.toContain("Техніка</b>");
    await bot.press("✅");
    expect(bot.view().text).not.toContain("🆕");
  });

  it("P7.4.5 підходи свіжої — в слоті програми; звична без нової сесії; далі свіжа продовжує свою вагу", async () => {
    await bot.start();
    await goTo(3);
    const before = await repo.getExerciseHistory(OWNER, 3, 10);
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(await all("SELECT DISTINCT program_exercise_id AS p, exercise_id AS e FROM workout_sets WHERE skipped = 0")).toEqual([{ p: 3, e: 44 }]);
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    expect(bot.view().text).not.toContain("рекорд");
    expect(await repo.getExerciseHistory(OWNER, 3, 10)).toEqual(before);
    const [session] = await repo.getExerciseHistory(OWNER, 44, 10);
    expect(session!.sets).toHaveLength(3);
    const slot = (await repo.getProgramDay(OWNER, "A"))!.slots[2]!;
    const p = await prescribeSlot(repo, OWNER, (await repo.getExercise(44))!, slot, bot.now + DAY, true);
    expect(p.weightKg).toBe(session!.sets[0]!.weightKg);
    expect(p.targetReps).toBe(session!.sets[0]!.reps! + 1);
  });

  it("P7.4.7 «🔁»: перша — звична, далі її заміни; після ✅ слот закріплено за звичною; інший слот свіжої не пропонує", async () => {
    await bot.start();
    const names = () => bot.view().buttons.filter((b) => b.callback_data?.startsWith("y:")).map((b) => Number(b.callback_data!.split(":")[3]));
    for (const position of [1, 2]) {
      await goTo(position);
      await bot.press("🔁");
      expect(names()).not.toContain(44);
      expect(names()).not.toContain(3);
      await bot.press("Назад");
    }
    await goTo(3);
    await bot.press("🔁");
    const subs = (await repo.getSubstitutes(OWNER, 3)).map((e) => e.id).filter((e) => e !== 44);
    expect(names()).toEqual([3, ...subs.filter((e) => ![1, 2, 4, 5].includes(e))]);
    await bot.tap(bot.view().buttons[0]!.callback_data!);
    expect(bot.view().text).toContain("<b>Тяга верхнього блока</b>");
    expect(bot.view().text).not.toContain("🆕");
    const back = bot.dataOf("✅");
    await bot.press("✅");
    expect(bot.view().text).toContain("Підхід 2/3");
    expect(bot.view().text).toContain("<b>Тяга верхнього блока</b>");
    await bot.tap(back.replace(/:3:1:/, ":44:1:")); // стара кнопка свіжої вправи
    expect(await all("SELECT exercise_id AS e FROM workout_sets WHERE program_exercise_id = 3")).toEqual([{ e: 3 }]);
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    // «Вже пропонували»: наступного разу в цьому слоті не 44.
    expect(await freshRows()).toHaveLength(1);
    const { program, history } = await repo.getNoveltyContext(OWNER);
    const next = pickFresh({ level: "more", day: { ...program[0]!, slots: program[0]!.slots.slice(0, 3) }, program, catalog, profile: { limits: [] } as unknown as PlanProfile, history });
    expect(next.map((x) => x.exerciseId)).not.toContain(44);
  });

  it("P7.4.7 звичну вправу свіжого слота інший слот не забирає: до неї ще можна повернутись", async () => {
    const [first] = await repo.getSubstitutes(OWNER, 2);
    await run("UPDATE program_exercises SET exercise_id = ? WHERE id = 4", first!.id);
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    await repo.startWorkout(OWNER, day.id, bot.now, [{ slotId: 4, exerciseId: 22 }]);
    await bot.say("/trening");
    await goTo(2);
    await bot.press("🔁");
    const offered = bot.view().buttons.map((b) => b.text);
    expect(offered.length).toBeGreaterThan(1);
    expect(offered).not.toContain(first!.nameUk);
  });

  it("P7.4.8 свіжу пропущено — «була»; новинка в тому ж слоті двічі поспіль не йде", async () => {
    await repo.setNovelty(OWNER, "more", T0);
    await bot.start();
    const first = await freshRows();
    await goTo(3);
    await bot.press("⏭"); // саме свіжу пропущено
    await bot.finish();
    await bot.tap(bot.view().buttons[2]!.callback_data!);
    bot.now += 2 * DAY;
    await doneWorkout();
    await bot.say("/trening");
    const last = (await freshRows()).filter((r) => r.workout_id === 3);
    expect(first.map((r) => r.slot)).toEqual([3]);
    expect(last.map((r) => r.slot)).toEqual([4]); // якби пропущена не «була», знову прийшла б у слот 3
  });

  it("P7.4.3 вибір не змінюється до кінця тренування: повторний /trening, інший рівень, нове обмеження", async () => {
    await bot.start();
    const picked = await freshRows();
    await repo.setNovelty(OWNER, "off", T0);
    await repo.upsertProfile(OWNER, { limits: "shoulder,back" }, bot.now);
    await bot.say("/trening");
    await goTo(3);
    expect(bot.view().text).toContain("🆕 Сьогодні нове");
    expect(await freshRows()).toEqual(picked);
  });

  it("P7.4.4, Г1, Г2 два старти одночасно — одне тренування, один знімок, одна свіжа", async () => {
    await Promise.all([bot.say("/trening"), bot.say("/trening")]);
    expect(await all("SELECT COUNT(*) AS n FROM workouts")).toEqual([{ n: 1 }]);
    expect(await all("SELECT COUNT(*) AS n, SUM(fresh) AS f FROM workout_slots")).toEqual([{ n: 5, f: 1 }]);
  });

  it("P7.4.4 паралельні старти в різні мілісекунди з різним вибором — одна свіжа, від першого", async () => {
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    await repo.startWorkout(OWNER, day.id, T0, [{ slotId: 3, exerciseId: 44 }]);
    await repo.startWorkout(OWNER, day.id, T0 + 1, [{ slotId: 4, exerciseId: 22 }]);
    expect((await freshRows()).map((r) => [r.slot, r.e])).toEqual([[3, 44]]);
  });

  it("кинуте тренування з підходами свіжої рахується: вона «була», а день — свіжий минулого разу", async () => {
    await bot.start();
    await goTo(3);
    await bot.press("✅");
    bot.now += 5 * 60 * MIN;
    await repo.abandonStale(OWNER, bot.now);
    const { history } = await repo.getNoveltyContext(OWNER);
    expect(history).toHaveLength(1);
    expect(history[0]!.slots.find((s) => s.slotId === 3)).toEqual({ slotId: 3, fresh: 44, rows: [{ exerciseId: 44, skipped: false }] });
  });

  it("«❓ Чому ця вправа?» на свіжій: стоїть сьогодні замість звичної; повернули звичну — вона з плану", async () => {
    await bot.start();
    await goTo(3);
    const why = async (id: number) => (await bot.tap(`h:${id}`), bot.view().text);
    expect(await why(44)).toContain("сьогодні вона стоїть замість «Тяга верхнього блока»: вправа 3 з 5");
    expect(await why(3)).toContain("», вправа 3 з 5");
    expect(await why(3)).not.toContain("немає у твоєму плані");
    await bot.say("/trening");
    await bot.press("✅");
    expect(await why(44)).toContain("сьогодні вона стоїть замість «Тяга верхнього блока»");
    // Свіжа з-поміж замін звичної — теж «стоїть», а не «може замінити».
    await run("UPDATE workout_slots SET exercise_id = (SELECT substitute_id FROM exercise_substitutes WHERE exercise_id = 4 LIMIT 1), fresh = 1 WHERE program_exercise_id = 4");
    const id = (await all<{ e: number }>("SELECT exercise_id AS e FROM workout_slots WHERE program_exercise_id = 4"))[0]!.e;
    expect(await why(id)).toContain("стоїть замість «Жим гантелей сидячи»");
  });

  it("«❓» у свіжому слоті: заміни — звичної; звичну зробили замість свіжої — та вже не «стоїть»", async () => {
    await bot.start();
    await goTo(3);
    const why = async (id: number) => (await bot.tap(`h:${id}`), bot.view().text);
    const own = await all<{ id: number }>("SELECT substitute_id AS id FROM exercise_substitutes WHERE exercise_id = 3 AND substitute_id NOT IN (SELECT substitute_id FROM exercise_substitutes WHERE exercise_id = 44) AND substitute_id <> 44");
    expect(own.length).toBeGreaterThan(0);
    expect(await why(own[0]!.id)).toContain("може замінити «Тяга верхнього блока»");
    await bot.say("/trening");
    await bot.press("🔁");
    await bot.tap(bot.view().buttons[0]!.callback_data!);
    await bot.press("✅");
    expect(await why(44)).toContain("немає у твоєму плані");
  });

  it("назва, що вже в лапках, — без подвійних", async () => {
    await run("UPDATE exercises SET name_uk = '«Мертвий жук»' WHERE id = 3");
    await bot.start();
    await goTo(3);
    expect(bot.view().text).toContain("замість «Мертвий жук».");
    await bot.tap("h:44");
    expect(bot.view().text).toContain("стоїть замість «Мертвий жук»:");
  });

  it("робоча вага з анкети: не «почни з легкої» й не «ще не пробували»", async () => {
    await repo.setStartWeight(OWNER, 44, 50, 10, T0);
    await bot.start();
    await goTo(3);
    expect(bot.view().text).toContain("ціль <b>50 кг × 8</b>");
    expect(bot.view().text).toContain("🆕 Сьогодні інше - замість «Тяга верхнього блока».\n<i>Чому: працює на те саме, що звична. Вага - з анкети.</i>");
    // Вагу змінили кнопкою — вона вже не анкетна.
    await bot.press("⚖️ Вага");
    await bot.say("40");
    expect(bot.view().text).toContain("ціль <b>40 кг × 8</b>");
    expect(bot.view().text).toContain("<i>Чому: працює на те саме, що звична.</i>");
  });

  it("після повернення до звичної меню «🔁» не пропонує її ж", async () => {
    await bot.start();
    await goTo(3);
    await bot.press("🔁");
    await bot.tap(bot.view().buttons[0]!.callback_data!);
    await bot.press("🔁");
    expect(bot.view().text).toContain("Тяга верхнього блока");
    expect(bot.view().buttons.map((b) => b.text)).not.toContain("Тяга верхнього блока");
    // Інших замін у звичної немає — і кнопки, що відкрила б порожнє меню, немає.
    await run("DELETE FROM exercise_substitutes");
    await bot.press("↩️ Назад");
    expect(bot.view().text).toContain("Тяга верхнього блока");
    expect(bot.view().buttons.map((b) => b.text)).not.toContain("🔁 Замінити");
  });

  it("P7.4.4, P7.4.16 оператор старту відкидає вправу, яка вже в дні або стала протипоказаною: слот звичайний", async () => {
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const start = async (picks: { slotId: number; exerciseId: number }[]) => {
      await run("DELETE FROM workout_slots");
      await run("DELETE FROM workouts");
      const { workout } = (await repo.startWorkout(OWNER, day.id, T0, picks))!;
      return (await repo.getWorkoutDay(OWNER, workout))!.slots.map((s) => [s.exercise.id, s.fresh]);
    };
    const usual = day.slots.map((s) => [s.exercise.id, false]);
    expect(await start([{ slotId: 3, exerciseId: 44 }])).toEqual(usual.map((s, i) => (i === 2 ? [44, true] : s)));
    expect(await start([{ slotId: 3, exerciseId: 2 }])).toEqual(usual);
    expect(await start([{ slotId: 3, exerciseId: 44 }, { slotId: 4, exerciseId: 44 }])).toEqual(usual.map((s, i) => (i === 2 ? [44, true] : s)));
    expect(await start([{ slotId: 8, exerciseId: 44 }])).toEqual(usual); // слот іншого дня
    // Повтор старту в ту саму мілісекунду з іншим вибором: діє перший.
    await start([{ slotId: 3, exerciseId: 44 }]);
    await repo.startWorkout(OWNER, day.id, T0, [{ slotId: 3, exerciseId: 45 }]);
    expect((await freshRows()).map((r) => r.e)).toEqual([44]);
    expect(catalog.get(22)!.stress).toContain("shoulder");
    await repo.upsertProfile(OWNER, { limits: "shoulder" }, T0);
    expect(await start([{ slotId: 4, exerciseId: 22 }])).toEqual(usual);
  });

  it("P7.4.10 вибір кинув виняток — тренування почато звичайним, у лозі novelty_failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    bot.env = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (t, k) => {
          if (k === "prepare") return (q: string) => { if (q.includes("AS slot_id")) throw new Error("D1_ERROR"); return t.prepare(q); };
          const v = Reflect.get(t, k) as unknown;
          return typeof v === "function" ? (v as () => unknown).bind(t) : v;
        },
      }),
    };
    await bot.say("/trening");
    expect(bot.view().text).toContain("Розминка");
    expect(warn.mock.calls.map((c) => c[0])).toContain("novelty_failed");
    expect(await freshRows()).toEqual([]);
    expect(await all("SELECT COUNT(*) AS n FROM workout_slots")).toEqual([{ n: 5 }]);
  });
});

describe("P7.4.11, P7.4.15 «Чому» і вага після паузи у вправі", () => {
  /** Вправу 44 робили 60 × 10,10,10 `days` днів тому; решту часу людина тренувалась кожні 3 дні. */
  async function pause(days: number, opts: { busy?: boolean; level?: Novelty; reps?: number } = {}): Promise<string> {
    await run("UPDATE program_exercises SET rep_min = 6, rep_max = 10 WHERE id = 3");
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const at = T0 + 100 * DAY;
    const workout = async (startedAt: number, slotId: number, exerciseId: number, weight: number) => {
      const { workout: w } = (await repo.startWorkout(OWNER, day.id, startedAt))!;
      await run("UPDATE workout_slots SET exercise_id = ? WHERE workout_id = ? AND program_exercise_id = ?", exerciseId, w.id, slotId);
      for (let n = 1; n <= 3; n++)
        expect(await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: slotId, exerciseId, setNo: n, weightKg: weight, reps: opts.reps ?? 10, prescribedWeightKg: weight, prescribedReps: 10, skipped: false })).toBe(true);
      await repo.finishWorkout(OWNER, w.id, 3, startedAt + MIN);
    };
    await workout(at - days * DAY, 3, 44, 60);
    if (opts.busy !== false) for (let d = days - 3; d > 0; d -= 3) await workout(at - d * DAY, 1, 1, 60);
    await repo.setNovelty(OWNER, "some", T0); // свіжа приходить лише тому, хто хоче нового
    bot.now = at;
    await repo.startWorkout(OWNER, day.id, at, [{ slotId: 3, exerciseId: 44 }]);
    await repo.setNovelty(OWNER, opts.level ?? "some", T0);
    await bot.say("/trening");
    await goTo(3);
    return bot.view().text;
  }

  it("28 днів — остання вага без підвищення й «Беремо останню вагу»; техніку не розкрито", async () => {
    const text = await pause(28);
    expect(text).toContain("ціль <b>60 кг × 10</b>");
    expect(text).toContain("🆕 Сьогодні інше - замість «Тяга верхнього блока».\n<i>Чому: не робили 4 тиж. Беремо останню вагу.</i>");
    expect(text).not.toContain("Техніка</b>");
  });
  it("27 днів — 65 × 6, «Продовжуємо, де зупинились»", async () => {
    const text = await pause(27);
    expect(text).toContain("ціль <b>65 кг × 6</b>");
    expect(text).toContain("<i>Чому: не робили 3 тиж. Продовжуємо, де зупинились.</i>");
  });
  it("6 днів — «чергуємо»", async () => {
    expect(await pause(6)).toContain("<i>Чому: чергуємо, щоб не набридало.</i>");
  });
  it("вага тіла: «останньої ваги» не буває", async () => {
    await run("UPDATE exercises SET equipment = 'bodyweight', weight_step_kg = 0, min_weight_kg = 0 WHERE id = 44");
    const text = await pause(28);
    expect(text).toContain("<i>Чому: не робили 4 тиж.</i>");
  });
  it("рівень змінили посеред вправи — другий підхід за призначенням першого", async () => {
    await pause(28, { level: "off" });
    await bot.press("✅");
    await repo.setNovelty(OWNER, "some", bot.now);
    await bot.say("/trening");
    expect(bot.view().text).toContain("Підхід 2/3 · ціль <b>65 кг × 6</b>");
    await bot.press("✅");
    expect(await all("SELECT DISTINCT prescribed_weight_kg AS w, prescribed_reps AS r FROM workout_sets s JOIN workouts w ON w.id = s.workout_id WHERE w.status = 'active' AND s.exercise_id = 44")).toEqual([{ w: 65, r: 6 }]);
  });
  it("рівень змінили посеред вправи — і пропуск решти пишеться з тим самим призначенням", async () => {
    await pause(28, { level: "off" });
    await bot.press("✅");
    await repo.setNovelty(OWNER, "some", bot.now);
    await bot.press("⏭");
    expect(await all("SELECT DISTINCT prescribed_weight_kg AS w, prescribed_reps AS r FROM workout_sets s JOIN workouts w ON w.id = s.workout_id WHERE w.status = 'active' AND s.exercise_id = 44")).toEqual([{ w: 65, r: 6 }]);
  });
  it("рівень off — 65 × 6, хоч вправи не робили 28 днів, і «останньої ваги» не обіцяємо", async () => {
    const text = await pause(28, { level: "off" });
    expect(text).toContain("ціль <b>65 кг × 6</b>");
    expect(text).toContain("<i>Чому: не робили 4 тиж.</i>");
  });
  it("перерва в тренуваннях — лише рядок перерви", async () => {
    const text = await pause(28, { busy: false });
    expect(text).toContain("🆕 Сьогодні інше");
    expect(text).not.toContain("Чому:");
    expect(text).toMatch(/[Пп]ерерв/);
  });
});

describe("дані для вибору", () => {
  const plan = async (profile: PlanProfile) => {
    const r = buildPlan(profile, planCatalog, 0);
    if (!r.ok) return false;
    expect((await repo.activatePlan(OWNER, r.plan, 1)).ok).toBe(true);
    return true;
  };

  it("getNoveltyContext: програма, каталог і історія ті самі, що в тестах рушія", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await doneWorkout();
    const c = await repo.getNoveltyContext(OWNER);
    expect(c.program).toEqual(AB);
    expect(c.catalog.size).toBe(56);
    for (const e of c.catalog.values()) {
      const want = catalog.get(e.id)! as unknown as Record<string, unknown>;
      for (const k of Object.keys(e) as (keyof typeof e)[]) expect(e[k], `${e.slug}.${k}`).toEqual(want[k]);
    }
    expect(c.history).toEqual([{ startedAt: T0, slots: AB[0]!.slots.map((s) => ({ slotId: s.id, fresh: s.id === 3 ? 44 : null, rows: [{ exerciseId: s.id === 3 ? 44 : s.exerciseId, skipped: false }] })) }]);
    expect((await repo.getNoveltyContext(222)).program).toEqual([]);
    expect((await repo.getNoveltyContext(222)).history).toEqual([]);
  });

  it("«опора» в SQL = referenceSlots рушія, на планах анкети", async () => {
    await doneWorkout();
    let checked = 0;
    for (const daysPerWeek of [2, 3, 4, 5]) {
      for (const place of ["gym", "home"] as const) {
        if (!(await plan({ goal: "muscle", level: "mid", daysPerWeek, sessionMin: 60, place, limits: [] }))) continue;
        const { program } = await repo.getNoveltyContext(OWNER);
        const want = referenceExercises(program, catalog);
        for (const id of [1, 2, 3, 4, 5]) {
          const h = await repo.getPrescriptionHistory(OWNER, id, 1);
          expect(h.sessions, String(id)).toHaveLength(1);
          expect(h.reference, `${daysPerWeek} ${place} ${id}`).toBe(want.has(id));
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("P7.4.16 fitsProfile ⇒ fitsUser для кожної вправи й обмеження", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const slot = day.slots[4]!;
    for (const place of ["gym", "home"] as const)
      for (const limits of [[], ["knee"], ["back"], ["shoulder"], ["wrist"]] as Limit[][]) {
        await repo.upsertProfile(OWNER, { place, limits: limits.join(",") }, 1);
        const profile: PlanProfile = { goal: "muscle", level: "adv", daysPerWeek: 3, sessionMin: 60, place, limits };
        const fits = [...catalog.values()].filter((e) => fitsProfile(e, profile) && !day.slots.some((s) => s.exercise.id === e.id));
        const { workout } = (await repo.startWorkout(OWNER, day.id, T0))!;
        const taken: number[] = [];
        for (const e of fits) {
          await run("UPDATE workout_slots SET fresh = 0, exercise_id = ? WHERE program_exercise_id = ?", slot.exercise.id, slot.id);
          await repo.startWorkout(OWNER, day.id, T0, [{ slotId: slot.id, exerciseId: e.id }]);
          if ((await freshRows())[0]?.e === e.id) taken.push(e.id);
        }
        expect(taken, `${place} ${limits.join()}`).toEqual(fits.map((e) => e.id));
        await run("DELETE FROM workout_slots");
        await run("DELETE FROM workouts WHERE id = ?", workout.id);
      }
  }, 30_000);

  it("«Без змін» натиснули між вибором свіжої й стартом — свіжої вже немає; з «Трохи» — є", async () => {
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const picks = [{ slotId: 3, exerciseId: 44 }]; // вибрано, поки рівень ще був «Трохи»
    await repo.setNovelty(OWNER, "off", T0);
    await repo.startWorkout(OWNER, day.id, T0, picks);
    expect(await freshRows()).toEqual([]);
    await run("DELETE FROM workout_slots");
    await run("DELETE FROM workouts");
    await repo.setNovelty(OWNER, "some", T0);
    await repo.startWorkout(OWNER, day.id, T0, picks);
    expect((await freshRows()).map((r) => r.e)).toEqual([44]);
  });

  it("бюджет D1: старт off +0, some не більше +3; екран вправи +0", async () => {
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
    const cost = async (level: Novelty | null, enabled: boolean) => {
      await bot.fresh();
      if (level) await repo.setNovelty(OWNER, level, T0);
      bot.noveltyEnabled = enabled;
      bot.env = counting;
      const out: number[] = [];
      for (const act of [() => bot.say("/trening"), () => bot.press("Пропустити"), () => bot.press("✅")]) {
        n = 0;
        await act();
        out.push(n);
      }
      return out;
    };
    const base = await cost(null, false);
    expect(await cost(null, true)).toEqual(base);
    expect(await cost("off", true)).toEqual(base);
    const some = await cost("some", true);
    expect(some[0]! - base[0]!).toBeLessThanOrEqual(3);
    expect(some.slice(1)).toEqual(base.slice(1));
  });
});
