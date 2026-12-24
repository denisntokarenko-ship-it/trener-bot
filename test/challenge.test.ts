// Виклик дня (7.3e): критерії P7.8 і гонка Г11 з docs/spec/phase-7-challenge.md. Правило вибору — novelty.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { DAY, MIN, T0, createFlowBot } from "./flow-kit";
import { OWNER, env, outgoingProblems } from "./helpers";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const rows = () => all<{ code: string; status: string; value: number | null }>("SELECT code, status, value FROM challenges ORDER BY id");
const buttons = () => bot.view().buttons.map((b) => b.text);
const messages = () => bot.tg.calls.filter((c) => c.method === "sendMessage").length;

/** Готове тренування наступного дня: повтори «вгору-вниз», тож інших карток до кінця блоку немає; оцінка — кнопкою. */
async function workout(n: number, o: { effort?: number; cut?: boolean } = {}): Promise<void> {
  const day = (await repo.getProgramDay(OWNER, n % 2 ? "B" : "A"))!;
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
    expect(bot.view().text).toBe("🎯 <b>Виклик дня</b>, за бажанням: Планка на ліктях\nЗроби й натисни, скільки вийшло (секунд).\n<i>Зупинись, щойно техніка псується або щось болить.</i>");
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

  it("P7.8.2 обмеження з анкети: коліно — ні «стільця», ні присідань", async () => {
    await repo.upsertProfile(OWNER, { limits: "knee" }, T0);
    await series(0, 9);
    expect((await rows()).map((r) => r.code)).toEqual(["pushup", "plank", "bridge60"]);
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
    expect(bot.view().text).toContain("Віджимання поспіль\nТвій рекорд: <b>15 повт.</b>");
    expect(buttons()).toEqual(["11", "13", "15", "17", "19", "⏭ Пропустити"]);
    await bot.press("15");
    expect(bot.view().text).toBe("🎯 Віджимання поспіль: <b>15 повт.</b>");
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
    expect(bot.answer()).toBe("Вже вибрано");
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
    bot.noveltyEnabled = undefined;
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
    expect(await repo.createChallenge(222, 3, "calf", T0)).toBe(null);
    expect(await repo.createChallenge(OWNER, 3, "calf", T0)).not.toBe(null);
    expect(await repo.createChallenge(OWNER, 3, "plank", T0)).toBe(null);
    await repo.setNovelty(OWNER, "off", T0);
    expect(await repo.createChallenge(OWNER, 2, "plank", T0)).toBe(null);
  });
});
