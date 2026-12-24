// «Минулого разу» й причина ваги на екрані вправи (docs/spec/phase-1-flow.md, «Екран вправи»).
import { beforeEach, describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { seedStatements } from "../scripts/seed-core";
import { handleRequest, telegramHandler } from "../src/app";
import { lastTimeLine, reasonLine } from "../src/bot/texts";
import { createDb } from "../src/db/client";
import { createRepo, type ProgramDay } from "../src/db/repo";
import { OWNER, botInfo, env, fakeTelegram, outgoingProblems, resetDb, textUpdate, webhookRequest } from "./helpers";

const s = (weightKg: number, ...reps: number[]) => reps.map((r) => ({ weightKg, reps: r }));

describe("рядок «Минулого разу»", () => {
  it.each([
    [s(60, 10, 10, 9), false, "Минулого разу: 60 × 10, 10, 9"],
    [[...s(60, 10), ...s(55, 9, 8)], false, "Минулого разу: 60 × 10 · 55 × 9, 8"],
    [[...s(60, 8), ...s(55, 8), ...s(60, 7)], false, "Минулого разу: 60 × 8 · 55 × 8 · 60 × 7"],
    [s(62.5, 8), false, "Минулого разу: 62,5 × 8"],
    [s(0, 10, 9, 8), true, "Минулого разу: 10, 9, 8 повт."],
  ])("%j → %s", (last, bodyweight, want) => expect(lastTimeLine(last, bodyweight)).toBe(want));
});

describe("причина ваги", () => {
  type Kind = "increase" | "reps" | "hold" | "deload" | "calibration" | "return";
  const why = (last: { weightKg: number; reps: number }[], weightKg: number, kind: Kind | null, reps = 8, bodyweight = false, dumbbell = false) =>
    reasonLine({ last, weightKg, reason: kind && { kind, reps } }, bodyweight, { dumbbell, side: null });
  it.each<[string, string | null, string | null]>([
    ["increase", why(s(60, 10, 10, 10), 65, "increase", 6), "Вага +5 кг: минулого разу вийшли всі повтори"],
    ["дробовий крок", why(s(10, 10), 11.25, "increase", 6), "Вага +1,25 кг: минулого разу вийшли всі повтори"],
    ["reps, є куди рости", why(s(60, 7, 7, 7), 60, "reps", 8), "Вага та сама: додаємо повтори"],
    ["reps, стелю взято не всюди", why(s(60, 10, 10, 9), 60, "reps", 10), "Вага та сама: тягнемо всі підходи до 10"],
    ["hold", why(s(60, 10, 10, 10), 60, "hold", 10), "Вага та сама: минулого разу було на межі"],
    ["deload", why(s(60, 5, 5, 5), 50, "deload", 6), "Трохи легше, щоб рушити далі"],
    ["deload на найменшій вазі: легше не стає", why(s(20, 5, 5, 5), 20, "deload", 8), "Вага та сама: спершу всі підходи по 8"],
    ["deload власної ваги", why(s(0, 5, 5, 5), 0, "deload", 8, true), "Спершу всі підходи по 8"],
    ["deload після ваги, нижчої за найменшу", why([...s(2, 9), ...s(0, 9)], 2, "deload", 8), null],
    ["гантель: крок на одну", why(s(10, 12), 12, "increase", 8, false, true), "Вага +2 кг на гантель: минулого разу вийшли всі повтори"],
    ["усі підходи вже на цілі — мовчимо", why(s(25, 14, 16), 25, "reps", 14), null],
    ["рахуємо підходи лише останньої ваги", why([...s(15, 12), ...s(10, 7, 7)], 10, "reps", 8), "Вага та сама: додаємо повтори"],
    ["порівнюємо з останньою вагою, а не з першою", why([...s(15, 5), ...s(10, 7)], 15, "reps", 8), null],
    ["hold на іншій вазі", why(s(62, 10), 60, "hold", 10), null],
    ["вага тіла: повтори", why(s(0, 7, 7), 0, "reps", 8, true), "Додаємо повтори"],
    ["вага тіла: стеля", why(s(0, 12, 12), 0, "increase", 12, true), null],
    ["вага не та сама — не кажемо «та сама»", why(s(62, 7), 60, "reps", 8), null],
    ["людина обрала свою вагу", why(s(60, 10), 70, null), null],
    ["калібрування має свій рядок", why([], 20, "calibration"), null],
    ["повернення має свій рядок", why(s(60, 10), 50, "return"), null],
  ])("%s", (_name, got, want) => expect(got).toBe(want));
});

describe("екран /trening", () => {
  const repo = createRepo(createDb(env.DB));
  const T0 = Date.UTC(2026, 11, 21, 16);
  const DAY = 86_400_000;
  let tg = fakeTelegram();
  let updateId = 1;
  const send = async (u: Update) => handleRequest(webhookRequest(u), env, telegramHandler(env, { fetch: tg.fetch, botInfo, now: () => T0 + 3 * DAY }));
  const screen = () => [...tg.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!;
  const press = (prefix: string) => {
    const kb = (screen().payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    const data = kb.find((b) => b.text.startsWith(prefix))!.callback_data;
    return send({ update_id: updateId++, callback_query: { id: `c${updateId}`, from: { id: OWNER, is_bot: false, first_name: "Т" }, chat_instance: "ci", data, message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Т" }, text: "е" } } } as Update);
  };
  let day: ProgramDay;

  beforeEach(async () => {
    tg = fakeTelegram();
    await resetDb();
    await repo.upsertUser(OWNER, "Т", 0);
    await env.DB.batch(seedStatements(0).map((q) => env.DB.prepare(q)));
    day = (await repo.getProgramDay(OWNER, "A"))!;
  });
  async function past(reps: (number | null)[], weightKg = 60): Promise<void> {
    const { workout } = (await repo.startWorkout(OWNER, day.id, T0))!;
    const slot = day.slots[0]!;
    for (const [i, r] of reps.entries())
      await repo.upsertSet(OWNER, { workoutId: workout.id, programExerciseId: slot.id, exerciseId: slot.exercise.id, setNo: i + 1, weightKg: r === null ? null : weightKg, reps: r, prescribedWeightKg: weightKg, prescribedReps: 8, skipped: r === null });
    await repo.abandonStale(OWNER, T0 + DAY);
    // Недороблене тренування: наступний день — той самий A.
  }
  async function open(): Promise<string> {
    await send(textUpdate(updateId++, OWNER, "/trening"));
    await press("✅ Розминку");
    return String(screen().payload.text);
  }

  it("перша сесія вправи: рядків немає", async () => {
    expect(await open()).not.toContain("Минулого разу");
  });

  it("підхід 1: рядок і причина; [−1] причини не міняє; підхід 2: лише рядок", async () => {
    await past([10, 10, 10]);
    const first = await open();
    expect(first).toContain("ціль <b>65 кг × 6</b>\n<i>Минулого разу: 60 × 10, 10, 10</i>\n<i>Вага +5 кг: минулого разу вийшли всі повтори</i>");
    await press("−1");
    expect(String(screen().payload.text)).toContain("Вага +5 кг");
    await press("✅");
    const second = String(screen().payload.text);
    expect(second).toContain("Підхід 2/3");
    expect(second).toContain("Минулого разу: 60 × 10, 10, 10");
    expect(second).not.toContain("Вага +5 кг");
    expect(outgoingProblems(tg.calls)).toEqual([]);
  });

  it("людина поставила свою вагу — причини призначеної немає, минулий раз лишається", async () => {
    await past([10, 10, 10]);
    await open();
    await press("⚖️");
    await send(textUpdate(updateId++, OWNER, "70"));
    const text = String(screen().payload.text);
    expect(text).toContain("ціль <b>70 кг");
    expect(text).toContain("Минулого разу: 60 × 10, 10, 10");
    expect(text).not.toContain("Вага +");
  });

  it("[−1] на «додаємо повтори» причини не міняє; показано останню сесію, а не першу", async () => {
    await past([6, 6, 6], 55);
    await env.DB.prepare("UPDATE workouts SET started_at = started_at - ?").bind(5 * DAY).run();
    await past([7, 7, 7]);
    expect(await open()).toContain("Минулого разу: 60 × 7, 7, 7</i>\n<i>Вага та сама: додаємо повтори</i>");
    await press("−1");
    expect(String(screen().payload.text)).toContain("Вага та сама: додаємо повтори");
  });

  it("вага тіла: лише повтори, слів про вагу немає", async () => {
    await env.DB.prepare("UPDATE exercises SET equipment = 'bodyweight', weight_step_kg = 0, min_weight_kg = 0 WHERE id = ?").bind(day.slots[0]!.exercise.id).run();
    await past([7, 7, 7], 0);
    const text = await open();
    expect(text).toContain("<i>Минулого разу: 7, 7, 7 повт.</i>\n<i>Додаємо повтори</i>");
    expect(text).not.toContain("Вага");
  });

  it("пропущений підхід у рядок не потрапляє", async () => {
    await past([8, null, 7]);
    expect(await open()).toContain("Минулого разу: 60 × 8, 7</i>");
  });
});
