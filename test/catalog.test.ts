// P7.1 — каталог 1–56 (docs/spec/phase-7-catalog.md): міграція 0016, пул, драбина ваги тіла, повнота вправ.
import { beforeEach, describe, expect, it } from "vitest";
import progress from "../docs/PROGRESS.md?raw";
import migration0016 from "../migrations/0016_exercise_pool.sql?raw";
import { CATALOG, seedStatements } from "../scripts/seed-core";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { GUIDES } from "../src/domain/exercise-guide";
import { WHY_UK } from "../src/domain/exercise-why";
import { HARDER } from "../src/domain/novelty";
import { GOALS, LIMITS, buildPlan, type Level, type Pattern, type PlanCatalogItem } from "../src/domain/plan";
import { videoSourceFor } from "../src/domain/video-source";
import { isVideoUrl } from "../src/domain/video";
import { env, resetDb } from "./helpers";

const repo = createRepo(createDb(env.DB));
const seed = () => env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
const all = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => (await env.DB.prepare(sql).all<T>()).results as T[];
/** Дані-інструкції міграції: перша — ALTER TABLE, стовпець у тестовій БД уже є. */
const DATA_0016 = migration0016.split("--> statement-breakpoint").slice(1);
const run0016 = () => env.DB.batch(DATA_0016.map((s) => env.DB.prepare(s)));

/** Стан прода до 7.1: вправи 1–30 без пулу, вправ 31–56 і їхніх замін ще немає. */
async function asBeforeCatalog(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM exercise_substitutes WHERE exercise_id > 30 OR substitute_id > 30"),
    env.DB.prepare("DELETE FROM exercises WHERE id > 30"),
    env.DB.prepare("UPDATE exercises SET pool = NULL"),
  ]);
}

beforeEach(resetDb);

describe("P7.1.1 повнота: обхід усіх 56 вправ", () => {
  it("кожна має pool, kind, place, min_level, 3 підказки, WHY_UK і заміну того самого пулу; назви 31–56 ≤ 24 символи", async () => {
    await seed();
    const rows = await all<{ id: number; slug: string; name_uk: string; pool: string | null; kind: string | null; place: string | null; min_level: number | null; cues_uk: string }>(
      "SELECT id, slug, name_uk, pool, kind, place, min_level, cues_uk FROM exercises ORDER BY id",
    );
    expect(rows).toHaveLength(56);
    const same = await all<{ e: number; n: number }>(
      "SELECT x.exercise_id AS e, COUNT(*) AS n FROM exercise_substitutes x JOIN exercises a ON a.id = x.exercise_id JOIN exercises b ON b.id = x.substitute_id WHERE a.pool = b.pool GROUP BY x.exercise_id",
    );
    const withSub = new Set(same.map((r) => r.e));
    for (const r of rows) {
      expect([r.pool, r.kind, r.place, r.min_level], r.slug).not.toContain(null);
      expect(r.cues_uk.split("\n"), r.slug).toHaveLength(3);
      expect(WHY_UK[r.slug], r.slug).toBeTruthy();
      expect(withSub.has(r.id), `${r.slug}: заміна того самого пулу`).toBe(true);
      if (r.id > 30) expect([...r.name_uk].length, r.name_uk).toBeLessThanOrEqual(24);
    }
  });

  it("вправи 31–56: pattern NULL, ≥ 2 заміни з того самого пулу, заміни ведуть лише в пул", async () => {
    await seed();
    const extra = CATALOG.filter((e) => e.id > 30);
    expect(extra).toHaveLength(26);
    expect(await all("SELECT id FROM exercises WHERE id > 30 AND pattern IS NOT NULL")).toEqual([]);
    const bySlug = new Map(CATALOG.map((e) => [e.slug, e]));
    for (const e of extra) {
      expect(e.substitutes.length, e.slug).toBeGreaterThanOrEqual(2);
      for (const s of e.substitutes) expect(bySlug.get(s)?.pool, `${e.slug} → ${s}`).toBe(e.pool);
    }
  });
});

describe("P7.1.2 план анкети той самий з каталогом 30 і 56", () => {
  const old: PlanCatalogItem[] = CATALOG.filter((e): e is typeof e & { pattern: Pattern } => e.id <= 30).map((e) => ({
    id: e.id, pattern: e.pattern, kind: e.kind, place: e.place, minLevel: e.minLevel, stress: e.stress, equipment: e.equipment,
  }));

  it("getPlanCatalog бачить лише вправи 1–30, buildPlan на всій сітці профілів дає ті самі плани", async () => {
    await seed();
    const full = await repo.getPlanCatalog();
    expect(full).toEqual(old);
    const levels: Level[] = ["novice", "mid", "adv"];
    const masks = Array.from({ length: 16 }, (_, m) => LIMITS.filter((_, i) => m & (1 << i)));
    let plans = 0;
    for (const goal of GOALS)
      for (const level of levels)
        for (const daysPerWeek of [2, 3, 4, 5])
          for (const sessionMin of [30, 45, 60, 90])
            for (const place of ["gym", "home"] as const)
              for (const limits of masks) {
                const profile = { goal, level, daysPerWeek, sessionMin, place, limits };
                for (const variant of [0, 1]) {
                  expect(buildPlan(profile, full, variant)).toEqual(buildPlan(profile, old, variant));
                  plans++;
                }
              }
    expect(plans).toBeGreaterThan(5000);
  }, 60_000);
});

describe("P7.1.3 міграція 0016 на БД з програмою й історією", () => {
  const programTables = () =>
    Promise.all(["programs", "program_days", "program_exercises", "workouts", "workout_sets"].map((t) => all(`SELECT * FROM ${t} ORDER BY id`)));

  it("програма й історія побайтно ті самі; рядки вправ і замін — як із сиду; повтор сиду — 0 нових рядків", async () => {
    await repo.upsertUser(111, "Денис", 0);
    await seed();
    const exercises = () => all("SELECT * FROM exercises ORDER BY id");
    const subs = () => all("SELECT exercise_id, substitute_id FROM exercise_substitutes ORDER BY exercise_id, substitute_id");
    const fullExercises = await exercises();
    const fullSubs = await subs();

    await asBeforeCatalog();
    const day = (await repo.getProgramDay(111, "A"))!;
    const workout = (await repo.startWorkout(111, day.id, 1_700_000_000_000))!.workout.id;
    const slot = day.slots[0]!;
    await repo.upsertSet(111, { workoutId: workout, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: 1, weightKg: 60, reps: 8, prescribedWeightKg: 60, prescribedReps: 8, skipped: false });
    const before = await programTables();
    expect(before[4]).toHaveLength(1);

    await run0016();
    expect(await programTables()).toEqual(before);
    expect(await exercises()).toEqual(fullExercises);
    expect(await subs()).toEqual(fullSubs);

    await run0016();
    await seed();
    expect(await exercises()).toEqual(fullExercises);
    expect(await subs()).toEqual(fullSubs);
  });

  it("на порожній БД міграція не кладе нічого: каталог наповнює сид (інакше відновлення з дампу неможливе)", async () => {
    await run0016();
    expect(await all("SELECT id FROM exercises")).toEqual([]);
    expect(await all("SELECT exercise_id FROM exercise_substitutes")).toEqual([]);
    await seed();
    expect(await all("SELECT id FROM exercises")).toHaveLength(56);
    expect(await all("SELECT id FROM exercises WHERE pool IS NULL")).toEqual([]);
    expect(await all("SELECT exercise_id FROM exercise_substitutes")).toHaveLength(115);
  });

  it("порядок меню «🔁» однаковий і такий, як у каталозі: свіжа БД (міграції, потім сид) і оновлена (сид, потім 0016)", async () => {
    await repo.upsertUser(111, "Денис", 0);
    const menu = async () => {
      const out: Record<string, string[]> = {};
      for (const e of CATALOG) out[e.slug] = (await repo.getSubstitutes(111, e.id)).map((s) => s.slug);
      return out;
    };
    const want = Object.fromEntries(CATALOG.map((e) => [e.slug, e.substitutes]));

    await run0016();
    await seed();
    expect(await menu()).toEqual(want);

    await asBeforeCatalog();
    await run0016();
    expect(await menu()).toEqual(want);
  });

  it("CHECK стовпця pool: чуже значення відхиляється", async () => {
    await seed();
    await expect(env.DB.prepare("UPDATE exercises SET pool = 'chest' WHERE id = 1").run()).rejects.toThrow(/CHECK/);
    await env.DB.prepare("UPDATE exercises SET pool = 'arms' WHERE id = 1").run();
  });
});

describe("P7.1.4 драбина ваги тіла HARDER", () => {
  const bySlug = new Map(CATALOG.map((e) => [e.slug, e]));

  it("кожен slug існує, пул пари той самий, вправи з вагою тіла або штанга/гантелі в кінці, циклів немає", () => {
    expect(Object.keys(HARDER).length).toBe(8);
    for (const [from, to] of Object.entries(HARDER)) {
      expect(bySlug.has(from), from).toBe(true);
      expect(bySlug.has(to), to).toBe(true);
      expect(bySlug.get(to)!.pool, `${from} → ${to}`).toBe(bySlug.get(from)!.pool);
      const seen = new Set([from]);
      for (let next: string | undefined = to; next !== undefined; next = HARDER[next]) {
        expect(seen.has(next), `цикл через ${next}`).toBe(false);
        seen.add(next);
      }
    }
    expect(HARDER["push-up"]).toBe("decline-push-up");
    expect(HARDER["chin-up"]).toBe("pull-up");
  });
});

describe("P7.1.5 розбір і відео вправ 31–56", () => {
  const debt = progress.slice(progress.indexOf("## Борг"));

  it.each(CATALOG.filter((e) => e.id > 30).map((e) => [e.slug]))("%s: повний розбір; відео з фізіотерапевтом або NULL і рядок у «Борг»", (slug) => {
    const e = CATALOG.find((x) => x.slug === slug)!;
    expect(GUIDES[slug!], slug).toBeDefined();
    if (e.videoUrl === null) {
      expect(debt, `${slug}: рядок у «Борг»`).toContain(`\`${slug}\``);
    } else {
      expect(isVideoUrl(e.videoUrl), slug).toBe(true);
      expect(videoSourceFor(slug!, e.videoUrl)?.physio, `${slug}: джерело від фізіотерапевта`).toBe(true);
    }
  });
});

describe("P7.1.6 без новизни: вправи 1–30 і меню «🔁» чинної програми не змінились", () => {
  it("списки замін вправ 1–30 не посилаються на нові вправи; слоти програми пропонують лише старі", async () => {
    await repo.upsertUser(111, "Денис", 0);
    await seed();
    const old = new Set(CATALOG.filter((e) => e.id <= 30).map((e) => e.slug));
    for (const e of CATALOG.filter((x) => x.id <= 30)) for (const s of e.substitutes) expect(old.has(s), `${e.slug} → ${s}`).toBe(true);
    for (const code of ["A", "B"]) {
      const day = (await repo.getProgramDay(111, code))!;
      for (const slot of day.slots) for (const sub of await repo.getSubstitutes(111, slot.exercise.id)) expect(sub.id).toBeLessThanOrEqual(30);
    }
  });
});
