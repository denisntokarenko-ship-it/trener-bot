// Симуляція рушія новизни на сітці анкет (7.2, P7.4.13 і P7.7.4): 12 тижнів кожного профілю з off / some / more.
// Картки людина приймає всі («accept») або відхиляє всі («decline»). Атлет «росте» (+1 повтор за сесію) чи «стоїть».
import { describe, expect, it } from "vitest";
import {
  blockDue,
  blockVariants,
  dayMinutes,
  holdAfterLongPause,
  ladderOffer,
  pickFresh,
  referenceExercises,
  referenceSlots,
  setsChange,
  swapOffer,
  type AcceptedHarder,
  type Novelty,
  type OfferedInBlock,
  type Program,
  type SlotSession,
  type WorkoutRecord,
} from "../src/domain/novelty";
import { planSets, type Goal, type Level, type Limit, type PlanProfile } from "../src/domain/plan";
import { prescribeWithReturn } from "../src/domain/return-break";
import { DAY, T0, TZ, allowed, catalog, programOf } from "./novelty-kit";

const WEEKS = 12;
type Athlete = "grows" | "stuck";
type Cards = "accept" | "decline";

interface Result {
  /** Призначення опор за тренуваннями: день, слот, вправа, вага, повтори. */
  reference: string[];
  fresh: number;
  freshWorkouts: number;
  supportDone: number;
  supportUsual: number;
  /** Найгірша частка звичної вправи на суцільному відрізку ≥ 4 появ (слот допоміжний, вправа програми та сама). */
  worstUsual: number;
  /** Скільки разів звичні допоміжні вправи отримали підвищення. */
  supportIncreases: number;
  distinct: number;
  swaps: Record<"block" | "harder" | "easier" | "swap", number>;
  setsUp: number;
  setsDown: number;
  violations: string[];
}

function simulate(profile: PlanProfile, start: Program, level: Novelty, athlete: Athlete, cards: Cards): Result {
  let program = start;
  const history: WorkoutRecord[] = [];
  const sessions = new Map<number, SlotSession[]>();
  const starts: number[] = [];
  const recent: { effort: number | null; shortened: boolean }[] = [];
  const offered: (OfferedInBlock & { at: number })[] = [];
  const accepted: AcceptedHarder[] = [];
  let blockSince = T0 - DAY;
  let lastPicks = new Set<number>();
  const freshLast = new Map<number, boolean>();
  // Відрізок слота: поки він допоміжний і вправа програми та сама; картка чи зміна ролі починає новий.
  const open = new Map<number, { exerciseId: number; usual: number; all: number }>();
  const segments: { exerciseId: number; usual: number; all: number }[] = [];
  const distinct = new Set<number>();
  const r: Result = { reference: [], fresh: 0, freshWorkouts: 0, supportDone: 0, supportUsual: 0, worstUsual: 1, supportIncreases: 0, distinct: 0, swaps: { block: 0, harder: 0, easier: 0, swap: 0 }, setsUp: 0, setsDown: 0, violations: [] };
  const perWeek = profile.daysPerWeek ?? 3;
  const gap = Math.round(7 / perWeek) * DAY;
  const bad = (m: string) => r.violations.push(m);

  for (let n = 0; n < WEEKS * perWeek; n++) {
    const at = T0 + n * gap;
    const day = program[n % program.length]!;
    const references = new Set(referenceSlots(day, catalog).map((s) => s.id));
    const anchors = referenceExercises(program, catalog);
    const picks = pickFresh({ level, day, program, catalog, profile, history });
    const done = new Set<number>();
    const rows: WorkoutRecord["slots"][number][] = [];
    const effort = n % 9 >= 7 ? 5 : 3;
    starts.push(at);
    for (const slot of day.slots) {
      const pick = picks.find((p) => p.slotId === slot.id);
      const ex = catalog.get(pick?.exerciseId ?? slot.exerciseId)!;
      if (pick) {
        if (references.has(slot.id)) bad(`свіжа в опорі ${ex.slug}`);
        if (lastPicks.has(ex.id)) bad(`та сама новинка двічі поспіль ${ex.slug}`);
        if (freshLast.get(slot.id)) bad(`слот ${slot.id} свіжий двічі поспіль`);
        r.fresh++;
      }
      // Звичні вправи програми вже відібрав buildPlan; нові мусять проходити те саме.
      if (!allowed(ex, profile)) bad(`протипоказано ${ex.slug} (${level})`);
      if (slot.repMax < 8 && !(ex.kind === "compound" && ex.equipment !== "bodyweight")) bad(`ізоляція на ${slot.repMin}-${slot.repMax}: ${ex.slug}`);
      freshLast.set(slot.id, !!pick);

      const past = sessions.get(ex.id) ?? [];
      const p = holdAfterLongPause(prescribeWithReturn(past, ex, slot, null, { starts, at, tz: TZ }), { level, reference: anchors.has(ex.id), sessions: past, slot, at, tz: TZ });
      const reps = Math.min(slot.repMax, athlete === "grows" ? p.targetReps + 1 : p.targetReps);
      past.push({ slotId: slot.id, startedAt: at, plannedSets: slot.sets, effort, sets: Array.from({ length: slot.sets }, (_, i) => ({ setNo: i + 1, weightKg: p.weightKg, reps, skipped: false })) });
      sessions.set(ex.id, past);
      done.add(ex.id);
      distinct.add(ex.id);
      rows.push({ slotId: slot.id, fresh: pick?.exerciseId ?? null, rows: [{ exerciseId: ex.id, skipped: false }] });
      if (references.has(slot.id)) {
        open.delete(slot.id);
        r.reference.push(`${n}:${slot.id}:${ex.id}:${p.weightKg}x${p.targetReps}`);
      } else {
        r.supportDone++;
        if (!pick) r.supportUsual++;
        if (!pick && p.reason === "increase") r.supportIncreases++;
        let t = open.get(slot.id);
        if (!t || t.exerciseId !== slot.exerciseId) {
          t = { exerciseId: slot.exerciseId, usual: 0, all: 0 };
          open.set(slot.id, t);
          segments.push(t);
        }
        t.all++;
        if (!pick) t.usual++;
      }
    }
    if (picks.length) r.freshWorkouts++;
    lastPicks = new Set(picks.map((p) => p.exerciseId));
    history.push({ startedAt: at, slots: rows });
    recent.push({ effort, shortened: false });

    if (level === "off") continue;
    const context = { byExercise: sessions, starts, at, tz: TZ };
    const change = setsChange({ level, day, catalog, profile, justDone: done, sessions: context, recent });
    if (change) {
      program = program.map((d) => ({ ...d, slots: d.slots.map((s) => (s.id === change.slotId ? { ...s, sets: change.to } : s)) }));
      if (change.to > change.from) r.setsUp++;
      else r.setsDown++;
      const after = program.find((d) => d.id === day.id)!;
      const initial = after.slots.map((s) => (references.has(s.id) ? { ...s, sets: Math.min(s.sets, planSets(profile.goal, profile.level!, catalog.get(s.exerciseId)!.kind)) } : s));
      if (change.to > change.from && dayMinutes(after.slots, catalog) > Math.max(profile.sessionMin!, dayMinutes(initial, catalog)) + 5) bad("день довший за межу");
    }

    // Одна картка: оновлення блоку, далі (після 3 тренувань блоку) драбина й заміна опори.
    const referenceIds = () => program.map((d) => referenceSlots(d, catalog).map((s) => s.id).join()).join(";");
    const apply = (swaps: readonly { slotId: number; to: number }[]) => {
      const before = referenceIds();
      program = program.map((d) => ({ ...d, slots: d.slots.map((s) => ({ ...s, exerciseId: swaps.find((x) => x.slotId === s.id)?.to ?? s.exerciseId })) }));
      if (referenceIds() !== before) bad(`картка змінила опорні слоти: ${swaps.map((x) => catalog.get(x.to)!.slug).join()}`);
    };
    const doneStarts = history.map((w) => w.startedAt);
    if (blockDue(doneStarts, blockSince, profile.daysPerWeek)) {
      const { a } = blockVariants({ level, program, catalog, profile, history });
      blockSince = at;
      if (cards === "accept" && a.length) {
        apply(a);
        r.swaps.block += a.length;
      }
      continue;
    }
    if (doneStarts.filter((t) => t > blockSince).length < 3) continue;
    const input = { level, day: program.find((d) => d.id === day.id)!, program, catalog, profile, sessions: context, justDone: done, history, offered: offered.filter((o) => o.at > blockSince) };
    const offer = ladderOffer(input, accepted) ?? swapOffer(input);
    if (offer) {
      offered.push({ kind: offer.kind, slotId: offer.slotId, from: offer.from, at });
      if (cards === "accept") {
        apply([offer]);
        r.swaps[offer.kind]++;
        if (offer.kind === "harder") accepted.push({ slotId: offer.slotId, from: offer.from, to: offer.to, decidedAt: at });
      }
    }
  }
  for (const t of segments) {
    // Слот не свіжий двічі поспіль, тож звична — щонайменше кожна друга поява (при непарному числі — половина донизу).
    if (t.usual < Math.floor(t.all / 2)) bad(`звична ${t.exerciseId}: ${t.usual} з ${t.all}`);
    if (t.all >= 4) r.worstUsual = Math.min(r.worstUsual, t.usual / t.all);
  }
  r.distinct = distinct.size;
  return r;
}

const GOALS_SIM: Goal[] = ["muscle", "strength", "health", "lose_fat"];
const LEVELS_SIM: Level[] = ["novice", "mid", "adv"];
const LIMITS_SIM: Limit[][] = [[], ["knee"], ["back"], ["shoulder"], ["wrist"], ["knee", "back", "shoulder", "wrist"]];

function grid(): PlanProfile[] {
  const out: PlanProfile[] = [];
  for (const goal of GOALS_SIM)
    for (const level of LEVELS_SIM)
      for (const daysPerWeek of [2, 3, 4, 5])
        for (const sessionMin of [30, 60, 90])
          for (const place of ["gym", "home"] as const) for (const limits of LIMITS_SIM) out.push({ goal, level, daysPerWeek, sessionMin, place, limits });
  return out;
}

describe("P7.7.4 симуляція новизни: сітка анкет × 12 тижнів", () => {
  it.each(["grows", "stuck"] as const)("атлет %s: інваріанти й підсумкові числа", (athlete) => {
    const zero = () => ({ profiles: 0, workouts: 0, fresh: 0, freshWorkouts: 0, supportDone: 0, supportUsual: 0, distinct: 0, worstUsual: 1, block: 0, harder: 0, easier: 0, swap: 0, setsUp: 0, setsDown: 0, referenceDiff: 0, cardReferenceDiff: 0, increasesOff: 0, increasesQuiet: 0 });
    const sum: Record<string, ReturnType<typeof zero>> = { off: zero(), some: zero(), more: zero() };
    const violations: string[] = [];
    for (const profile of grid()) {
      const program = programOf(profile);
      if (!program) continue;
      const off = simulate(profile, program, "off", athlete, "decline");
      for (const level of ["off", "some", "more"] as const) {
        const r = level === "off" ? off : simulate(profile, program, level, athlete, "accept");
        const t = sum[level]!;
        t.profiles++;
        t.workouts += WEEKS * profile.daysPerWeek!;
        for (const k of ["fresh", "freshWorkouts", "supportDone", "supportUsual", "distinct", "setsUp", "setsDown"] as const) t[k] += r[k];
        for (const k of ["block", "harder", "easier", "swap"] as const) t[k] += r.swaps[k];
        t.worstUsual = Math.min(t.worstUsual, r.worstUsual);
        violations.push(...r.violations.map((v) => `${JSON.stringify(profile)} ${level}: ${v}`));
        if (level === "off") continue;
        // Без прийнятих карток опори йдуть точно як без новизни.
        const quiet = simulate(profile, program, level, athlete, "decline");
        violations.push(...quiet.violations);
        if (quiet.reference.join() !== off.reference.join()) t.referenceDiff++;
        t.increasesOff += off.supportIncreases;
        t.increasesQuiet += quiet.supportIncreases;
        if (r.reference.join() !== off.reference.join()) t.cardReferenceDiff++;
      }
    }
    console.log(`@@${athlete} ${JSON.stringify(sum)}`);
    expect(violations.slice(0, 5)).toEqual([]);
    for (const level of ["some", "more"]) {
      // Відрізок із непарним числом появ, що почався зі свіжої: 2 з 5.
      expect(sum[level]!.worstUsual, level).toBeGreaterThanOrEqual(0.4);
      expect(sum[level]!.referenceDiff, level).toBe(0);
      expect(sum[level]!.fresh).toBeGreaterThan(0);
    }
  }, 600_000);
});
