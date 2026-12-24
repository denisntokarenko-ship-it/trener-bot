// Рушій новизни (7.2): критерії P7.4-P7.8 з docs/spec/phase-7-criteria.md і phase-7-challenge.md.
import { describe, expect, it } from "vitest";
import {
  CHALLENGES,
  blockDue,
  blockGrowth,
  blockVariants,
  candidates,
  challengeDue,
  challengeOptions,
  dayMinutes,
  freshCount,
  grew,
  holdAfterLongPause,
  ladderOffer,
  lastSeen,
  pickChallenge,
  pickFresh,
  rankPool,
  setsChange,
  stallReason,
  swapOffer,
  whyNow,
  type AcceptedHarder,
  type CardInput,
  type Novelty,
  type Program,
  type ProgramDayRef,
  type Sessions,
  type SlotSession,
  type WorkoutRecord,
} from "../src/domain/novelty";
import { fitsProfile, type Limit, type PlanProfile } from "../src/domain/plan";
import { analyzeSession } from "../src/domain/progression";
import { prescribeWithReturn } from "../src/domain/return-break";
import { AB, DAY, T0, TZ, allowed, catalog, day, idOf, programOf, session, sessionsOf, workout } from "./novelty-kit";

const NOVICE: PlanProfile = { goal: "muscle", level: "novice", daysPerWeek: 3, sessionMin: 60, place: "gym", limits: [] };
const ADV: PlanProfile = { ...NOVICE, level: "adv" };

/** Прохід програми по колу: на кожне тренування свіжий вибір і історія. */
function run(program: Program, profile: PlanProfile, level: Novelty, count: number) {
  const history: WorkoutRecord[] = [];
  const picks: { day: ProgramDayRef; picked: { slotId: number; exerciseId: number }[] }[] = [];
  for (let n = 0; n < count; n++) {
    const d = program[n % program.length]!;
    const picked = pickFresh({ level, day: d, program, catalog, profile, history });
    picks.push({ day: d, picked });
    history.push(workout(d, T0 + n * 2 * DAY, picked));
  }
  return { picks, history };
}

describe("P7.4 свіжий слот", () => {
  it("P7.4.1 приклад розділу 4: тринадцять тренувань — слоти й вправи точно за таблицею (день свіжий через раз), повтор дає те саме", () => {
    const table = run(AB, NOVICE, "some", 13).picks.map((p) => p.picked.map((x) => [x.slotId, x.exerciseId]));
    expect(table).toEqual([[[3, 44]], [[8, 16]], [], [], [[4, 22]], [[9, 12]], [], [], [[5, 54]], [[10, 55]], [], [], [[3, 45]]]);
    expect(run(AB, NOVICE, "some", 13).picks.map((p) => p.picked.map((x) => [x.slotId, x.exerciseId]))).toEqual(table);
  });

  const PROFILES: PlanProfile[] = [
    ...(["knee", "back", "shoulder", "wrist"] as const).map((l): PlanProfile => ({ ...NOVICE, limits: [l] })),
    { ...NOVICE, place: "home" },
    { ...NOVICE, goal: "health" },
    { ...NOVICE, limits: ["knee", "back", "shoulder", "wrist"] },
    { ...NOVICE, place: "home", limits: ["back", "shoulder"] },
    { ...ADV, goal: "strength" },
  ];
  it.each(PROFILES.map((p, i) => [i, p] as const))("P7.4.2 профіль %i: жодна вибрана не порушує обмежень і низьких повторів", (_i, profile) => {
    const program = programOf(profile);
    if (!program) return;
    for (const level of ["some", "more"] as const) {
      for (const { day: d, picked } of run(program, profile, level, 12).picks) {
        for (const p of picked) {
          const ex = catalog.get(p.exerciseId)!;
          const slot = d.slots.find((s) => s.id === p.slotId)!;
          expect(allowed(ex, profile), `${ex.slug} ${JSON.stringify(profile)}`).toBe(true);
          if (slot.repMax < 8) expect(ex.kind === "compound" && ex.equipment !== "bodyweight", ex.slug).toBe(true);
        }
      }
    }
  });

  it("P7.4.2 порожній пул — наступний слот; порожні всі — []", () => {
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("seated-dumbbell-press"), 2], [idOf("leg-curl"), 2]]);
    const profile: PlanProfile = { ...NOVICE, limits: ["shoulder", "knee"] };
    // vpush із shoulder порожній → legacc (вправа 53).
    expect(pickFresh({ level: "some", day: d, program: [d], catalog, profile, history: [] })).toEqual([{ slotId: 4, exerciseId: 53 }]);
    const press = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("seated-dumbbell-press"), 2]]);
    expect(pickFresh({ level: "some", day: press, program: [press], catalog, profile, history: [] })).toEqual([]);
    expect(pickFresh({ level: "off", day: d, program: [d], catalog, profile: NOVICE, history: [] })).toEqual([]);
  });

  it("P7.4.2 низькі повтори: на слот 4-6 ідуть лише багатосуглобові не з вагою тіла", () => {
    const d = day([[idOf("barbell-squat"), 4, 4, 6], [idOf("barbell-bench-press"), 4, 4, 6], [idOf("lat-pulldown"), 4, 4, 6]]);
    const list = candidates(d.slots[2]!, ["vpull"], { program: [d], catalog, profile: ADV }, new Set()).map((e) => e.id);
    expect(list.sort((a, b) => a - b)).toEqual([44, 45]);
  });

  it("P7.4.1 more: на кожному тренуванні одна новинка, слоти по черзі; some — свіжа, до якої не дійшли, через раз не рахується", () => {
    expect(run(AB, NOVICE, "more", 4).picks.map((p) => p.picked.map((x) => [x.slotId, x.exerciseId]))).toEqual([
      [[3, 44]],
      [[8, 16]],
      [[4, 22]],
      [[9, 12]],
    ]);
    const d = AB[0]!;
    const next = (w: WorkoutRecord) => pickFresh({ level: "some", day: d, program: AB, catalog, profile: NOVICE, history: [w] });
    const first = workout(d, T0, [{ slotId: 3, exerciseId: 44 }]);
    expect(next(first)).toEqual([]);
    // Опори зроблено, до свіжої не дійшли: новинка наступного разу та сама.
    expect(next({ ...first, slots: first.slots.map((s) => (s.slotId === 3 ? { ...s, rows: [] } : s)) })).toEqual([{ slotId: 3, exerciseId: 44 }]);
    // Кинуте на розминці тренування не робить день «звичним минулого разу».
    const empty: WorkoutRecord = { startedAt: T0 + DAY, slots: d.slots.map((s) => ({ slotId: s.id, fresh: null, rows: [] })) };
    expect(pickFresh({ level: "some", day: d, program: AB, catalog, profile: NOVICE, history: [first, empty] })).toEqual([]);
  });

  it("P7.4.8 пропущена свіжа «була»: наступного разу в слоті інша; вправа попереднього тренування не береться", () => {
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("lat-pulldown"), 3], [idOf("cable-crunch"), 2]]);
    const program = [d];
    const first = pickFresh({ level: "more", day: d, program, catalog, profile: NOVICE, history: [] });
    expect(first).toEqual([{ slotId: 3, exerciseId: 44 }]);
    const history = [workout(d, T0, first, [3])];
    const second = pickFresh({ level: "more", day: d, program, catalog, profile: NOVICE, history });
    expect(second[0]!.slotId).not.toBe(3);
    expect(second[0]!.exerciseId).not.toBe(44);
    history.push(workout(d, T0 + DAY, second));
    // Третє: слот 3 знову, але вже не 44 — її бачили, і є невидані.
    const third = pickFresh({ level: "more", day: d, program, catalog, profile: NOVICE, history });
    expect(third).toEqual([{ slotId: 3, exerciseId: 45 }]);
  });

  it("P7.4.8 вправа попереднього тренування не береться навіть із іншого дня", () => {
    const a = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("cable-crunch"), 2]]);
    const b = { id: 2, slots: [{ ...a.slots[0]!, id: 11 }, { ...a.slots[1]!, id: 12 }, { id: 13, position: 3, exerciseId: idOf("hanging-leg-raise"), sets: 2, repMin: 8, repMax: 12 }] };
    const program = [a, b];
    const onA = pickFresh({ level: "some", day: a, program, catalog, profile: NOVICE, history: [] });
    const onB = pickFresh({ level: "some", day: b, program, catalog, profile: NOVICE, history: [workout(a, T0, onA)] });
    expect(onA).toEqual([{ slotId: 3, exerciseId: 54 }]);
    expect(onB).toEqual([{ slotId: 13, exerciseId: 55 }]);
  });

  it("P7.4.8 єдиний кандидат щойно був у попередньому тренуванні — тренування без новинки", () => {
    const profile: PlanProfile = { ...NOVICE, place: "home", limits: ["back", "shoulder"] };
    const a = day([[idOf("goblet-squat"), 3], [idOf("dumbbell-row"), 3], [idOf("dead-bug"), 2]]);
    const b = { id: 2, slots: a.slots.map((s) => ({ ...s, id: s.id + 10 })) };
    const onA = pickFresh({ level: "some", day: a, program: [a, b], catalog, profile, history: [] });
    expect(onA).toEqual([{ slotId: 3, exerciseId: 54 }]);
    expect(pickFresh({ level: "some", day: b, program: [a, b], catalog, profile, history: [workout(a, T0, onA)] })).toEqual([]);
    // Між ними тренування, кинуте на розминці: «попереднє» — те, де щось зроблено.
    const empty: WorkoutRecord = { startedAt: T0 + DAY, slots: b.slots.map((s) => ({ slotId: s.id, fresh: null, rows: [] })) };
    expect(pickFresh({ level: "some", day: b, program: [a, b], catalog, profile, history: [workout(a, T0, onA), empty] })).toEqual([]);
  });

  it("P7.4.14 єдина тяга дня: обидві базові раніше за ізоляцію 46; свіжа, до якої не дійшли, не «була»", () => {
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("lat-pulldown"), 3]]);
    const slot = d.slots[2]!;
    const pool = candidates(slot, ["vpull"], { program: [d], catalog, profile: NOVICE }, new Set());
    expect(rankPool(pool, "compound", new Map()).map((e) => e.id)).toEqual([44, 45, 46]);
    expect(rankPool(pool, "compound", new Map([[44, T0], [45, T0]])).map((e) => e.id)).toEqual([44, 45, 46]);
    const unreached: WorkoutRecord = { startedAt: T0, slots: [{ slotId: 3, fresh: 44, rows: [] }] };
    expect(lastSeen([unreached]).has(44)).toBe(false);
    expect(pickFresh({ level: "some", day: d, program: [d], catalog, profile: NOVICE, history: [unreached] })).toEqual([{ slotId: 3, exerciseId: 44 }]);
    // Повернув звичну, але слот зроблено: свіжа «була».
    expect(lastSeen([{ startedAt: T0, slots: [{ slotId: 3, fresh: 44, rows: [{ exerciseId: 3, skipped: false }] }] }]).get(44)).toBe(T0);
  });

  it("P7.4.13 один допоміжний слот: свіжий через раз, звична — щоразу між ними", () => {
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("lat-pulldown"), 3]]);
    for (const level of ["some", "more"] as const)
      expect(run([d], NOVICE, level, 6).picks.map((p) => p.picked.length)).toEqual([1, 0, 1, 0, 1, 0]);
  });

  it("P7.4.17 вправу, що є опорою в іншому дні, не міняють і в допоміжному слоті: ні свіжою, ні блоком", () => {
    const a = day([[idOf("lat-pulldown"), 3], [idOf("barbell-squat"), 3]]);
    const b = { id: 2, slots: day([[idOf("barbell-romanian-deadlift"), 3], [idOf("barbell-bench-press"), 3], [idOf("lat-pulldown"), 3], [idOf("cable-crunch"), 2]]).slots.map((s) => ({ ...s, id: s.id + 10 })) };
    const program = [a, b];
    for (let i = 0; i < 2; i++) {
      const picked = pickFresh({ level: "more", day: b, program, catalog, profile: NOVICE, history: i ? [workout(b, T0, [{ slotId: 14, exerciseId: 54 }])] : [] });
      expect(picked.map((p) => p.slotId)).not.toContain(13);
    }
    expect(blockVariants({ level: "more", program, catalog, profile: NOVICE, history: [] }).a.map((s) => s.slotId)).toEqual([14]);
  });

  it("кількість свіжих: одна, і на «Трохи», і на «Більше»; без допоміжних — жодної", () => {
    expect([0, 1, 2, 3, 5].map((n) => freshCount("some", n))).toEqual([0, 1, 1, 1, 1]);
    expect([0, 1, 2, 3, 5].map((n) => freshCount("more", n))).toEqual([0, 1, 1, 1, 1]);
    expect(freshCount("off", 5)).toBe(0);
  });

  const past = [session(0, 60, [10, 10, 10])];
  const slot = { repMin: 6, repMax: 10 };
  const press = catalog.get(idOf("barbell-bench-press"))!;
  const prescribe = (at: number, level: Novelty, starts = [past[0]!.startedAt]) => {
    const p = prescribeWithReturn(past, press, slot, null, { starts, at, tz: TZ });
    return holdAfterLongPause(p, { level, reference: false, sessions: past, slot, at, tz: TZ });
  };
  /** Тренувались увесь час (кожні 3 дні), а цю вправу не робили. */
  const busy = (days: number): number[] => Array.from({ length: Math.floor(days / 3) + 1 }, (_, i) => past[0]!.startedAt + i * 3 * DAY);

  it("P7.4.15 28 днів без вправи — остання вага без підвищення; 27 днів — 65 × 6; off — 65 × 6", () => {
    const at = (d: number) => past[0]!.startedAt + d * DAY;
    expect(prescribe(at(28), "some", busy(28))).toMatchObject({ weightKg: 60, targetReps: 10, reason: "resume" });
    expect(prescribe(at(27), "some", busy(27))).toMatchObject({ weightKg: 65, targetReps: 6, reason: "increase" });
    expect(prescribe(at(28), "off", busy(28))).toMatchObject({ weightKg: 65, targetReps: 6, reason: "increase" });
    // Перерва в тренуваннях головніша: результат PR #83.
    const alone = prescribeWithReturn(past, press, slot, null, { starts: [past[0]!.startedAt], at: at(28), tz: TZ });
    expect(alone.reason).toBe("return");
    expect(prescribe(at(28), "some")).toEqual(alone);
  });

  it("P7.4.15 раз на місяць: опора росте, як без новизни; допоміжна — через раз, а не ніколи", () => {
    /** Ваги десяти появ вправи з такою паузою; людина тренується кожні 3 дні й щоразу робить повну стелю. */
    const weights = (level: Novelty, reference: boolean, gapDays: number): number[] => {
      const sessions: SlotSession[] = [];
      const starts = Array.from({ length: 200 }, (_, i) => T0 + i * 3 * DAY);
      for (let n = 0; n < 7; n++) {
        const at = T0 + n * gapDays * DAY;
        const p = prescribeWithReturn(sessions, press, slot, null, { starts: starts.filter((s) => s <= at), at, tz: TZ });
        const { weightKg } = holdAfterLongPause(p, { level, reference, sessions, slot, at, tz: TZ });
        sessions.push({ ...session(0, weightKg, [10, 10, 10]), startedAt: at });
      }
      return sessions.map((s) => s.sets[0]!.weightKg!);
    };
    expect(weights("off", false, 30)).toEqual([20, 25, 30, 35, 40, 45, 50]);
    expect(weights("some", true, 30)).toEqual([20, 25, 30, 35, 40, 45, 50]);
    expect(weights("some", false, 30)).toEqual([20, 20, 25, 25, 30, 30, 35]);
    expect(weights("some", false, 27)).toEqual([20, 25, 30, 35, 40, 45, 50]);
  });

  it("P7.4.15 утримання рахується лише після такої самої паузи й на тій самій вазі", () => {
    const at = T0 + 100 * DAY;
    const last = { ...session(0, 60, [10, 10, 10]), startedAt: at - 30 * DAY };
    const hold = (prev: SlotSession) => holdAfterLongPause({ weightKg: 65, targetReps: 6, reason: "increase", easedFrom: null }, { level: "some", reference: false, sessions: [prev, last], slot, at, tz: TZ }).reason;
    const prev = (days: number, weightKg = 60, reps = [10, 10, 10]) => ({ ...session(0, weightKg, reps), startedAt: last.startedAt - days * DAY });
    expect(hold(prev(28))).toBe("increase");
    expect(hold(prev(27))).toBe("resume");
    expect(hold(prev(28, 55))).toBe("resume");
    expect(hold(prev(28, 60, [9, 9, 9]))).toBe("resume");
    // Два тижні тому вправу робили в короткий день: до `sessions` він не ввійшов, але паузи не було.
    const input = { level: "some", reference: false, sessions: [last], slot, at, tz: TZ } as const;
    const p = { weightKg: 65, targetReps: 6, reason: "increase", easedFrom: null } as const;
    expect(holdAfterLongPause(p, { ...input, latestAt: at - 14 * DAY }).reason).toBe("increase");
    expect(holdAfterLongPause(p, { ...input, latestAt: last.startedAt }).reason).toBe("resume");
  });

  it("«Чому»: нова, руки, давно не робили — повні тижні", () => {
    const at = past[0]!.startedAt;
    expect(whyNow({ pool: "vpull" }, [], at, TZ)).toEqual({ code: "new" });
    expect(whyNow({ pool: "arms" }, [], at, TZ)).toEqual({ code: "arms" });
    for (const [days, weeks] of [[6, 0], [7, 1], [27, 3], [28, 4]]) expect(whyNow({ pool: "arms" }, past, at + days! * DAY, TZ)).toEqual({ code: "back", weeks });
  });
});

describe("P7.5 оновлення блоку", () => {
  const starts = (n: number) => Array.from({ length: n }, (_, i) => T0 + (i + 1) * DAY);
  it("P7.5.1 3 дні на тиждень: 11 done — ні, 12 — так; після пропозиції знову 12; пауза не заважає", () => {
    expect(blockDue(starts(11), T0, 3)).toBe(false);
    expect(blockDue(starts(12), T0, 3)).toBe(true);
    expect(blockDue(starts(12), T0, null)).toBe(true);
    expect(blockDue(starts(23), T0 + 12 * DAY, 3)).toBe(false);
    expect(blockDue([...starts(11), T0 + 40 * DAY], T0, 3)).toBe(true);
  });

  const variants = (program: Program, level: Novelty, profile = NOVICE, history: WorkoutRecord[] = []) => blockVariants({ level, program, catalog, profile, history });

  it("P8.2.19 вправу з позначкою «боліло» у блоці не пропонуємо", () => {
    const { a, b } = blockVariants({ level: "some", program: AB, catalog, profile: NOVICE, history: [], hurt: new Set([44]) });
    expect([...a, ...b].map((s) => s.to)).not.toContain(44);
    expect(a.length).toBeGreaterThan(0);
  });

  it("P7.5.2 приклад розділу 6: А — 44 і 16, Б — 45 і 40; опори й arms не зачеплені", () => {
    const { a, b } = variants(AB, "some");
    expect(a).toEqual([{ slotId: 3, from: 3, to: 44 }, { slotId: 8, from: 8, to: 16 }]);
    expect(b).toEqual([{ slotId: 3, from: 3, to: 45 }, { slotId: 8, from: 8, to: 40 }]);
  });

  it("P7.5.2 базова раніше за ізоляцію, навіть уже бачена", () => {
    const history = [44, 45].map((id, n) => ({ startedAt: T0 + n * DAY, slots: [{ slotId: 99, fresh: null, rows: [{ exerciseId: id, skipped: false }] }] }));
    expect(variants(AB, "some", NOVICE, history).a[0]).toEqual({ slotId: 3, from: 3, to: 44 });
  });

  it("P7.5.2 спершу слоти з вправою, яку робили найдовше", () => {
    const history = [0, 1].map((n) => ({ startedAt: T0 + n * DAY, slots: [{ slotId: 4, fresh: null, rows: [{ exerciseId: 4, skipped: false }] }] }));
    expect(variants(AB, "some", NOVICE, history).a[0]).toEqual({ slotId: 4, from: 4, to: 22 });
  });

  it("P7.5.2 more на 5 днів — не більше 4 замін; у дні два слоти core — дві різні вправи", () => {
    const five = programOf({ ...NOVICE, daysPerWeek: 5 })!;
    expect(variants(five, "more", { ...NOVICE, daysPerWeek: 5 }).a).toHaveLength(4);
    const profile: PlanProfile = { ...NOVICE, goal: "lose_fat", sessionMin: 60 };
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("cable-crunch"), 2], [idOf("hanging-leg-raise"), 2]]);
    const { a } = variants([d], "more", profile);
    expect(a.map((s) => s.slotId)).toEqual([3, 4]);
    expect(new Set(a.map((s) => s.to)).size).toBe(2);
    for (const s of a) expect(catalog.get(s.to)!.pool).toBe("core");
  });

  it("P7.5.2 межа в чотири заміни не обходить останні дні: наступний блок починає з тих, кого не міняли", () => {
    const profile: PlanProfile = { ...NOVICE, goal: "health", daysPerWeek: 5 };
    let program = programOf(profile)!;
    const history: WorkoutRecord[] = [];
    const swapped: number[][] = [];
    for (let block = 0; block < 2; block++) {
      for (let n = 0; n < 20; n++) history.push(workout(program[n % 5]!, T0 + history.length * DAY));
      const { a } = variants(program, "more", profile, history);
      swapped.push(program.filter((d) => d.slots.some((s) => a.some((x) => x.slotId === s.id))).map((d) => d.id));
      program = program.map((d) => ({ ...d, slots: d.slots.map((s) => ({ ...s, exerciseId: a.find((x) => x.slotId === s.id)?.to ?? s.exerciseId })) }));
    }
    expect(new Set(swapped.flat())).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(swapped[1]!.filter((d) => swapped[0]!.includes(d))).toEqual([]);
  });

  it("P7.5.2 на всій сітці планів вправа не стоїть у варіанті двічі, arms не пропонуються", () => {
    for (const goal of ["muscle", "lose_fat", "health", "strength"] as const)
      for (const level of ["novice", "adv"] as const)
        for (const daysPerWeek of [2, 3, 4, 5])
          for (const sessionMin of [30, 60, 90])
            for (const place of ["gym", "home"] as const) {
              const profile: PlanProfile = { goal, level, daysPerWeek, sessionMin, place, limits: [] };
              const program = programOf(profile);
              if (!program) continue;
              for (const v of Object.values(variants(program, "more", profile))) {
                expect(new Set(v.map((s) => s.to)).size, JSON.stringify(profile)).toBe(v.length);
                expect(v.length).toBeLessThanOrEqual(4);
                for (const s of v) expect(catalog.get(s.to)!.pool, catalog.get(s.to)!.slug).not.toBe("arms");
              }
            }
  });

  it("P7.5.12 картка не міняє, які слоти опорні: ні блок, ні важчий варіант", () => {
    // Віджимання (ізоляція) стоїть між двома базовими: базова замість нього витіснила б тягу з опор.
    const d = day([[idOf("goblet-squat"), 3], [idOf("push-up"), 2], [idOf("dumbbell-row"), 3]]);
    // Новачок: ізоляції на груди більше немає, лише базові - пропонувати нічого. Просунутий: віджимання з ногами на лаві.
    expect(variants([d], "some").a).toEqual([]);
    expect(variants([d], "some", ADV).a).toEqual([{ slotId: 2, from: 19, to: 38 }]);
    // Той самий слот нижче обох опор: базова замість ізоляції їх не зачіпає.
    expect(variants([day([[idOf("goblet-squat"), 3], [idOf("dumbbell-row"), 3], [idOf("push-up"), 2]])], "some").a).toEqual([{ slotId: 3, from: 19, to: 2 }]);
    const P = idOf("decline-push-up");
    const ladder = day([[idOf("barbell-squat"), 3], [P, 3], [idOf("lat-pulldown"), 3]]);
    const sets = sessionsOf([[P, [session(0, 0, [12, 12, 12]), session(1, 0, [12, 12, 12])]]]);
    expect(ladderOffer(card(ladder, sets, ADV, { justDone: new Set([P]) }), [])).toBe(null);
    // Той самий крок нижче опор їх не зачіпає.
    const low = day([[idOf("barbell-squat"), 3], [idOf("lat-pulldown"), 3], [P, 3]]);
    expect(ladderOffer(card(low, sets, ADV, { justDone: new Set([P]) }), [])!.to).toBe(idOf("dips"));
    // P8.2.19: брусся боліли - важчим варіантом їх не пропонуємо.
    expect(ladderOffer(card(low, sets, ADV, { justDone: new Set([P]), hurt: new Set([idOf("dips")]) }), [])).toBe(null);
  });

  it("P7.5.3 один кандидат — лише А; жодного — обидва порожні", () => {
    const d = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("glute-bridge"), 2]]);
    const profile: PlanProfile = { ...NOVICE, place: "home" };
    // Удома на hinge, крім опор: 36 і 15, але з back лишається тільки 36.
    const one = variants([d], "some", { ...profile, limits: ["back"] });
    expect(one).toEqual({ a: [{ slotId: 3, from: 21, to: 36 }], b: [] });
    const full = day([[idOf("barbell-squat"), 3], [idOf("barbell-bench-press"), 3], [idOf("seated-dumbbell-press"), 2]]);
    expect(variants([full], "some", { ...profile, limits: ["shoulder"] })).toEqual({ a: [], b: [] });
    expect(variants(AB, "off")).toEqual({ a: [], b: [] });
  });

  it("що виросло: до трьох вправ за відносним приростом, вага тіла — за повторами", () => {
    const rows = blockGrowth(AB, catalog, new Map([
      [1, [session(1, 60, [8]), session(2, 66, [8])]],
      [2, [session(1, 40, [8]), session(2, 48, [8])]],
      [3, [session(1, 50, [10]), session(2, 50, [10])]],
      [10, [session(1, 0, [8]), session(2, 0, [10])]],
      [4, [session(1, 10, [8]), session(2, 11, [8])]],
    ]), T0);
    expect(rows).toEqual([
      { exerciseId: 10, first: 8, last: 10 },
      { exerciseId: 2, first: 40, last: 48 },
      { exerciseId: 1, first: 60, last: 66 },
    ]);
  });
});

const card = (d: ProgramDayRef, sessions: Sessions, profile = NOVICE, extra: Partial<CardInput> = {}): CardInput => ({
  level: "some",
  day: d,
  program: [d],
  catalog,
  profile,
  sessions,
  justDone: new Set(d.slots.map((s) => s.exerciseId)),
  history: [],
  offered: [],
  ...extra,
});
const squat = catalog.get(idOf("barbell-squat"))!;
const sessionsFor = (rows: Array<[weightKg: number, reps: number[]]>, planned?: number) =>
  rows.map(([w, r], i) => session(i, w, r, planned ? { planned } : {}));
const stall = (rows: Array<[number, number[]]>) => stallReason(sessionsOf([[1, sessionsFor(rows)]]), squat, { repMin: 6, repMax: 10 });

describe("P7.6 застій, стеля, повернення", () => {
  it("P7.6.1 чотири однакові — застій; приклад з падінням ваги — ні; три — ще ні; коло ваг — так", () => {
    expect(stall([[60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]]])).toBe("flat");
    expect(stall([[60, [6, 6, 5]], [60, [6, 5, 5]], [50, [6, 6, 6]], [50, [7, 7, 7]]])).toBe(null);
    expect(stall([[60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]]])).toBe(null);
    expect(stall([[4, [8]], [6, [6]], [4, [8]], [6, [6]], [4, [8]]])).toBe("circle");
    // Відкати є, але вага росте: новий максимум, вищий рівень відкату чи вже знову вгорі — не коло.
    expect(stall([[40, [6]], [45, [6]], [40, [6]], [45, [6]], [40, [6]], [45, [6]], [50, [6]]])).toBe(null);
    expect(stall([[40, [6]], [45, [6]], [42, [6]], [47, [6]], [44, [6]]])).toBe(null);
    expect(stall([[40, [6]], [45, [6]], [40, [6]], [45, [6]], [40, [6]], [45, [6]]])).toBe(null);
    expect(stall([[45, [6]], [50, [6]], [45, [6]], [50, [6]], [40, [6]]])).toBe("circle"); // відкотилась ще нижче
    // Одне падіння — ще не коло; вага більша — це ріст, а не застій.
    expect(stall([[4, [8]], [6, [6]], [4, [8]]])).toBe(null);
    expect(stall([[60, [8, 8, 8]], [65, [6, 6, 6]], [70, [6, 6, 6]], [75, [6, 6, 6]]])).toBe(null);
  });

  it("P7.6.1 картка заміни: базова того самого пулу, причина з вагою; раз на блок; off — нічого", () => {
    const d = day([[1, 3, 6, 10], [2, 3, 6, 10]]);
    const s = sessionsOf([[1, sessionsFor([[60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]]])]]);
    const input = card(d, s, NOVICE, { justDone: new Set([1]) });
    expect(swapOffer(input)).toEqual({ kind: "swap", slotId: 1, from: 1, to: 7, why: { code: "stall", kind: "flat", weightKg: 60 } });
    expect(swapOffer({ ...input, offered: [{ kind: "swap", slotId: 1, from: 1 }] })).toBe(null);
    expect(swapOffer({ ...input, offered: [{ kind: "harder", slotId: 1, from: 1 }] })).not.toBe(null);
    expect(swapOffer({ ...input, justDone: new Set([2]) })).toBe(null);
    expect(swapOffer({ ...input, level: "off" })).toBe(null);
    // Заміну вже робили — спершу та, якої ще не було.
    const seen: WorkoutRecord[] = [{ startedAt: T0, slots: [{ slotId: 9, fresh: null, rows: [{ exerciseId: 7, skipped: false }] }] }];
    const mid = card(d, s, { ...NOVICE, level: "mid" }, { justDone: new Set([1]), history: seen });
    expect(swapOffer(mid)!.to).toBe(idOf("barbell-front-squat"));
    // Тренажер уже пробували або він у програмі — тоді гантель: між двома вправами по колу не ганяємо.
    expect(swapOffer({ ...input, history: seen })!.to).toBe(idOf("goblet-squat"));
    expect(swapOffer(card(day([[1, 3, 6, 10], [7, 3, 6, 10]]), s, NOVICE, { justDone: new Set([1]) }))!.to).toBe(idOf("goblet-squat"));
    // Вправу поставила картка — застій доводять лише сесії після неї; картка іншого слота чи вправи ні до чого.
    const placedAt = (n: number) => ({ ...input, placed: [{ slotId: 1, to: 1, at: T0 + n * 3 * DAY }] });
    expect(swapOffer(placedAt(0))).toBe(null);
    expect(swapOffer(placedAt(-1))).not.toBe(null);
    expect(swapOffer({ ...input, placed: [{ slotId: 2, to: 1, at: T0 + 30 * DAY }, { slotId: 1, to: 7, at: T0 + 30 * DAY }] })).not.toBe(null);
  });

  it("P7.6.1 опору не міняють на ізоляцію, навіть коли інших кандидатів немає", () => {
    const pull = idOf("lat-pulldown");
    const s = sessionsOf([[pull, sessionsFor([[40, [8, 8, 8]], [40, [8, 8, 8]], [40, [8, 8, 8]], [40, [8, 8, 8]]])]]);
    const d = (...rest: number[]) => day([[idOf("barbell-squat"), 3], [pull, 3, 6, 10], ...rest.map((id): [number, number] => [id, 2])]);
    expect(swapOffer(card(d(44), s))!.to).toBe(45);
    expect(swapOffer(card(d(44, 45), s))).toBe(null);
  });

  const HANG = idOf("hanging-leg-raise");
  const hang = day([[HANG, 3]]);
  const twelve = (n: number): SlotSession[] => Array.from({ length: n }, (_, i) => session(i, 0, [12, 12, 12]));
  const top = (n: number, profile: PlanProfile, extra: Partial<CardInput> = {}) => ladderOffer(card(hang, sessionsOf([[HANG, twelve(n)]]), profile, extra), []);

  it("P7.6.2 стеля: adv — носки до перекладини; novice, mid і shoulder — ні; одна сесія — ні", () => {
    expect(top(2, ADV)).toEqual({ kind: "harder", slotId: 1, from: HANG, to: 52, why: { code: "ceiling", sets: 3, repMax: 12 } });
    expect(top(2, NOVICE)).toBe(null);
    expect(top(2, { ...NOVICE, level: "mid" })).toBe(null);
    expect(top(2, { ...ADV, limits: ["shoulder"] })).toBe(null);
    expect(top(1, ADV)).toBe(null);
    expect(top(2, ADV, { offered: [{ kind: "harder", slotId: 1, from: HANG }] })).toBe(null);
    expect(top(2, ADV, { level: "off" })).toBe(null);
  });

  it("P7.6.2 усі підходи мають бути зроблені з sets слота", () => {
    const short = (reps: Array<number | null>, planned: number) => ladderOffer(card(hang, sessionsOf([[HANG, [session(0, 0, [12, 12, 12]), session(1, 0, reps, { planned })]]]), ADV), []);
    expect(short([12, 12, null], 3)).toBe(null);
    expect(short([12, 12], 2)).toBe(null);
    expect(short([12, 12, 12], 3)).not.toBe(null);
  });

  it("P7.6.3 dead-bug із back: драбина зупиняється, вис не пропонується; без back — лежачий підйом", () => {
    const BUG = idOf("dead-bug");
    const d = day([[BUG, 3]]);
    const s = sessionsOf([[BUG, twelve(2)]]);
    expect(ladderOffer(card(d, s, { ...NOVICE, limits: ["back"] }), [])).toBe(null);
    expect(ladderOffer(card(d, s), [])!.to).toBe(idOf("lying-leg-raise"));
  });

  it("P7.6.9 драбина минає ланку, яку людина вже робить, лише коли й вона на стелі, і зупиняється на недозволеній", () => {
    const BUG = idOf("dead-bug");
    const LYING = idOf("lying-leg-raise");
    const d = day([[BUG, 3], [LYING, 3]]);
    const s = sessionsOf([[BUG, twelve(2)], [LYING, twelve(2)]]);
    const next = (lying: SlotSession[]) => ladderOffer(card(d, sessionsOf([[BUG, twelve(2)], [LYING, lying]]), NOVICE, { justDone: new Set([BUG]) }), []);
    expect(next([])).toBe(null);
    expect(next([session(0, 0, [6, 5, 5]), session(1, 0, [7, 6, 5])])).toBe(null);
    expect(next([session(0, 0, [9, 9, 9]), session(1, 0, [12, 12, 12])])).toBe(null);
    expect(ladderOffer(card(d, s, NOVICE, { justDone: new Set([BUG]) }), [])!.to).toBe(idOf("hanging-knee-raise"));
    expect(ladderOffer(card(d, s, { ...NOVICE, limits: ["shoulder"] }, { justDone: new Set([BUG]) }), [])).toBe(null);
  });

  const paused = (gapDays: number, after: number): SlotSession[] => {
    const before = [0, 1, 2, 3].map((i) => session(i, 0, [12, 12, 12]));
    const back = before.at(-1)!.startedAt + gapDays * DAY;
    return [...before, ...Array.from({ length: after }, (_, i) => ({ ...session(0, 0, [12, 12, 12]), startedAt: back + i * 3 * DAY }))];
  };

  it("P7.6.5 перерва 14 чи 60 днів і легкі дні: стелі, застою й +1 немає; далі знову є", () => {
    for (const gap of [14, 60]) {
      const d = day([[HANG, 3]]);
      const at = (n: number) => ladderOffer(card(d, sessionsOf([[HANG, paused(gap, n)]]), ADV), []);
      expect(at(1), `${gap}: повернення`).toBe(null);
      expect(at(5), `${gap}: вікно вже без перерви`).not.toBe(null);
    }
    const loaded = (gap: number, tail: Array<[number, number[]]>) => {
      const before = sessionsFor([[60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]], [60, [8, 8, 8]]]);
      const back = before.at(-1)!.startedAt + gap * DAY;
      return sessionsOf([[1, [...before, ...tail.map(([w, r], i) => ({ ...session(0, w, r), startedAt: back + i * 3 * DAY }))]]]);
    };
    for (const gap of [14, 60]) {
      const s = loaded(gap, [[50, [8, 8, 8]], [55, [8, 8, 8]], [60, [8, 8, 8]]]);
      expect(stallReason(s, squat, { repMin: 6, repMax: 10 }), `${gap}: застій`).toBe(null);
      const d = day([[1, 3, 6, 10]]);
      expect(setsChange({ level: "some", day: d, catalog, profile: NOVICE, justDone: new Set([1]), sessions: s, recent: [{ effort: 3, shortened: false }] }), `${gap}: +1`).toBe(null);
    }
  });

  it("P7.6.7 «заважка»: після картки дві невдачі повертають стару; одна — ні; не картка — ні", () => {
    const T = idOf("toes-to-bar");
    const d = day([[T, 3]]);
    const accepted: AcceptedHarder[] = [{ slotId: 1, from: HANG, to: T, decidedAt: T0 - DAY }];
    const offer = (n: number, list = accepted, extra: Partial<CardInput> = {}) =>
      ladderOffer(card(d, sessionsOf([[T, Array.from({ length: n }, (_, i) => session(i, 0, [5, 5, 5]))]]), ADV, extra), list);
    expect(offer(2)).toEqual({ kind: "easier", slotId: 1, from: T, to: HANG, why: { code: "easier", repMin: 8 } });
    expect(offer(1)).toBe(null);
    expect(offer(2, [])).toBe(null);
    // P8.2.19: та, що боліла, назад не пропонується.
    expect(offer(2, accepted, { hurt: new Set([HANG]) })).toBe(null);
    // Стара вправа стала забороненою (нове обмеження) — не повертаємо.
    expect(allowed(catalog.get(HANG)!, { ...ADV, limits: ["shoulder"] })).toBe(false);
    expect(offer(2, accepted, { profile: { ...ADV, limits: ["shoulder"] } })).toBe(null);
    // Невдачі до картки не рахуються.
    expect(offer(2, [{ ...accepted[0]!, decidedAt: T0 + DAY }])).toBe(null);
    expect(offer(2, accepted, { offered: [{ kind: "easier", slotId: 1, from: T }] })).toBe(null);
    const both = day([[T, 3], [HANG, 3]]);
    expect(ladderOffer(card(both, sessionsOf([[T, [session(0, 0, [5, 5, 5]), session(1, 0, [5, 5, 5])]]]), ADV, { justDone: new Set([T]) }), accepted)).toBe(null);
  });

  it("P7.6.8 grew рівняє перші min(n₁, n₂) підходів", () => {
    const sum = (reps: number[], w = 60) => analyzeSession(session(0, w, reps), { repMin: 6, repMax: 10 })!;
    expect(grew(sum([7, 7, 7]), sum([6, 6, 6, 6]))).toBe(false);
    expect(grew(sum([8, 8, 8, 8]), sum([9, 9, 9]))).toBe(true);
    expect(grew(sum([8, 8, 8]), sum([8, 8, 8], 65))).toBe(true);
    expect(grew(sum([8, 8, 8], 65), sum([9, 9, 9]))).toBe(false);
  });
});

describe("P7.7 підходи", () => {
  /** День A: 3, 3, 3, 2 багатосуглобових і 3 ізоляції — 49 хв. */
  const A = day([[1, 3, 6, 10], [2, 3, 6, 10], [3, 3], [4, 2], [5, 3, 10, 15]]);
  const grown: SlotSession[] = [session(0, 60, [10, 10, 10]), session(1, 65, [6, 6, 6]), session(2, 65, [7, 7, 7], { effort: 2 })];
  const flat: SlotSession[] = [session(0, 60, [8, 8, 8]), session(1, 60, [8, 8, 8]), session(2, 60, [8, 8, 8])];
  const change = (sessions: SlotSession[], extra: Partial<Parameters<typeof setsChange>[0]> = {}, d = A) =>
    setsChange({ level: "some", day: d, catalog, profile: NOVICE, justDone: new Set([1]), sessions: sessionsOf([[1, sessions]]), recent: [{ effort: 3, shortened: false }], ...extra });

  it("P7.7.1 приклад розділу 8: +1; оцінка 4, пропуск, перехід без росту — ні", () => {
    expect(dayMinutes(A.slots, catalog)).toBe(49);
    expect(change(grown)).toEqual({ slotId: 1, from: 3, to: 4 });
    expect(dayMinutes(A.slots.map((s) => (s.id === 1 ? { ...s, sets: 4 } : s)), catalog)).toBe(51);
    expect(change([grown[0]!, grown[1]!, session(2, 65, [7, 7, 7], { effort: 4 })])).toBe(null);
    expect(change([grown[0]!, grown[1]!, session(2, 65, [7, 7, 7], { effort: null })])).toBe(null);
    expect(change([grown[0]!, session(1, 65, [6, 6, null], { planned: 3 }), grown[2]!])).toBe(null);
    expect(change([grown[0]!, grown[1]!, session(2, 65, [6, 6, 6])])).toBe(null);
    expect(change(grown, { justDone: new Set([3]) })).toBe(null);
    expect(change(flat)).toBe(null);
    expect(change(grown, { level: "off" })).toBe(null);
  });

  it("P7.7.2 межа для novice — 4; після +1 потрібні три сесії вже по 4", () => {
    const four = [session(0, 60, [8, 8, 8, 8]), session(1, 60, [9, 9, 9, 9]), session(2, 60, [10, 10, 10, 10])];
    const d4 = day([[1, 4, 6, 10]]);
    expect(change(four, {}, d4)).toBe(null);
    expect(change(four, { profile: ADV }, d4)).toEqual({ slotId: 1, from: 4, to: 5 });
    expect(change([session(0, 60, [8, 8, 8]), session(1, 60, [9, 9, 9]), session(2, 60, [10, 10, 10, 10])], { profile: ADV }, d4)).toBe(null);
    expect(change([session(0, 60, [8, 8, 8, 8]), session(1, 60, [9, 9, 9, 9]), session(2, 60, [10, 10, 10, 10])], {}, A)).toBe(null);
  });

  it("P7.7.1 дві опори готові — +1 тій, де підходів менше, хоч вона й нижче", () => {
    const d = day([[1, 4, 6, 10], [2, 3, 6, 10]]);
    const up = (slotId: number, sets: number) => [0, 1, 2].map((i) => session(i, 60, Array.from({ length: sets }, () => 7 + i), { slotId }));
    const both = { level: "some", day: d, catalog, profile: ADV, justDone: new Set([1, 2]), sessions: sessionsOf([[1, up(1, 4)], [2, up(2, 3)]]), recent: [{ effort: 3, shortened: false }] } as const;
    expect(setsChange(both)).toEqual({ slotId: 2, from: 3, to: 4 });
  });

  it("P7.7.2 опора у двох днях: рахуються лише сесії цього слота, усі три — вже з поточною кількістю", () => {
    const b: ProgramDayRef = { id: 2, slots: [{ id: 11, position: 1, exerciseId: 1, sets: 3, repMin: 6, repMax: 10 }] };
    /** Дні A (слот 1) і B (слот 11) чергуються; повтори ростуть щоразу. */
    const mixed = (...sets: number[]) => sets.map((n, i) => session(i, 60 + i * 5, Array.from({ length: n }, () => 8), { slotId: i % 2 ? 1 : 11 }));
    expect(change(mixed(3, 4, 3, 4, 3), {}, b)).toEqual({ slotId: 11, from: 3, to: 4 });
    expect(change(mixed(3, 4, 3, 4), {}, b)).toBe(null);
    // B: 3 → 4 → знято до 3, а в A лишилось 4: давні сесії по 3 підходу не повертають, доки не буде трьох нових.
    expect(change(mixed(3, 3, 3, 4, 4, 4, 4, 4, 3), {}, b)).toBe(null);
    expect(change(mixed(3, 3, 3, 4, 4, 4, 4, 4, 3, 4, 3), {}, b)).toBe(null);
    expect(change(mixed(3, 3, 3, 4, 4, 4, 4, 4, 3, 4, 3, 4, 3), {}, b)).toEqual({ slotId: 11, from: 3, to: 4 });
  });

  it("P7.7.8 тривалість дня: одностороння вправа — 80 с на підхід, двостороння — 40", () => {
    const [split, squatId] = [idOf("bulgarian-split-squat"), idOf("barbell-squat")];
    expect(catalog.get(split)!.unilateral).toBe(true);
    expect(dayMinutes([{ exerciseId: squatId, sets: 3 }], catalog)).toBe(19);
    expect(dayMinutes([{ exerciseId: split, sets: 4 }], catalog)).toBe(22);
  });

  it("P7.7.3 кожна друга «важко» поспіль — мінус підхід найбільшій опорі; не нижче двох", () => {
    const recent = (...efforts: number[]) => efforts.map((effort) => ({ effort, shortened: false }));
    const minus = (r: ReturnType<typeof recent>, d = A) => change([], { recent: r }, d);
    expect(minus(recent(5))).toBe(null);
    expect(minus(recent(3, 5, 5))).toEqual({ slotId: 2, from: 3, to: 2 });
    expect(minus(recent(5, 5, 5))).toBe(null);
    expect(minus(recent(5, 5, 5, 5))).toEqual({ slotId: 2, from: 3, to: 2 });
    expect(minus(recent(5, 4, 5))).toBe(null);
    expect(minus(recent(5, 5), day([[1, 2], [2, 2]]))).toBe(null);
    expect(minus(recent(5, 5), day([[1, 4], [2, 3]]))).toEqual({ slotId: 1, from: 4, to: 3 });
    // Скорочене не рахується і само повторно не спрацьовує.
    expect(minus([...recent(5), { effort: 5, shortened: true }, ...recent(5)])).toEqual({ slotId: 2, from: 3, to: 2 });
    expect(minus([...recent(5, 5), { effort: 5, shortened: true }])).toBe(null);
  });

  it("P7.7.8 health, день 43 хв, ліміт 30: перший +1 так (46), другий ні (49)", () => {
    const d = day([[1, 2], [2, 2], [3, 2], [4, 2], [23, 2], [27, 2]]);
    const profile: PlanProfile = { ...NOVICE, goal: "health", sessionMin: 30 };
    const up = (i: number): SlotSession => session(i, 60, [10 + i, 10 + i]);
    const up3 = (i: number): SlotSession => session(i, 60, [10 + i, 10 + i, 10 + i]);
    const ofSecond = (list: SlotSession[]) => list.map((s) => ({ ...s, slotId: 2 }));
    const run = (slots: typeof d, bySessions: Array<[number, SlotSession[]]>) =>
      setsChange({ level: "some", day: slots, catalog, profile, justDone: new Set([1, 2]), sessions: sessionsOf(bySessions), recent: [{ effort: 3, shortened: false }] });
    expect(dayMinutes(d.slots, catalog)).toBe(43);
    expect(run(d, [[1, [up(0), up(1), up(2)]], [2, ofSecond([up(0), up(1), up(2)])]])).toEqual({ slotId: 1, from: 2, to: 3 });
    const grown = { ...d, slots: d.slots.map((s) => (s.id === 1 ? { ...s, sets: 3 } : s)) };
    expect(dayMinutes(grown.slots, catalog)).toBe(46);
    expect(dayMinutes(grown.slots.map((s) => (s.id === 2 ? { ...s, sets: 3 } : s)), catalog)).toBe(49);
    expect(run(grown, [[1, [up3(0), up3(1), up3(2)]], [2, ofSecond([up(0), up(1), up(2)])]])).toBe(null);
  });
});

describe("P7.8 виклик дня", () => {
  const due = (level: Novelty, doneNumber: number, extra = {}) => challengeDue({ level, doneNumber, effort: 3, ...extra });

  it("P7.8.1 some — кожне 3-тє, more — кожне 2-ге; оцінка 5 — ні", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => due("some", n))).toEqual([false, false, true, false, false, true]);
    expect([1, 2, 3, 4].map((n) => due("more", n))).toEqual([false, true, false, true]);
    expect(due("some", 3, { effort: 4 })).toBe(true);
    expect(due("some", 3, { effort: 5 })).toBe(false);
    expect(due("some", 3, { effort: null })).toBe(false);
    expect(due("off", 6)).toBe(false);
  });

  it("P7.8.2 з knee жодного з присіданням; без пропозицій — порядок таблиці, потім найдавніший", () => {
    const offered: { code: string; at: number }[] = [];
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      const c = pickChallenge(["knee"] as Limit[], offered)!;
      seen.push(c.code);
      offered.push({ code: c.code, at: i });
    }
    expect(seen.slice(0, 4)).toEqual(["pushup", "plank", "bridge60", "calf"]);
    expect(seen.slice(4, 8)).toEqual(["pushup", "plank", "bridge60", "calf"]);
    expect(seen).not.toContain("wallsit");
    expect(seen).not.toContain("squat60");
  });

  it("кнопки: перша сітка; з рекордом — довкола нього, лише додатні", () => {
    const [pushup] = CHALLENGES;
    expect(challengeOptions(pushup!, null)).toEqual([5, 10, 15, 20, 25]);
    expect(challengeOptions(pushup!, 12)).toEqual([8, 10, 12, 14, 16]);
    expect(challengeOptions(pushup!, 2)).toEqual([2, 4, 6]);
    expect(challengeOptions(CHALLENGES[1]!, 600)).toEqual([580, 590, 600]);
  });
});

it("fitsProfile = правило зі спеки на всьому каталозі", () => {
  for (const goal of ["muscle", "health", null] as const)
    for (const level of ["novice", "mid", "adv"] as const)
      for (const place of ["gym", "home"] as const)
        for (const limits of [[], ["knee"], ["back"], ["shoulder"], ["wrist"]] as Limit[][]) {
          const profile: PlanProfile = { goal, level, place, limits };
          for (const e of catalog.values()) expect(fitsProfile(e, profile), `${e.slug} ${JSON.stringify(profile)}`).toBe(allowed(e, profile));
        }
});
