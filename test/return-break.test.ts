import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { prescribeSlot } from "../src/bot/prescribe";
import { returnLine } from "../src/bot/texts";
import { createDb } from "../src/db/client";
import { createRepo, type ProgramDay } from "../src/db/repo";
import { nextPrescription } from "../src/domain/progression";
import { findBreak, prescribeWithReturn, type DatedSession } from "../src/domain/return-break";
import { OWNER, botInfo, env, fakeTelegram, outgoingProblems, resetDb, textUpdate, webhookRequest } from "./helpers";

const DAY = 86_400_000;
const TZ = "Europe/Kyiv";
const T0 = Date.UTC(2026, 0, 12, 10); // Пн 12:00 за Києвом, далеко від переходів часу
const ex = { weightStepKg: 5, minWeightKg: 20 };
const slot = { repMin: 6, repMax: 10 };
const body = { weightStepKg: 0, minWeightKg: 0 };
const bodySlot = { repMin: 8, repMax: 12 };

const session = (day: number, weightKg: number, reps: number | number[], effort = 3): DatedSession => {
  const list = Array.isArray(reps) ? reps : [reps, reps, reps];
  return { startedAt: T0 + day * DAY, plannedSets: 3, effort, sets: list.map((r, i) => ({ setNo: i + 1, weightKg, reps: r, skipped: false })) };
};
const at = (h: DatedSession[], day: number, o: { ex?: typeof ex; slot?: typeof slot; starts?: number[] } = {}) =>
  prescribeWithReturn(h, o.ex ?? ex, o.slot ?? slot, null, { starts: o.starts ?? h.map((s) => s.startedAt), at: T0 + day * DAY, tz: TZ });
const pick = (p: { weightKg: number; targetReps: number }) => [p.weightKg, p.targetReps];

/** Людина робить рівно призначене; повертає призначення кожного з `days`. */
function follow(h: DatedSession[], days: number[], o: Parameters<typeof at>[2] = {}): number[][] {
  const hist = [...h];
  return days.map((d) => {
    const p = at(hist, d, o);
    hist.push(session(d, p.weightKg, p.targetReps));
    return pick(p);
  });
}

describe("повернення після перерви: скільки знімаємо", () => {
  it.each([
    [9, 60, 9, "reps", null],
    [10, 50, 6, "return", 60],
    [27, 50, 6, "return", 60],
    [28, 45, 6, "return", 60],
    [55, 45, 6, "return", 60],
    [56, 40, 6, "return", 60],
    [400, 40, 6, "return", 60],
  ])("%i днів після 60 × 8 → %d × %d", (gap, w, r, reason, from) => {
    const p = at([session(0, 60, 8)], gap);
    expect([p.weightKg, p.targetReps, p.reason, p.easedFrom?.weightKg ?? null]).toEqual([w, r, reason, from]);
  });

  it("межа — календарні дні людини, а не 240 годин: перехід на літній час не зсуває її", () => {
    // 2026-03-29 — перехід. 20.03 23:30 → 30.03 00:30 за Києвом: 10 дат, але менше 9,1 доби.
    const a = Date.UTC(2026, 2, 20, 21, 30);
    const b = Date.UTC(2026, 2, 29, 21, 30);
    expect(b - a).toBe(9 * DAY);
    expect(findBreak([a], b, TZ)?.returnAt).toBe(b);
    expect(findBreak([a], b, "UTC")).toBeNull();
  });

  it("нижче мінімальної ваги не йде: легше стає повторами", () => {
    const p = at([session(0, 20, 10)], 60);
    expect([p.weightKg, p.targetReps, p.easedFrom]).toEqual([20, 7, { weightKg: 20, targetReps: 10 }]);
  });

  it("вага тіла: менше повторів, але не нижче мінімуму діапазону", () => {
    const h = [session(0, 0, 12)];
    expect(pick(at(h, 12, { ex: body, slot: bodySlot }))).toEqual([0, 10]);
    expect(pick(at(h, 90, { ex: body, slot: bodySlot }))).toEqual([0, 8]);
  });

  it("без історії вправи — калібрування, як і було", () => {
    const p = prescribeWithReturn([], ex, slot, { weightKg: 40, reps: 8 }, { starts: [T0], at: T0 + 30 * DAY, tz: TZ });
    expect([p.weightKg, p.targetReps, p.reason, p.easedFrom]).toEqual([40, 6, "calibration", null]);
  });
});

describe("шлях назад", () => {
  it("2 тижні: один легкий день, потім вага до перерви, далі звичайна прогресія", () => {
    expect(follow([session(0, 60, 8)], [14, 18, 22])).toEqual([[50, 6], [60, 8], [60, 9]]);
  });
  it("6 тижнів: 80 → 90 → 100 %", () => {
    expect(follow([session(0, 60, 8)], [42, 46, 50, 54])).toEqual([[45, 6], [50, 6], [60, 8], [60, 9]]);
  });
  it("10 тижнів: 70 → 80 → 90 → 100 %", () => {
    expect(follow([session(0, 60, 8)], [70, 73, 76, 79, 82])).toEqual([[40, 6], [45, 6], [50, 6], [60, 8], [60, 9]]);
  });
  it("вага тіла: повтори повертаються", () => {
    expect(follow([session(0, 0, 11)], [42, 46, 50, 54], { ex: body, slot: bodySlot })).toEqual([[0, 8], [0, 9], [0, 11], [0, 12]]);
  });
  it("успіх перед перервою не дає підвищення одразу після неї", () => {
    expect(follow([session(0, 60, 10)], [14, 18, 22])).toEqual([[50, 6], [60, 10], [65, 6]]);
  });
  it("дві невдачі перед перервою: повертаємось до вже зниженої ваги", () => {
    const h = [session(0, 60, 5), session(3, 60, 5)];
    expect(follow(h, [17, 21, 25])).toEqual([[45, 6], [50, 6], [50, 7]]);
  });
  it("людина взяла більше за призначене: наступна сходинка не нижча", () => {
    const h = [session(0, 60, 8), session(70, 50, 8)];
    expect(pick(at(h, 73))).toEqual([50, 6]);
  });
  it("одразу взяла повну вагу — повернення закінчено", () => {
    const h = [session(0, 60, 8), session(70, 60, 8)];
    expect(pick(at(h, 73))).toEqual([60, 9]);
  });
  it("не дотягнула навіть легку вагу — рахуємо чесно від неї", () => {
    const h = [session(0, 60, 8), session(70, 40, [6, 5, 4])];
    expect(at(h, 73)).toMatchObject({ weightKg: 40, targetReps: 7, reason: "reps", easedFrom: null });
  });
  it("друга перерва посеред повернення не скорочує шлях", () => {
    const h = [session(0, 60, 8), session(70, 40, 6)];
    expect(follow(h, [82, 85, 88])).toEqual([[45, 6], [50, 6], [60, 8]]);
  });
});

describe("вправа, яку давно не робили, хоча тренувались", () => {
  const regular = Array.from({ length: 13 }, (_, i) => T0 + i * 3 * DAY);
  it("людина не робила перерви — вага не знижується", () => {
    expect(at([session(0, 60, 8)], 38, { starts: regular })).toMatchObject({ weightKg: 60, targetReps: 9, easedFrom: null });
  });
  it("після повернення минуло багато тренувань — вправа стартує вже з пізнішої сходинки", () => {
    const back = (n: number) => [T0, ...Array.from({ length: n }, (_, i) => T0 + (70 + i * 2) * DAY)];
    const p = (n: number) => pick(at([session(0, 60, 8)], 70 + n * 2, { starts: back(n) }));
    expect([p(0), p(2), p(3), p(6), p(9), p(12)]).toEqual([[40, 6], [40, 6], [45, 6], [50, 6], [60, 8], [60, 9]]);
  });
});

it("без перерви — рівно nextPrescription на випадкових історіях", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let k = 0; k < 500; k++) {
    let d = 0;
    const h = Array.from({ length: 1 + rnd(6) }, () => session((d += 1 + rnd(9)), 20 + 5 * rnd(8), [4 + rnd(8), 4 + rnd(8), 4 + rnd(8)], 1 + rnd(5)));
    const { easedFrom, ...p } = at(h, d + rnd(10));
    expect(easedFrom).toBeNull();
    expect(p).toEqual(nextPrescription(h, ex, slot));
  }
});

describe("через базу й екран", () => {
  const repo = createRepo(createDb(env.DB));
  let tg = fakeTelegram();
  let day: ProgramDay;

  beforeEach(async () => {
    await resetDb();
    tg = fakeTelegram();
    await repo.upsertUser(OWNER, "Денис", 0);
    await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    day = (await repo.getProgramDay(OWNER, "A"))!;
  });
  afterEach(() => expect(outgoingProblems(tg.calls)).toEqual([]));

  async function done(startedAt: number, weightKg: number | null, reps: number, slotNo = 0, d = day): Promise<void> {
    const w = (await repo.startWorkout(OWNER, d.id, startedAt))!.workout;
    const s = d.slots[slotNo]!;
    for (let n = 1; n <= s.sets; n++) {
      await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg, reps: weightKg === null ? null : reps, prescribedWeightKg: 60, prescribedReps: reps, skipped: weightKg === null });
    }
    await repo.finishWorkout(OWNER, w.id, 3, startedAt + 3_000_000);
  }
  const first = (now: number) => prescribeSlot(repo, OWNER, day.slots[0]!.exercise, day.slots[0]!, now);

  it("тренування з самими пропусками перерву не перериває, інша вправа — перериває", async () => {
    await done(T0, 60, 8);
    await done(T0 + 7 * DAY, null, 0);
    expect((await first(T0 + 14 * DAY)).easedFrom).not.toBeNull();
    await done(T0 + 8 * DAY, 30, 8, 1);
    expect((await first(T0 + 14 * DAY)).easedFrom).toBeNull();
  });

  it("чужі тренування не рахуються", async () => {
    await done(T0, 60, 8);
    const other = OWNER + 1;
    await repo.upsertUser(other, "Інший", 0);
    await env.DB.prepare("INSERT INTO workouts (user_id, program_day_id, started_at, finished_at, effort, status) SELECT ?, program_day_id, ?, finished_at, effort, 'done' FROM workouts LIMIT 1").bind(other, T0 + 10 * DAY).run();
    await env.DB.prepare("INSERT INTO workout_sets (workout_id, program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped) SELECT (SELECT MAX(id) FROM workouts), program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped FROM workout_sets LIMIT 1").run();
    expect((await first(T0 + 14 * DAY)).easedFrom).not.toBeNull();
  });

  it("екран: легша вага, один рядок лише на першому підході; вага не міняється посеред тренування", async () => {
    await done(T0, 60, 8);
    await done(T0 + DAY, 30, 8, 0, (await repo.getProgramDay(OWNER, "B"))!);
    let now = T0 + 14 * DAY;
    let id = 1;
    const send = async (u: object) => {
      const h = telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => now });
      await handleRequest(webhookRequest(u as never), env, h);
    };
    const last = () => [...tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!;
    const tap = async (prefix: string) => {
      const kb = (last().payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
      const data = kb.find((b) => b.text.startsWith(prefix))!.callback_data;
      const from = { id: OWNER, is_bot: false, first_name: "Денис" };
      await send({ update_id: ++id, callback_query: { id: `c${id}`, from, chat_instance: "x", data, message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Денис" }, text: "e" } } });
    };
    await send(textUpdate(++id, OWNER, "/trening"));
    if (!String(last().payload.text).includes("Підхід")) await tap("✅");
    const one = String(last().payload.text);
    expect(one).toContain("ціль <b>50 кг × 6</b>");
    expect(one).toContain("Після перерви починаємо легше, повертаємось до 60 кг × 8 поступово");
    now += 60_000;
    await tap("✅");
    const two = String(last().payload.text);
    expect(two).toContain("Підхід 2/3 · ціль <b>50 кг × 6</b>");
    expect(two).not.toContain("Після перерви");
  });
});

it("рядок для ваги тіла й односторонньої вправи", () => {
  expect(returnLine({ weightKg: 0, targetReps: 12 }, true, { dumbbell: false, side: null })).toBe("Після перерви починаємо легше, повертаємось до 12 повт. поступово");
});
