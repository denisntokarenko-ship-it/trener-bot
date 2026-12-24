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
    [179, 40, 6, "return", 60],
    [180, 30, 6, "return", 60],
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
  it("пів року: 50 → 60 → 70 → 80 → 90 → 100 %", () => {
    expect(follow([session(0, 100, 8)], [200, 203, 206, 209, 212, 215, 218])).toEqual([[50, 6], [60, 6], [70, 6], [80, 6], [90, 6], [100, 8], [100, 9]]);
  });
  it("людина взяла більше за призначене: наступна сходинка вища за взяте", () => {
    expect(pick(at([session(0, 60, 8), session(70, 50, 8)], 73))).toEqual([60, 8]);
  });
  it("людина взяла значно менше: крок угору від взятого, не більше 20 % рівня до перерви", () => {
    expect(pick(at([session(0, 60, 8), session(14, 30, 8)], 18))).toEqual([40, 6]);
    expect(pick(at([session(0, 60, 8), session(14, 20, [6])], 18))).toEqual([30, 6]);
    expect(follow([session(0, 60, 8), session(14, 30, 8)], [18, 22])).toEqual([[40, 6], [50, 6]]);
  });
  it("тримається нижчої ваги довше за всі сходинки — це її новий рівень, далі звичайна прогресія від нього", () => {
    const h = [session(0, 60, 8), session(14, 30, 8), session(17, 30, 9), session(20, 30, 10)];
    expect(at(h, 23)).toMatchObject({ weightKg: 35, targetReps: 6, reason: "increase", easedFrom: null });
  });
  it("одразу взяла повну вагу — повернення закінчено", () => {
    const h = [session(0, 60, 8), session(70, 60, 8)];
    expect(pick(at(h, 73))).toEqual([60, 9]);
  });
  it("не дотягнула навіть легку вагу — рахуємо чесно від неї", () => {
    const h = [session(0, 60, 8), session(70, 40, [6, 5, 4])];
    expect(at(h, 73)).toMatchObject({ weightKg: 40, targetReps: 7, reason: "reps", easedFrom: null });
  });
  it("нова, ще довша перерва посеред повернення: рівень до першої перерви не губиться", () => {
    const h = [session(0, 60, 8), session(70, 40, 6)];
    expect(at(h, 180)).toMatchObject({ weightKg: 40, targetReps: 6, easedFrom: { weightKg: 60, targetReps: 8 } });
  });
});

describe("рідкі тренування — ритм людини, а не перерва", () => {
  it.each([10, 12, 30])("заняття раз на %i днів: одна знижка, далі вага росте, як у всіх", (gap) => {
    const h = [session(0, 60, 8), session(3, 60, 8)];
    const got: number[] = [];
    for (let i = 1; i <= 26; i++) {
      const p = at(h, 3 + i * gap);
      got.push(p.weightKg);
      h.push(session(3 + i * gap, p.weightKg, 10));
    }
    const back = got.findIndex((w) => w >= 60);
    expect(back).toBeLessThanOrEqual(3);
    for (let i = back + 1; i < got.length; i++) expect(got[i]!).toBeGreaterThanOrEqual(got[i - 1]!);
    expect(got.at(-1)!).toBeGreaterThan(100);
  });
  it("пари занять раз на 12 днів теж ростуть", () => {
    const h = [session(0, 60, 8), session(2, 60, 8)];
    for (let i = 1; i <= 8; i++) for (const d of [0, 2]) h.push(session(i * 14 + d, at(h, i * 14 + d).weightKg, 10));
    expect(at(h, 9 * 14).weightKg).toBeGreaterThan(90);
  });
  it("справжня перерва після рідкого ритму — перерва", () => {
    const h = [session(0, 60, 8), session(12, 60, 8), session(24, 60, 8)];
    expect(at(h, 24 + 18)).toMatchObject({ easedFrom: null });
    expect(at(h, 24 + 19)).toMatchObject({ weightKg: 50 });
  });
});

describe("дві довгі паузи поспіль", () => {
  const regular = [session(0, 100, 8), session(3, 100, 8), session(6, 100, 8), session(9, 100, 8)];
  it("одна довга пауза не стає ритмом: наступну теж видно", () => {
    expect(pick(at([...regular, session(69, 70, 6)], 129))).toEqual([70, 6]);
    expect(pick(at([...regular, session(69, 70, 6), session(72, 80, 6)], 152))).toEqual([70, 6]);
    const back = [session(139, 70, 6), session(142, 80, 6), session(145, 90, 6), session(148, 100, 8)];
    expect(pick(at([...regular, ...back], 148 + 190))).toEqual([50, 6]);
  });
  it("після другої паузи — не більше за те, що справді взято", () => {
    expect(pick(at([session(0, 60, 8), session(14, 30, 8)], 44))).toEqual([30, 6]);
    expect(pick(at([session(0, 60, 8), session(14, 20, 8)], 36))).toEqual([20, 6]);
    expect(pick(at([session(0, 100, 8), session(30, 40, 8)], 80))).toEqual([40, 6]);
  });
});

describe("дрібні випадки", () => {
  it("взяв значно менше й далі виконує призначене — доходить до рівня до перерви", () => {
    expect(follow([session(0, 60, 8), session(14, 30, 8)], [17, 20, 23, 26])).toEqual([[40, 6], [50, 6], [60, 8], [60, 9]]);
  });
  it("обірване й почате того ж дня тренування — та сама сходинка", () => {
    const h = [session(0, 60, 8), { ...session(14, 50, [6]), effort: null }];
    expect(pick(at(h, 14.1))).toEqual([50, 6]);
    expect(pick(at(h, 15))).toEqual([60, 8]);
  });
  it("завершене сьогодні тренування — сходинку зроблено: показуємо наступну", () => {
    expect(pick(at([session(0, 60, 8), session(14, 50, 6)], 14.1))).toEqual([60, 8]);
  });
  it("повна вага з меншими повторами — далі звичайна прогресія, а не стрибок повторів", () => {
    expect(pick(at([session(0, 60, 10), session(14, 60, 7)], 17))).toEqual([60, 8]);
  });
});

describe("великий крок ваги відносно самої ваги", () => {
  it("90 % не стає половиною: замість ваги зменшуються повтори", () => {
    expect(at([session(0, 10, 10)], 12, { ex: { weightStepKg: 5, minWeightKg: 5 } })).toMatchObject({ weightKg: 10, targetReps: 9 });
    expect(at([session(0, 4, 10)], 12, { ex: { weightStepKg: 2, minWeightKg: 2 } })).toMatchObject({ weightKg: 4, targetReps: 9 });
    expect(at([session(0, 18, 10)], 12, { ex: { weightStepKg: 2, minWeightKg: 2 } })).toMatchObject({ weightKg: 16, targetReps: 6 });
  });
});

describe("мала вага: людина лишилась на легшій", () => {
  it.each([
    [10, 5],
    [4, 2],
  ])("%d кг, крок %d: після трьох сесій на кроці — це новий рівень, а не вдвічі більше за взяте", (top, step) => {
    const o = { ex: { weightStepKg: step, minWeightKg: step } };
    const h = [session(0, top, 10), session(12, step, 10), session(15, step, 10), session(18, step, 10)];
    expect(at(h, 21, o)).toMatchObject({ weightKg: top, targetReps: 6, reason: "increase", easedFrom: null });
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
    expect([p(0), p(2), p(3), p(6), p(9), p(12)]).toEqual([[40, 6], [40, 6], [45, 6], [50, 6], [60, 8], [60, 8]]);
  });
  it("успіх перед перервою: без підвищення, поки повну вагу не підтверджено", () => {
    const back = [T0, ...Array.from({ length: 15 }, (_, i) => T0 + (30 + i * 2) * DAY)];
    expect(pick(at([session(0, 60, 10)], 60, { starts: back }))).toEqual([60, 10]);
    expect(pick(at([session(0, 60, 10), session(30, 50, 6)], 60, { starts: back }))).toEqual([60, 10]);
  });
});

it("після перерви крок ніколи не перевищує рівень до неї і 20 % від взятого (3000 випадкових шляхів)", () => {
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let k = 0; k < 3000; k++) {
    const top = 20 + 5 * rnd(20);
    const h = [session(0, top, 6 + rnd(5))];
    let d = 10 + rnd(200);
    for (let i = 0; i < 1 + rnd(4); i++) {
      h.push(session(d, 20 + 5 * rnd(Math.max(1, top / 5 - 3)), 6 + rnd(5)));
      d += rnd(3) ? 1 + rnd(5) : 10 + rnd(100); // до трьох перерв поспіль
    }
    const p = at(h, d);
    const last = h.at(-1)!.sets[0]!.weightKg!;
    if (p.reason !== "return") continue;
    expect(p.weightKg).toBeLessThanOrEqual(top);
    expect(p.weightKg).toBeLessThanOrEqual(last + Math.max(5, top * 0.2));
    // Нижче взятого — лише після нової паузи.
    if (T0 + d * DAY - h.at(-1)!.startedAt < 10 * DAY) expect(p.weightKg).toBeGreaterThanOrEqual(Math.min(last, top));
  }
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
    await env.DB.prepare("INSERT INTO workouts (user_id, program_day_id, started_at, finished_at, effort, status) SELECT ?, program_day_id, ?, finished_at, effort, 'done' FROM workouts LIMIT 1").bind(other, T0 + 7 * DAY).run();
    await env.DB.prepare("INSERT INTO workout_sets (workout_id, program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped) SELECT (SELECT MAX(id) FROM workouts), program_exercise_id, exercise_id, set_no, weight_kg, reps, prescribed_weight_kg, prescribed_reps, skipped FROM workout_sets LIMIT 1").run();
    expect((await first(T0 + 14 * DAY)).easedFrom).not.toBeNull();
  });

  it("дві легкі сесії не витісняють рівень до перерви з історії", async () => {
    await done(T0, 60, 8);
    await done(T0 + 70 * DAY, 40, 6);
    await done(T0 + 73 * DAY, 45, 6);
    expect(pick(await first(T0 + 76 * DAY))).toEqual([50, 6]);
  });

  it("рівень до перерви лишається у вікні: багато тренувань без цієї вправи після легкого дня", async () => {
    await done(T0, 60, 8);
    await done(T0 + 14 * DAY, 50, 6);
    for (let i = 1; i <= 30; i++) await done(T0 + (14 + i) * DAY, 30, 8, 1);
    expect(pick(await first(T0 + 46 * DAY))).toEqual([60, 8]);
  });

  it("тренування через північ: вага рахується на його початок", async () => {
    const start = Date.UTC(2026, 0, 12, 21, 50); // 23:50 за Києвом
    await done(start - 9 * DAY, 60, 8);
    await repo.startWorkout(OWNER, day.id, start);
    expect((await first(start + 20 * 60_000)).easedFrom).toBeNull();
    expect(pick(await first(start + 20 * 60_000))).toEqual(pick(await first(start)));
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
    expect(one).toContain("Після перерви йдемо легше, поступово повертаємось до 60 кг × 8");
    now += 60_000;
    await tap("✅");
    const two = String(last().payload.text);
    expect(two).toContain("Підхід 2/3 · ціль <b>50 кг × 6</b>");
    expect(two).not.toContain("Після перерви");
  });
});

it("рядок для ваги тіла й односторонньої вправи", () => {
  expect(returnLine({ weightKg: 0, targetReps: 12 }, true, { dumbbell: false, side: null })).toBe("Після перерви йдемо легше, поступово повертаємось до 12 повт.");
});
