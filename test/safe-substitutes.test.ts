import { beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { seedStatements } from "../scripts/seed-core";
import { runTool } from "../src/ai/tools";
import { handleRequest, telegramHandler } from "../src/app";
import { PROPOSAL_UNFIT } from "../src/bot/texts";
import { createDb } from "../src/db/client";
import { createRepo, parseLimits } from "../src/db/repo";
import { LIMITS, type Limit } from "../src/domain/plan";
import { OWNER, botInfo, env, fakeTelegram, resetDb, textUpdate, webhookRequest } from "./helpers";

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
  }, 30_000);
});

describe("екран тренування", () => {
  let tg = fakeTelegram();
  let updateId = 1;
  const send = async (u: Update) => {
    const h = telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => NOW });
    await handleRequest(webhookRequest(u), env, h);
  };
  const tap = (data: string) =>
    send({ update_id: updateId++, callback_query: { id: `c${updateId}`, from: { id: OWNER, is_bot: false, first_name: "Т" }, chat_instance: "ci", data, message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Т" }, text: "е" } } } as Update);
  const buttons = () => {
    const c = [...tg.calls].reverse().find((x) => x.method === "sendMessage" || x.method === "editMessageText")!;
    return (c.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
  };
  const press = (prefix: string) => tap(buttons().find((b) => b.text.startsWith(prefix))!.callback_data);
  const answer = () => [...tg.calls].reverse().find((c) => c.method === "answerCallbackQuery")!.payload.text;

  it("меню «🔁 Замінити» без протипоказаної вправи; кнопка зі старого меню — «Кнопка застаріла», вправа та сама", async () => {
    tg = fakeTelegram();
    await profile(OWNER, []);
    // Слот, де одне обмеження забирає одну заміну й лишає іншу: інакше меню не було б чим перевірити.
    const splits = async (code: string) => {
      const day = (await repo.getProgramDay(OWNER, code))!;
      for (const [i, slot] of day.slots.entries()) {
        const subs = (await repo.getSubstitutes(OWNER, slot.exercise.id)).filter((e) => !day.slots.some((s) => s.exercise.id === e.id));
        for (const limit of LIMITS) {
          const bad = subs.find((e) => stress(e.id).includes(limit));
          const good = subs.find((e) => !stress(e.id).includes(limit));
          if (bad && good) return { day, before: day.slots.slice(0, i), bad, good, limit };
        }
      }
      return null;
    };
    const { day, before, bad, good, limit } = ((await splits("A")) ?? (await splits("B")))!;
    const { workout } = (await repo.startWorkout(OWNER, day.id, NOW - 1000))!;
    for (const s of before)
      for (let setNo = 1; setNo <= s.sets; setNo++)
        await repo.upsertSet(OWNER, { workoutId: workout.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo, weightKg: null, reps: null, prescribedWeightKg: 20, prescribedReps: 8, skipped: true });

    await send(textUpdate(updateId++, OWNER, "/trening"));
    await press("🔁");
    const old = buttons().find((b) => b.text === bad.nameUk)!;
    expect(old).toBeDefined();
    await profile(OWNER, [limit]);
    await tap(old.callback_data);
    expect(answer()).toBe("Кнопка застаріла");
    await press("🔁");
    const names = buttons().map((b) => b.text);
    expect(names).toContain(good.nameUk);
    expect(names).not.toContain(bad.nameUk);
  });

  it("стара картка ШІ: людина бачить справжню причину, а не «програма змінилась»", async () => {
    tg = fakeTelegram();
    const { slot, to, limit } = await pick();
    const card = (await propose(slot.id, to.id)).proposal!.id;
    await profile(OWNER, [limit]);
    await tap(`i:y:${card}`);
    expect(answer()).toBe(PROPOSAL_UNFIT);
  });
});

describe("пропозиції ШІ", () => {
  it("get_program не показує моделі протипоказаних замін", async () => {
    const { slot, to, limit } = await pick();
    const seen = async () => (await runTool({ repo, userId: OWNER, tz: "Europe/Kyiv", now: NOW }, "get_program", {})).content;
    const subsOf = (raw: string) =>
      (JSON.parse(raw) as { days: { exercises: { program_exercise_id: number; substitutes: unknown[] }[] }[] }).days.flatMap((d) => d.exercises).find((e) => e.program_exercise_id === slot.id)!.substitutes;
    expect(JSON.stringify(subsOf(await seen()))).toContain(to.nameUk);
    await profile(OWNER, [limit]);
    expect(JSON.stringify(subsOf(await seen()))).not.toContain(to.nameUk);
  });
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
