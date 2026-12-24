// Виклик дня (7.3e): критерії P7.8 і гонка Г11 з docs/spec/phase-7-challenge.md. Правило вибору — novelty.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHALLENGE_TEXT, challengeText } from "../src/bot/texts";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { CHALLENGES } from "../src/domain/novelty";
import { buildPlan } from "../src/domain/plan";
import { DAY, MIN, T0, createFlowBot } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";
import { planCatalog } from "./novelty-kit";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const rows = () => all<{ code: string; status: string; value: number | null }>("SELECT code, status, value FROM challenges ORDER BY id");
const buttons = () => bot.view().buttons.map((b) => b.text);
const offered = async () => (await all<{ id: number }>("SELECT id FROM challenges WHERE status = 'offered' ORDER BY id")).map((r) => r.id);
/** Виклик у БД напряму, повз чергу; тренування має існувати, другого виклику на нього немає. */
const insert = (userId: number, workoutId: number, code: string, value: number) =>
  run("INSERT INTO challenges (user_id, workout_id, code, status, value, created_at) VALUES (?, ?, ?, 'done', ?, ?)", userId, workoutId, code, value, bot.now);
const messages = () => bot.tg.calls.filter((c) => c.method === "sendMessage").length;

/** Готове тренування наступного дня: повтори «вгору-вниз», тож інших карток до кінця блоку немає; оцінка — кнопкою. */
async function workout(n: number, o: { effort?: number; cut?: boolean } = {}): Promise<void> {
  const { days } = (await repo.getActiveProgram(OWNER))!; // дні по черзі: A, B (у нового плану — FA, FB)
  const day = (await repo.getProgramDay(OWNER, days[n % days.length]!.code))!;
  const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
  for (const s of (await repo.getWorkoutDay(OWNER, w))!.slots)
    for (let i = 1; i <= s.sets; i++)
      await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: i, weightKg: 40, reps: 7 + (Math.floor(n / 2) % 2), prescribedWeightKg: 40, prescribedReps: 8, skipped: false });
  if (o.cut) await run("UPDATE workout_slots SET plan_sets = plan_sets + 1 WHERE workout_id = ? AND position = 1", w.id);
  bot.now += 40 * MIN;
  await bot.tap(`f:${w.id}:${o.effort ?? 3}`);
  bot.now += 2 * DAY;
}
const series = async (from: number, to: number): Promise<void> => {
  for (let n = from; n < to; n++) await workout(n);
};

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
  await repo.setNovelty(OWNER, "some", T0);
});
afterEach(() => {
  expect(outgoingProblems(bot.tg.calls)).toEqual([]);
  vi.restoreAllMocks();
});

describe("P7.8 виклик дня", () => {
  it("P7.8.1 «Трохи»: після 3-го й 6-го done — так, після 1, 2, 4, 5 — ні; щоразу інший", async () => {
    for (let n = 0; n < 6; n++) {
      await workout(n);
      expect((await rows()).length, `після ${n + 1}-го`).toBe(Math.floor((n + 1) / 3));
    }
    expect((await rows()).map((r) => r.code)).toEqual(["pushup", "plank"]);
    expect(bot.view().text).toBe("🎯 <b>Виклик дня</b>, за бажанням: Планка на ліктях\nЛікті під плечима, тіло рівною лінією, таз не провисає.\nЗроби й натисни, скільки вийшло (секунд).\nВийшло між числами - натисни менше.\n<i>Зупинись, щойно техніка псується або щось болить.</i>");
    expect(buttons()).toEqual(["20", "30", "45", "60", "90", "⏭ Пропустити"]);
  });

  it("P7.8.1 «Більше» — кожне друге; оцінка 5 чи скорочене тренування — без виклику", async () => {
    await repo.setNovelty(OWNER, "more", T0);
    await series(0, 2);
    expect(await rows()).toHaveLength(1);
    await workout(2);
    await workout(3, { effort: 5 });
    await workout(4);
    await workout(5, { cut: true });
    expect(await rows()).toHaveLength(1);
  });

  it("P7.8.1 прийшла інша картка — виклику немає", async () => {
    await series(0, 12);
    expect(bot.view().text).toContain("12 тренувань позаду");
    expect((await rows()).map((r) => r.code)).toEqual(["pushup", "plank", "wallsit"]);
  });

  it("новий план — тренування для виклику рахуються з нуля", async () => {
    await series(0, 2);
    const plan = buildPlan({ goal: "muscle", level: "novice", daysPerWeek: 2, sessionMin: 60, place: "gym", limits: [] }, planCatalog, 0);
    if (!plan.ok) throw new Error("план не склався");
    expect((await repo.activatePlan(OWNER, plan.plan, bot.now)).ok).toBe(true);
    bot.now += DAY;
    for (const n of [2, 3]) await workout(n); // 3-тє й 4-те всього, 1-ше й 2-ге нового плану
    expect(await rows()).toEqual([]);
    await workout(4); // 3-тє нового плану
    expect(await rows()).toHaveLength(1);
  });

  it("P7.8.2 обмеження з анкети: коліно — ні «стільця», ні присідань", async () => {
    await repo.upsertProfile(OWNER, { limits: "knee" }, T0);
    await series(0, 9);
    expect((await rows()).map((r) => r.code)).toEqual(["pushup", "plank", "bridge60"]);
    expect(bot.view().text).toContain("за бажанням: Сідничний місток за 60 с\nЛяж на спину, ноги зігнуті: піднімай таз і опускай.");
  });

  it("результат, рекорд і наступна сітка довкола нього", async () => {
    await series(0, 3);
    await bot.press("15");
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>15 повт.</b> 🏆 новий рекорд");
    expect(buttons()).toEqual([]);
    expect(await rows()).toEqual([{ code: "pushup", status: "done", value: 15 }]);
    // Решту завдань уже пропонували пізніше — черга знову за віджиманнями.
    await repo.upsertProfile(OWNER, { limits: "knee,back" }, T0);
    await workout(3);
    for (const [i, code] of ["bridge60", "calf"].entries()) await run("INSERT INTO challenges (user_id, workout_id, code, status, created_at) VALUES (?, ?, ?, 'skipped', ?)", OWNER, i + 1, code, bot.now);
    await series(4, 6);
    expect(bot.view().text).toContain("Віджимання поспіль\nТіло рівною лінією, груди майже до підлоги. Можна з колін.\nТвій рекорд: <b>15 повт.</b>");
    expect(buttons()).toEqual(["11", "13", "15", "17", "19", "⏭ Пропустити"]);
    await bot.press("15");
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>15 повт.</b>");
  });

  it("текст кожного завдання: як робити одним рядком і підказка про числа, без довгого тире", () => {
    expect(CHALLENGES.map((c) => challengeText(c, null).split("\n")[1])).toEqual([
      "Тіло рівною лінією, груди майже до підлоги. Можна з колін.",
      "Лікті під плечима, тіло рівною лінією, таз не провисає.",
      "Спина до стіни, коліна під прямим кутом.",
      "Сідай, доки стегна не стануть паралельні підлозі, і вставай повністю.",
      "Ляж на спину, ноги зігнуті: піднімай таз і опускай.",
      "Піднімайся на носки якомога вище й повільно опускайся. Можна триматись за стіну.",
    ]);
    expect(CHALLENGE_TEXT.bridge60).toBe("Сідничний місток за 60 с");
    for (const c of CHALLENGES) {
      expect(challengeText(c, 30)).toContain("\nВийшло між числами - натисни менше.\n");
      expect(challengeText(c, 30)).not.toMatch(/[—–]/);
    }
  });

  it("два відкриті виклики одного виду: відповідь на старий не ламає кнопок нового, рекорд — від найкращого зараз", async () => {
    await series(0, 3);
    const [first] = await offered();
    const second = (await repo.createChallenge(OWNER, 1, "pushup", null, bot.now))!;
    await bot.tap(`z:c:${first}:25`);
    await bot.tap(`z:c:${second}:10`); // 10 — з кнопок другого виклику, хоч рекорд тепер 25
    expect(await rows()).toEqual([
      { code: "pushup", status: "done", value: 25 },
      { code: "pushup", status: "done", value: 10 },
    ]);
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>10 повт.</b>");
    // Те саме, коли на момент показу рекорд уже був.
    await run("DELETE FROM challenges");
    await insert(OWNER, 1, "pushup", 12);
    const a = (await repo.createChallenge(OWNER, 2, "pushup", 12, bot.now))!;
    const b = (await repo.createChallenge(OWNER, 3, "pushup", 12, bot.now))!;
    await bot.tap(`z:c:${a}:16`);
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>16 повт.</b> 🏆 новий рекорд");
    await bot.tap(`z:c:${b}:14`); // сітка від 12: 8 10 12 14 16; 14 < 16 — не рекорд
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>14 повт.</b>");
    await bot.tap(`z:c:${b}:18`);
    expect(bot.answer()).toBe("Це вже неактуально");
  });

  it("рекорд лише свій і свого виду: чужі 500 і 500 іншого завдання не видно ні в кнопках, ні в тексті", async () => {
    await repo.upsertProfile(OWNER, { limits: "knee,shoulder,back,wrist" }, T0); // лишаються місток і носки
    await series(0, 3);
    await bot.press("20");
    expect(await rows()).toEqual([{ code: "bridge60", status: "done", value: 20 }]);
    await repo.upsertUser(222, "Інший", 0);
    await insert(222, 1, "bridge60", 500);
    await insert(OWNER, 2, "calf", 500);
    await series(3, 6);
    expect(bot.view().text).toContain("Сідничний місток за 60 с");
    expect(bot.view().text).toContain("Твій рекорд: <b>20 повт.</b>");
    expect(buttons()).toEqual(["14", "17", "20", "23", "26", "⏭ Пропустити"]);
    await bot.press("23"); // число лише з сітки довкола свого рекорду
    expect(bot.view().text).toBe("🎯 Сідничний місток за 60 с: <b>23 повт.</b> 🏆 новий рекорд");
  });

  it("«Без змін» гасить відкритий виклик, як картки: стара кнопка нічого не пише; чужий і виконаний лишаються", async () => {
    await series(0, 3);
    const [id] = await offered();
    await repo.upsertUser(222, "Інший", 0);
    await run("INSERT INTO challenges (user_id, workout_id, code, status, created_at) VALUES (222, 1, 'calf', 'offered', ?)", bot.now);
    await insert(OWNER, 2, "plank", 30);
    await repo.setNovelty(OWNER, "off", bot.now);
    expect(await rows()).toEqual([
      { code: "pushup", status: "skipped", value: null },
      { code: "calf", status: "offered", value: null },
      { code: "plank", status: "done", value: 30 },
    ]);
    const edits = () => bot.tg.calls.filter((c) => c.method === "editMessageReplyMarkup");
    const before = edits().length;
    await bot.tap(`z:c:${id}:10`);
    expect(bot.answer()).toBe("Це вже неактуально");
    expect(edits()).toHaveLength(before + 1);
    expect(edits().at(-1)!.payload.reply_markup).toBeUndefined(); // кнопки прибрано
    expect((await rows())[0]).toEqual({ code: "pushup", status: "skipped", value: null });
  });

  it("«Трохи» → «Більше» відкритий виклик не гасить", async () => {
    await series(0, 3);
    await repo.setNovelty(OWNER, "more", bot.now);
    expect(await rows()).toEqual([{ code: "pushup", status: "offered", value: null }]);
    await bot.press("15");
    expect(await rows()).toEqual([{ code: "pushup", status: "done", value: 15 }]);
  });

  it("P7.8.3 [⏭] — skipped; програма, наступний день і лічильник блоку ті самі", async () => {
    const program = await all("SELECT * FROM program_exercises ORDER BY id");
    await series(0, 3);
    await bot.press("⏭");
    expect(bot.view().text).toBe("Гаразд, без виклику.");
    expect(await rows()).toEqual([{ code: "pushup", status: "skipped", value: null }]);
    expect(await all("SELECT * FROM program_exercises ORDER BY id")).toEqual(program);
    expect(await all("SELECT id FROM novelty_offers")).toEqual([]);
    await series(3, 12);
    expect(bot.view().text).toContain("12 тренувань позаду");
  });

  it("P7.8.4, Г11 число й пропуск одночасно — один результат; число не з кнопок, чуже, битий формат — без запису", async () => {
    await series(0, 3);
    const id = (await all<{ id: number }>("SELECT id FROM challenges"))[0]!.id;
    for (const data of [`z:c:${id}:12`, `z:c:${id}:0`, `z:c:${id}:999`, `z:c:${id}:-5`, `z:c:${id + 1}:10`, `z:c:${id}:`]) {
      await bot.tap(data);
      expect(bot.answer(), data).toBe("Це вже неактуально");
    }
    await repo.upsertUser(222, "Інший", 0);
    await bot.tap(`z:c:${id}:10`, 222);
    expect(bot.answer()).toBe("Це вже неактуально");
    expect(await repo.decideChallenge(222, id, 10, T0)).toBe(false);
    expect(await rows()).toEqual([{ code: "pushup", status: "offered", value: null }]);
    await Promise.all([bot.tap(`z:c:${id}:10`), bot.tap(`z:c:${id}:s`)]);
    const after = await rows();
    expect(after).toHaveLength(1);
    expect([10, null]).toContain(after[0]!.value);
    await bot.tap(`z:c:${id}:20`);
    // Є результат — «Вже вибрано»; виграв пропуск — «неактуально».
    expect(bot.answer()).toBe(after[0]!.value === null ? "Це вже неактуально" : "Вже вибрано");
    expect(await rows()).toEqual(after);
  });

  it.each([null, "off"] as const)("P7.8.5 рівень %s: 9 тренувань — жодного виклику", async (level) => {
    await run("UPDATE users SET novelty = ?, novelty_offered_at = 1", level);
    const before = messages();
    await series(0, 9);
    expect(await rows()).toEqual([]);
    expect(messages()).toBe(before);
  });

  it("P7.3.7 вимкнено, а рівень some — виклику немає, стара кнопка «неактуально»", async () => {
    await series(0, 3);
    const data = bot.dataOf("10");
    bot.noveltyEnabled = false;
    await bot.tap(data);
    expect(bot.answer()).toBe("Це вже неактуально");
    await series(3, 6);
    expect(await rows()).toEqual([{ code: "pushup", status: "offered", value: null }]);
  });

  it("не дійшов — рядка немає; «Без змін», поки бот рахував, чи друге на те саме тренування — теж", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await series(0, 2);
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(init?.body).includes("Виклик дня") ? new Response(JSON.stringify({ ok: false, error_code: 500, description: "x" }), { status: 500 }) : bot.tg.fetch(input, init)) as typeof fetch;
    await workout(2);
    expect(await rows()).toEqual([]);
    expect(warn.mock.calls.map((c) => c[0])).toContain("novelty_card_failed");
    expect(await repo.createChallenge(222, 3, "calf", null, T0)).toBe(null);
    expect(await repo.createChallenge(OWNER, 3, "calf", null, T0)).not.toBe(null);
    expect(await repo.createChallenge(OWNER, 3, "plank", null, T0)).toBe(null);
    await repo.setNovelty(OWNER, "off", T0);
    expect(await repo.createChallenge(OWNER, 2, "plank", null, T0)).toBe(null);
  });
});
