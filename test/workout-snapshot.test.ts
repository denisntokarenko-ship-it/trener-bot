// Знімок тренування `workout_slots` (docs/spec/phase-7-snapshot.md, 7.3a): критерії P7.2 без потоку Telegram.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { prescribeSlot } from "../src/bot/prescribe";
import { createDb } from "../src/db/client";
import { createRepo, type ProgramDay, type Slot } from "../src/db/repo";
import { restPosition, slotOrder } from "../src/domain/rest";
import { env, resetDb } from "./helpers";

const repo = createRepo(createDb(env.DB));
const A = 111;
const DAY = 86_400_000;
const T0 = 1_760_000_000_000;
let dayA: ProgramDay;
let squat: Slot;

const all = async <T>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const snapshot = (workoutId: number) =>
  all<{ position: number; exercise_id: number; sets: number; plan_sets: number; fresh: number }>("SELECT position, exercise_id, sets, plan_sets, fresh FROM workout_slots WHERE workout_id = ? ORDER BY position", workoutId);
const count = async (table: string) => (await all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]!.n;

beforeEach(async () => {
  await resetDb();
  await repo.upsertUser(A, "Т", 0);
  await repo.upsertUser(222, "Інший", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
  dayA = (await repo.getProgramDay(A, "A"))!;
  squat = dayA.slots[0]!;
});
afterEach(() => vi.restoreAllMocks());

const write = (workoutId: number, slot: Slot, setNo: number, o: { weight?: number | null; reps?: number; exerciseId?: number; position?: number } = {}) => {
  const skipped = o.weight === null;
  return repo.upsertSet(A, {
    workoutId, programExerciseId: slot.id, exerciseId: o.exerciseId ?? slot.exercise.id, setNo, position: o.position,
    weightKg: skipped ? null : (o.weight ?? 60), reps: skipped ? null : (o.reps ?? 10), prescribedWeightKg: 60, prescribedReps: 10, skipped,
  });
};
/** Тренування дня A: `sets` підходів присідання 60 × 10; `slots: false` — старий код, знімка немає; `cut` — слот скорочено. */
async function squatDay(at: number, sets = 3, o: { slots?: boolean; cut?: boolean; effort?: number } = {}): Promise<number> {
  const { workout } = (await repo.startWorkout(A, dayA.id, at))!;
  if (o.slots === false) await run("DELETE FROM workout_slots WHERE workout_id = ?", workout.id);
  if (o.cut) await run("UPDATE workout_slots SET sets = ? WHERE workout_id = ? AND program_exercise_id = ?", sets, workout.id, squat.id);
  for (let n = 1; n <= sets; n++) expect(await write(workout.id, squat, n)).toBe(true);
  expect(await repo.finishWorkout(A, workout.id, o.effort ?? 3, at + 3_600_000)).toBe(true);
  return workout.id;
}
/** Зміна підходів слота через пропозицію ШІ й кнопку [Так]. */
async function changeSets(slot: Slot, from: number, to: number, now: number): Promise<number> {
  const payload = { program_exercise_id: slot.id, sets: to, rep_min: slot.repMin, rep_max: slot.repMax, from_sets: from, from_rep_min: slot.repMin, from_rep_max: slot.repMax };
  const made = await repo.createProposal(A, { kind: "change_sets_reps", subjectKey: `slot:${slot.id}`, payloadJson: JSON.stringify(payload), reason: "т" }, now);
  const id = made && "proposal" in made ? made.proposal.id : 0;
  expect((await repo.applyProposal(A, id, now, "2026-12-24")).outcome).toBe("applied");
  return id;
}
const prescription = async (now: number, sets = squat.sets) => {
  const p = await prescribeSlot(repo, A, squat.exercise, { ...squat, sets }, now);
  return { weightKg: p.weightKg, targetReps: p.targetReps, reason: p.reason };
};
const planned = async (cut: "skip" | "mark", n = 12) => (await repo.getExerciseHistory(A, squat.exercise.id, n, cut)).map((s) => s.plannedSets);

describe("P7.2 знімок і незмінна історія", () => {
  it("P7.2.1 зміна підходів слота не перераховує минулої сесії: 60 × 10,10,10 [3] → 65 × 6 і до, і після", async () => {
    await squatDay(T0);
    expect(await prescription(T0 + 2 * DAY)).toEqual({ weightKg: 65, targetReps: 6, reason: "increase" });
    await changeSets(squat, 3, 4, T0 + DAY);
    expect((await repo.getProgramDay(A, "A"))!.slots[0]!.sets).toBe(4);
    expect(await prescription(T0 + 2 * DAY, 4)).toEqual({ weightKg: 65, targetReps: 6, reason: "increase" });
  });

  it("P7.2.1, P7.2.2 те саме для тренування без знімка; 3 → 4 → 3 — plannedSets увесь час 3, підходи не змінено", async () => {
    const id = await squatDay(T0, 3, { slots: false });
    const before = await all("SELECT * FROM workout_sets ORDER BY id");
    expect(await snapshot(id)).toEqual([]);
    await changeSets(squat, 3, 4, T0 + DAY);
    expect(await planned("mark")).toEqual([3]);
    expect(await prescription(T0 + 2 * DAY, 4)).toMatchObject({ weightKg: 65, targetReps: 6 });
    await changeSets(squat, 4, 3, T0 + DAY + 1);
    expect(await planned("mark")).toEqual([3]);
    expect(await all("SELECT * FROM workout_sets ORDER BY id")).toEqual(before);
    expect(await snapshot(id)).toEqual([{ position: 1, exercise_id: squat.exercise.id, sets: 3, plan_sets: 3, fresh: 0 }]);
  });

  it("P7.2.3 старт пише рядок на кожен слот дня: ті самі порядок, вправи й підходи", async () => {
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    expect(await snapshot(workout.id)).toEqual(dayA.slots.map((s) => ({ position: s.position, exercise_id: s.exercise.id, sets: s.sets, plan_sets: s.sets, fresh: 0 })));
    const day = (await repo.getWorkoutDay(A, workout))!;
    expect(day).toEqual({ ...dayA, slots: dayA.slots.map((s) => ({ ...s, base: s.exercise, fresh: false, planSets: s.sets, planPosition: s.position })) });
    expect(await repo.getWorkoutDay(222, workout)).toBe(null);
  });

  it("Г1 два старти одночасно — одне тренування й один знімок; повторний старт знімка не міняє", async () => {
    const both = await Promise.all([repo.startWorkout(A, dayA.id, T0), repo.startWorkout(A, dayA.id, T0)]);
    expect(both.map((r) => r!.created).sort()).toEqual([false, true]);
    expect([await count("workouts"), await count("workout_slots")]).toEqual([1, 5]);
    await run("UPDATE workout_slots SET sets = 1 WHERE position = 1");
    const dayB = (await repo.getProgramDay(A, "B"))!;
    expect((await repo.startWorkout(A, dayB.id, T0 + 5))!.created).toBe(false);
    expect((await snapshot(both[0]!.workout.id)).map((s) => s.sets)).toEqual([1, 3, 3, 2, 3]);
  });

  it("Г18 тренування, відкрите старою версією, знімка не отримує: /trening лише продовжує його", async () => {
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    await run("DELETE FROM workout_slots");
    expect(await repo.startWorkout(A, dayA.id, T0 + 60_000)).toMatchObject({ created: false, workout: { id: workout.id } });
    expect(await snapshot(workout.id)).toEqual([]);
  });

  it("збій знімка не зупиняє старту: тренування за програмою, у лозі novelty_failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = new Proxy(env.DB, {
      get: (t, k) => (k === "batch" ? async () => Promise.reject(new Error("D1_ERROR")) : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as () => unknown).bind(t) : Reflect.get(t, k)),
    });
    const started = await createRepo(createDb(broken)).startWorkout(A, dayA.id, T0);
    expect(started!.created).toBe(true);
    expect(await count("workout_slots")).toBe(0);
    expect((await repo.getWorkoutDay(A, started!.workout))!.slots.map((s) => s.sets)).toEqual(dayA.slots.map((s) => s.sets));
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["novelty_failed"]);
  });

  it("P7.2.4 повторне застосування й відмова знімків не дописують", async () => {
    await squatDay(T0, 3, { slots: false });
    const id = await changeSets(squat, 3, 4, T0 + DAY);
    expect(await count("workout_slots")).toBe(1);
    await run("DELETE FROM workout_slots");
    expect((await repo.applyProposal(A, id, T0 + DAY, "2026-12-24")).outcome).not.toBe("applied");
    expect(await count("workout_slots")).toBe(0);
    const payload = { program_exercise_id: squat.id, sets: 5, rep_min: 6, rep_max: 10, from_sets: 3, from_rep_min: 6, from_rep_max: 10 };
    const stale = await repo.createProposal(A, { kind: "change_sets_reps", subjectKey: "x", payloadJson: JSON.stringify(payload), reason: "т" }, T0 + DAY);
    const staleId = stale && "proposal" in stale ? stale.proposal.id : 0;
    expect((await repo.applyProposal(A, staleId, T0 + DAY, "2026-12-24")).outcome).not.toBe("applied");
    expect(await count("workout_slots")).toBe(0);
  });

  it("P7.2.10 замороження бере фактичну вправу; другий слот того ж тренування — без конфлікту", async () => {
    const second = dayA.slots[1]!;
    const sub = (await repo.getSubstitutes(A, squat.exercise.id))[0]!;
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    await run("DELETE FROM workout_slots");
    for (let n = 1; n <= 3; n++) await write(workout.id, squat, n, { exerciseId: sub.id });
    for (let n = 1; n <= 3; n++) await write(workout.id, second, n);
    await repo.finishWorkout(A, workout.id, 3, T0 + DAY / 2);
    await changeSets(squat, 3, 4, T0 + DAY);
    expect(await snapshot(workout.id)).toEqual([{ position: 1, exercise_id: sub.id, sets: 3, plan_sets: 3, fresh: 0 }]);
    await changeSets(second, 3, 2, T0 + DAY + 1);
    expect((await snapshot(workout.id)).map((s) => s.exercise_id)).toEqual([sub.id, second.exercise.id]);
  });

  it("P7.2.9 пройдене за знімком (3, 2, 0, 0, 0) — чекає оцінки; без підходу чи все пропущено — ні", async () => {
    const play = async (at: number, rows: Array<[slot: number, sets: number]>, weight: number | null = 60): Promise<number> => {
      const { workout } = (await repo.startWorkout(A, dayA.id, at))!;
      for (const [i, sets] of [3, 2, 0, 0, 0].entries()) await run("UPDATE workout_slots SET sets = ? WHERE workout_id = ? AND position = ?", sets, workout.id, i + 1);
      for (const [i, sets] of rows) for (let n = 1; n <= sets; n++) expect(await write(workout.id, dayA.slots[i]!, n, { weight })).toBe(true);
      expect(await repo.abandonStale(A, at + 5 * 3_600_000)).toBe(1);
      return workout.id;
    };
    await play(T0, [[0, 3], [1, 1]]);
    expect(await repo.getUnratedWorkout(A)).toBe(null);
    await play(T0 + DAY, [[0, 3], [1, 2]], null);
    expect(await repo.getUnratedWorkout(A)).toBe(null);
    const id = await play(T0 + 2 * DAY, [[0, 3], [1, 2]]);
    expect((await repo.getUnratedWorkout(A))!.id).toBe(id);
    expect((await repo.getLastDoneWorkout(A))!.id).toBe(id);
    expect(await repo.finishWorkout(A, id, 3, T0 + 3 * DAY)).toBe(true);
  });

  it("P7.2.11 позиція, якої в слота вже немає, — запис не проходить; без поля чи з чинною — проходить", async () => {
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    await run("UPDATE workout_slots SET position = 9 WHERE position = 1");
    expect(await write(workout.id, squat, 1, { position: 1 })).toBe(false);
    expect(await count("workout_sets")).toBe(0);
    expect(await write(workout.id, squat, 1, { position: 9 })).toBe(true);
    expect(await write(workout.id, squat, 2)).toBe(true);
    await run("DELETE FROM workout_slots");
    expect(await write(workout.id, squat, 3, { position: 9 })).toBe(false);
    expect(await write(workout.id, squat, 3, { position: 1 })).toBe(true);
  });

  it("запис — у межах знімка: не більше підходів, ніж сьогодні, і вправа слота, заміна чи вправа знімка", async () => {
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    await run("UPDATE workout_slots SET sets = 2 WHERE position = 1");
    expect(await write(workout.id, squat, 3)).toBe(false);
    expect(await write(workout.id, squat, 2)).toBe(true);
    const third = dayA.slots[2]!;
    const alien = 44;
    expect((await repo.getSubstitutes(A, third.exercise.id)).map((e) => e.id)).not.toContain(alien);
    expect(await write(workout.id, third, 1, { exerciseId: alien })).toBe(false);
    await run("UPDATE workout_slots SET exercise_id = ? WHERE position = 3", alien);
    expect(await write(workout.id, third, 1, { exerciseId: alien })).toBe(true);
    const slot = (await repo.getWorkoutDay(A, workout))!.slots[2]!;
    expect([slot.exercise.id, slot.base.id]).toEqual([alien, third.exercise.id]);
  });

  it("P7.2.12 після нового плану день старого тренування — його власний", async () => {
    const id = await squatDay(T0);
    await run("UPDATE programs SET active = 0 WHERE user_id = ?", A);
    const pid = (await run("INSERT INTO programs (user_id, name, active, created_at) VALUES (?, 'Нова', 1, 0)", A)).meta.last_row_id;
    await run("INSERT INTO program_days (program_id, code, position, title) VALUES (?, 'A', 1, 'Верх')", pid);
    expect((await repo.getProgramDay(A, "A"))!.title).toBe("Верх");
    expect((await repo.getWorkoutDay(A, { id }))!).toMatchObject({ id: dayA.id, title: dayA.title });
  });

  it("порядок — зі знімка: день тренування й /progres", async () => {
    const { workout } = (await repo.startWorkout(A, dayA.id, T0))!;
    await run("UPDATE workout_slots SET position = 9 WHERE position = 1");
    const second = dayA.slots[1]!;
    expect((await repo.getWorkoutDay(A, workout))!.slots.map((s) => s.id)).toEqual([...dayA.slots.slice(1), squat].map((s) => s.id));
    await write(workout.id, squat, 1);
    await write(workout.id, second, 1);
    await repo.finishWorkout(A, workout.id, 3, T0 + 1);
    expect((await repo.getRecentWorkouts(A, 1))[0]!.exercises.map((e) => e.nameUk)).toEqual([second.exercise.nameUk, squat.exercise.nameUk]);
  });
});

describe("P7.2.13 скорочені сесії", () => {
  /** Послідовність днів: `F` — повна (3 підходи), `c` — скорочена до 2. */
  const days = async (pattern: string) => {
    for (const [i, kind] of [...pattern].entries()) await squatDay(T0 + i * 2 * DAY, kind === "c" ? 2 : 3, { cut: kind === "c" });
  };
  it.each([
    ["Fc", [3]],
    ["Fcc", [3, 2]],
    ["Fccc", [3, 2, 2]],
    ["FcFc", [3, 3]],
    ["c", [3]],
    ["cc", [2]],
    ["FF", [3, 3]],
  ])("cut: skip, %s → plannedSets %j", async (pattern, want) => {
    await days(pattern);
    expect(await planned("skip")).toEqual(want);
    expect(await planned("mark")).toEqual([...pattern].map((k) => (k === "c" ? 2 : 3)));
  });

  it("mark — усі сесії, скорочені з ознакою; starts містить і їх; plannedSets в обох функціях однаковий", async () => {
    await days("FcF");
    const { sessions, starts } = await repo.getPrescriptionHistory(A, squat.exercise.id, 12, "skip");
    expect(sessions.map((s) => s.startedAt)).toEqual([T0, T0 + 4 * DAY]);
    expect(starts).toEqual([T0, T0 + 2 * DAY, T0 + 4 * DAY]);
    expect((await repo.getExerciseHistory(A, squat.exercise.id, 12)).map((s) => s.cut)).toEqual([undefined, true, undefined]);
    expect((await repo.getPrescriptionHistory(A, squat.exercise.id, 12)).sessions).toEqual(await repo.getExerciseHistory(A, squat.exercise.id, 12));
  });

  it("вікно n заповнене, хоч половина сесій скорочені", async () => {
    await days("FcFcFcFc");
    expect(await planned("skip", 3)).toEqual([3, 3, 3]);
    expect((await repo.getExerciseHistory(A, squat.exercise.id, 3, "skip")).map((s) => s.startedAt)).toEqual([T0 + 4 * DAY, T0 + 8 * DAY, T0 + 12 * DAY]);
  });

  it("скорочене тренування після повного не змінює призначення; два поспіль — уже рахуються", async () => {
    await days("F");
    const full = await prescription(T0 + 5 * DAY);
    expect(full).toEqual({ weightKg: 65, targetReps: 6, reason: "increase" });
    await squatDay(T0 + 2 * DAY, 2, { cut: true, effort: 5 });
    expect(await prescription(T0 + 5 * DAY)).toEqual(full);
    await squatDay(T0 + 4 * DAY, 2, { cut: true, effort: 5 });
    expect((await prescription(T0 + 6 * DAY)).reason).toBe("hold");
  });
});

describe("слот, прибраний на сьогодні", () => {
  const slots = [{ id: 1, sets: 3 }, { id: 2, sets: 0 }, { id: 3, sets: 2 }];
  it("0 підходів минається сам і не входить у «вправа i з m»", () => {
    const rows = [1, 1, 1].map((programExerciseId) => ({ programExerciseId, exerciseId: 9 }));
    expect(restPosition(slots, rows)!.slot.id).toBe(3);
    expect(slotOrder(slots, 3)).toEqual({ index: 1, count: 2 });
    expect(slotOrder(slots, 1)).toEqual({ index: 0, count: 2 });
  });
});
