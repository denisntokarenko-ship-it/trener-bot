import { beforeEach, describe, expect, it } from "vitest";
import { seedStatements } from "../scripts/seed-core";
import { runTool } from "../src/ai/tools";
import { createDb } from "../src/db/client";
import { createRepo, parseLimits } from "../src/db/repo";
import { LIMITS, type Limit } from "../src/domain/plan";
import { OWNER, env, resetDb } from "./helpers";

const repo = createRepo(createDb(env.DB));
const NOW = Date.UTC(2026, 11, 24, 10);
const OTHER = OWNER + 1;

interface Row { id: number; slug: string; place: string | null; stress: string | null }
let catalog: Row[];
let pairs: { exercise_id: number; substitute_id: number }[];
const id = (slug: string) => catalog.find((r) => r.slug === slug)!.id;
const profile = (userId: number, limits: readonly Limit[], place: "gym" | "home" = "gym") => repo.upsertProfile(userId, { limits: limits.join(","), place }, NOW);

beforeEach(async () => {
  await resetDb();
  for (const u of [OWNER, OTHER]) await repo.upsertUser(u, "Людина", 0);
  await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
  catalog = (await env.DB.prepare("SELECT id, slug, place, stress FROM exercises").all<Row>()).results;
  pairs = (await env.DB.prepare("SELECT exercise_id, substitute_id FROM exercise_substitutes ORDER BY rowid").all<(typeof pairs)[number]>()).results;
});

describe("заміни враховують обмеження й місце", () => {
  it("спина: у замінах жиму ногами немає присідання зі штангою; інша людина його бачить", async () => {
    const before = (await repo.getSubstitutes(OWNER, id("leg-press"))).map((e) => e.slug);
    expect(before).toContain("barbell-squat");
    await profile(OWNER, ["back"]);
    expect((await repo.getSubstitutes(OWNER, id("leg-press"))).map((e) => e.slug)).not.toContain("barbell-squat");
    expect((await repo.getSubstitutes(OTHER, id("leg-press"))).map((e) => e.slug)).toEqual(before);
  });

  it("усі поєднання обмежень і місця: лише дозволені вправи, жодна дозволена не зникла, порядок той самий", async () => {
    const sources = [...new Set(pairs.map((p) => p.exercise_id))];
    for (let mask = 0; mask < 16; mask++) {
      const limits = LIMITS.filter((_, i) => mask & (1 << i));
      for (const place of ["gym", "home"] as const) {
        await profile(OWNER, limits, place);
        const got = await Promise.all(sources.map((s) => repo.getSubstitutes(OWNER, s)));
        sources.forEach((s, i) => {
          const want = pairs.filter((p) => p.exercise_id === s).map((p) => catalog.find((c) => c.id === p.substitute_id)!)
            .filter((c) => (place === "gym" || c.place === "both") && !parseLimits(c.stress).some((l) => limits.includes(l)));
          expect(got[i]!.map((e) => e.id)).toEqual(want.map((c) => c.id));
        });
      }
    }
  });
});

describe("пропозиції ШІ", () => {
  const stress = (exId: number): Limit[] => parseLimits(catalog.find((c) => c.id === exId)!.stress);
  async function pick() {
    await profile(OWNER, []);
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    for (const slot of day.slots) {
      const to = (await repo.getSubstitutes(OWNER, slot.exercise.id)).find((e) => stress(e.id).length > 0 && !day.slots.some((s) => s.exercise.id === e.id));
      if (to) return { slot, to, limit: stress(to.id)[0]! };
    }
    throw new Error("немає слота з обтяжливою заміною");
  }
  const propose = (peId: number, to: number) =>
    runTool({ repo, userId: OWNER, tz: "Europe/Kyiv", now: NOW }, "propose_change", { kind: "swap_exercise", program_exercise_id: peId, to_exercise_id: to, reason: "нове" });

  it("протипоказану заміну інструмент відхиляє з причиною, картки немає", async () => {
    const { slot, to, limit } = await pick();
    await profile(OWNER, [limit]);
    const r = await propose(slot.id, to.id);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("не підходить обмеженням");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_proposals").first<{ n: number }>())!.n).toBe(0);
  });

  it("стара картка після зміни обмежень: програма та сама, пропозицію погашено; без зміни — застосовується", async () => {
    const { slot, to, limit } = await pick();
    const card = (await propose(slot.id, to.id)).proposal!.id;
    await profile(OWNER, [limit]);
    expect((await repo.applyProposal(OWNER, card, NOW + 1, "2026-12-24")).outcome).toBe("unfit");
    expect((await repo.getOwnSlot(OWNER, slot.id))!.exerciseId).toBe(slot.exercise.id);
    expect((await repo.getProposal(OWNER, card))!.status).toBe("expired");
    await profile(OWNER, []);
    const again = (await propose(slot.id, to.id)).proposal!.id;
    expect((await repo.applyProposal(OWNER, again, NOW + 2, "2026-12-24")).outcome).toBe("applied");
    expect((await repo.getOwnSlot(OWNER, slot.id))!.exerciseId).toBe(to.id);
  });
});
