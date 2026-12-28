// «Болить» (8.2a): критерії P8.2.1–P8.2.14, частини P8.2.17, P8.2.18, P8.2.22 і гонки з docs/spec/phase-8-pain.md.
// Тексти Е1–Е5 - літералами: константа з коду нічого б не перевіряла.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Update } from "grammy/types";
import { runTool } from "../src/ai/tools";
import { handleRequest, telegramHandler } from "../src/app";
import { painCb, parsePainCb } from "../src/bot/pain-view";
import { prescribeSlot } from "../src/bot/prescribe";
import { runCron } from "../src/cron";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { seedStatements } from "../scripts/seed-core";
import { dropVerifying, isSofter, lighterKg, restrictionFrom, sharedStress } from "../src/domain/pain";
import type { RestTimerPort } from "../src/domain/rest";
import type { Env } from "../src/env";
import { DAY, T0, createFlowBot, type Button } from "./flow-kit";
import { OWNER, STRANGER, botInfo, env, fakeTelegram, outgoingProblems, webhookRequest } from "./helpers";

const E1 =
  "🩹 <b>Зупинись, підходи почекають.</b> Що відчуваєш?\n\n" +
  "🛑 <b>Тривожне:</b> різкий чи сильний біль, оніміння, біль чи тиск у грудях, запаморочення, бракує повітря, раптова слабкість.\n" +
  "🩹 <b>Дискомфорт:</b> тягне, ниє, неприємно рухатись.\n\n" +
  "Вагаєшся - обирай 🛑. Біль або тиск у грудях: телефонуй 103.";
const E2 =
  "🛑 <b>На сьогодні досить.</b> Сядь або ляж, не вставай різко.\n\n" +
  "<b>Телефонуй 103</b> і не сідай за кермо, якщо болить або тисне в грудях, важко дихати, перекосило обличчя, плутається мова, ослабла чи оніміла одна сторона тіла або обидві ноги.\n\n" +
  "Сильний біль, оніміння, рука чи нога не рухається: до лікаря сьогодні.\n" +
  "Запаморочення минуло - сьогодні більше не тренуйся; не минає або повертається - до лікаря.";
const E3 =
  "Тренування зупинено, підходи збережено. Цей день повториться наступного разу.\n" +
  "Повертайся, коли нічого не болить. Болить довше 3 днів - покажись лікарю.\n" +
  "Памʼятатиму про це 60 днів, щоб почати легше.";
const E3_SHARP =
  "Тренування зупинено, підходи збережено. Цей день повториться наступного разу.\n" +
  "Щось із написаного вище про тебе - не чекай: 103 або лікар сьогодні. Повертайся, коли нічого не болить.\n" +
  "Памʼятатиму про це 60 днів, щоб почати легше.";
const ALERT = "🛑 Зупинись. Біль або тиск у грудях, важко дихати, перекосило обличчя, плутається мова: телефонуй 103. Інше сильне чи раптове: до лікаря сьогодні.";
const E4 = "Після якої вправи стало неприємно?";
const KEPT = "<i>Збережу лише позначку «боліло», на 60 днів. ШІ її не бачить.</i>";
const e5 = (name: string, extra = ""): string => `🩹 «${name}»: через біль не продовжуй. Можна зробити легше або закінчити цю вправу.\n${extra}${KEPT}`;
const NO_SOFTER = "Мʼякшої заміни для неї в мене немає.\n";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot({ noveltyEnabled: true });
const all = async <T = Record<string, unknown>>(q: string, ...b: unknown[]): Promise<T[]> => (await env.DB.prepare(q).bind(...b).all<T>()).results;
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();
const events = () => all<{ e: number; level: string; n: number }>("SELECT exercise_id AS e, level, sets_done AS n FROM pain_events ORDER BY id");
const workouts = () => all<{ id: number; status: string; await_input: string | null }>("SELECT id, status, await_input FROM workouts ORDER BY id");
const setRows = () => all("SELECT exercise_id AS e, set_no AS n, weight_kg AS kg, reps, skipped FROM workout_sets ORDER BY id");
const labels = () => bot.view().buttons.map((b) => b.text);
const rows = (): Button[][] => {
  const shown = bot.tg.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(-1)!;
  return (shown.payload.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard;
};
const texts = (method?: string) => bot.tg.calls.filter((c) => (method ? c.method === method : c.method === "sendMessage" || c.method === "editMessageText")).map((c) => String(c.payload.text));
/** Робоча вага присідань і жиму - з анкети: на найменшій вазі легше вже нікуди. */
const strong = async () => {
  await repo.setStartWeight(OWNER, 1, 50, 8, T0);
  await repo.setStartWeight(OWNER, 2, 50, 8, T0);
};
const hurts = async () => {
  await bot.press("⋯ Ще");
  await bot.press("🩹 Болить");
};
const nextA = async (slotId: number) => {
  const s = (await repo.getProgramDay(OWNER, "A"))!.slots.find((x) => x.id === slotId)!;
  return prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
};
/** Готове тренування дня A з призначеними вагами; `pain` - вправа, що боліла. */
async function doneA(o: { effort?: number; pain?: number; level?: "mild" | "sharp"; reps?: (target: number, max: number) => number; kg?: (e: number, target: number) => number } = {}): Promise<number> {
  const day = (await repo.getProgramDay(OWNER, "A"))!;
  const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
  for (const s of day.slots) {
    const p = await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true);
    for (let n = 1; n <= s.sets; n++)
      await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: s.exercise.id, setNo: n, weightKg: o.kg?.(s.exercise.id, p.weightKg) ?? p.weightKg, reps: o.reps?.(p.targetReps, s.repMax) ?? p.targetReps, prescribedWeightKg: p.weightKg, prescribedReps: p.targetReps, skipped: false });
  }
  if (o.pain) await repo.recordPain(OWNER, w.id, { exerciseId: o.pain, level: o.level ?? "mild", setsDone: 1, lighterKg: null }, bot.now);
  await repo.finishWorkout(OWNER, w.id, o.effort ?? 3, bot.now);
  bot.now += 3 * DAY;
  return w.id;
}

beforeEach(async () => {
  bot.noveltyEnabled = true;
  await bot.fresh();
});
afterEach(() => {
  // Назва вправи буває довшою за ліміт кнопки - так само, як у чинному меню замін.
  expect(outgoingProblems(bot.tg.calls).filter((x) => !/^кнопка довша за 24 символи: (🔁 )?\p{Lu}/u.test(x))).toEqual([]);
  vi.restoreAllMocks();
});

describe("кнопки e:…", () => {
  it("туди й назад; найдовша - у межах 64 байтів", () => {
    const max = { w: 9999999999, p: 9999999999, e: 9999999999, n: 10, r: 50, g: 5000, to: 9999999999 };
    const data = painCb("v", max);
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
    expect(parsePainCb(data)).toEqual({ a: "v", ...max });
    for (const a of "ormnplxfzu") expect(parsePainCb(`e:${a}:1:2:3:1:8:600`)).toEqual({ a, w: 1, p: 2, e: 3, n: 1, r: 8, g: 600 });
  });
  it.each(["e:o", "e:q:1:1:1:1:8:600", "e:or:1:1:1:1:8:600", "e:o:0:1:1:1:8:600", "e:o:1:1:1:11:8:600", "e:o:1:1:1:1:51:600", "e:o:1:1:1:1:8:5001", "e:v:1:1:1:1:8:600", "e:v:1:1:1:1:8:600:0", "e:o:1:1:1:1:8:600:5", "e:o:-1:1:1:1:8:600", "x:o:1:1:1:1:8:600"])("битий %s - null", (d) => {
    expect(parsePainCb(d)).toBeNull();
  });
});

describe("правила", () => {
  it("мʼякша - строга підмножина; рівна, ширша, інша й невідома - ні", () => {
    expect(isSofter(["knee"], ["knee", "back"])).toBe(true);
    expect(isSofter([], ["knee"])).toBe(true);
    expect(isSofter(["shoulder"], ["shoulder"])).toBe(false);
    expect(isSofter(["knee", "back"], ["knee"])).toBe(false);
    expect(isSofter(["wrist"], ["knee", "back"])).toBe(false);
    expect(isSofter(null, ["knee"])).toBe(false);
    expect(isSofter([], null)).toBe(false);
    expect(isSofter([], [])).toBe(false);
  });
  it.each([
    [50, 5, 20, 40],
    [40, 5, 20, 30],
    [20, 5, 20, null],
    [25, 5, 20, 20],
    [8, 2, 2, 6],
    [2, 2, 2, null],
    [0, 0, 0, null],
  ])("легша вага: %d кг (крок %d, від %d) → %s", (kg, weightStepKg, minWeightKg, out) => {
    expect(lighterKg(kg, { weightStepKg, minWeightKg })).toBe(out);
  });
  it("спільне навантаження - лише з відомого", () => {
    expect(sharedStress(["knee", "back"], [["back"], null])).toEqual(["back"]);
    expect(sharedStress(null, [["back"]])).toEqual([]);
  });
});

describe("P8.2.1–P8.2.7 зупинитись", () => {
  it.each([true, false])("P8.2.1 [⋯ Ще] → [🩹 Болить] до, посеред і в останній вправі; запис підходу - перший (новизна %s)", async (on) => {
    bot.noveltyEnabled = on;
    await bot.start();
    for (const step of ["", "✅", "⏭"]) {
      if (step === "⏭") while (!bot.view().text.includes("вправа 5/5")) await bot.press("⏭");
      else if (step) await bot.press(step);
      expect(rows()[0]!.map((b) => b.text.split(" ")[0])).toEqual(["✅", "−1", "+1"]);
      expect(rows().at(-1)!.at(-1)!.text).toBe("⋯ Ще");
      const screen = bot.view();
      await bot.press("⋯ Ще");
      expect(labels()).toContain("🩹 Болить");
      expect(labels().includes("⏳ Зробити пізніше")).toBe(on && step === "");
      if (!(on && step === "")) expect(bot.view().text).toBe("Що сталося?");
      await bot.press("↩️ Назад");
      // Підказка таймера живе лише на екрані одразу після ✅ - так само, як після «Заміни» чи «Техніки».
      expect(bot.view()).toEqual({ ...screen, text: screen.text.replace(/\n⏱ Відпочинок до .*$/, "") });
    }
  });

  it("P8.2.2 Е1: екран дослівно, очікування ваги знято, подій 0; [↩️] повертає той самий екран із вибором", async () => {
    await strong();
    await bot.start();
    await bot.press("+1");
    const screen = bot.view();
    await bot.press("⚖️ Вага");
    expect((await workouts())[0]!.await_input).not.toBeNull();
    await bot.tap(screen.buttons.find((b) => b.text === "⋯ Ще")!.callback_data!);
    await bot.press("🩹 Болить");
    expect(bot.view().text).toBe(E1);
    expect(rows().map((r) => r.map((b) => b.text))).toEqual([["🛑 Є щось тривожне"], ["🩹 Дискомфорт"], ["↩️ Назад"]]);
    expect((await workouts())[0]!.await_input).toBeNull();
    expect(await events()).toEqual([]);
    await bot.press("↩️ Назад");
    expect(bot.view()).toEqual(screen);
    expect(await events()).toEqual([]);
  });

  it("P8.2.3, Г2 🛑 двічі: Е2 новим повідомленням, одна подія, тренування ще відкрите, кнопки Е1 зникли", async () => {
    await strong();
    await bot.start();
    await bot.press("✅");
    await hurts();
    const red = bot.dataOf("🛑");
    const from = bot.tg.calls.length;
    await bot.tap(red);
    const calls = bot.tg.calls.slice(from);
    expect(calls[0]).toMatchObject({ method: "sendMessage", payload: { text: E2 } }); // найперше - текст
    expect(calls.some((c) => c.method === "editMessageText")).toBe(false);
    expect(calls.find((c) => c.method === "editMessageReplyMarkup")!.payload.message_id).toBe(7);
    expect(rows().map((r) => r.map((b) => b.text))).toEqual([["🏁 Завершити"], ["↩️ Помилково"]]);
    await bot.tap(red);
    expect(await events()).toEqual([{ e: 1, level: "sharp", n: 1 }]);
    expect((await workouts())[0]!.status).toBe("active");
  });

  it("P8.2.5 [🏁]: abandoned, підходи цілі, пропусків, оцінки й карток немає; далі той самий день; повтор - «застаріла»", async () => {
    await repo.setNovelty(OWNER, "more", T0);
    await strong();
    await bot.start();
    await bot.press("✅");
    const before = await setRows();
    await hurts();
    await bot.press("🛑");
    const finish = bot.dataOf("🏁");
    const from = bot.tg.calls.length;
    await bot.tap(finish);
    expect(bot.tg.calls.slice(from).filter((c) => c.method === "sendMessage").map((c) => c.payload.text)).toEqual([E3_SHARP]);
    expect((await workouts())[0]).toMatchObject({ status: "abandoned", await_input: null });
    expect(await setRows()).toEqual(before);
    expect(await all("SELECT * FROM novelty_offers")).toEqual([]);
    expect(await all("SELECT * FROM challenges")).toEqual([]);
    await bot.tap(finish);
    expect(bot.answer()).toBe("Кнопка застаріла");
    expect(texts("sendMessage").filter((t) => t === E3_SHARP)).toHaveLength(1);
    bot.now += 2 * DAY;
    await bot.say("/trening");
    expect(bot.view().text).not.toContain("оцінка");
    expect((await all<{ code: string }>("SELECT d.code FROM workouts w JOIN program_days d ON d.id = w.program_day_id ORDER BY w.id")).map((r) => r.code)).toEqual(["A", "A"]);
  });

  it("P8.2.5 база не записала 🛑, а [🏁] спрацювало - позначка з'являється разом із завершенням", async () => {
    await bot.start();
    await bot.press("✅");
    await hurts();
    await bot.press("🛑");
    await run("DELETE FROM pain_events");
    await bot.press("🏁");
    expect(await events()).toEqual([{ e: 1, level: "sharp", n: 1 }]);
  });

  it("P8.2.6 Е2 без відповіді: /trening, ✅, ⋯ Ще, оцінка, вага текстом - знову Е2, рядків не додано", async () => {
    await bot.start();
    const old = bot.view().buttons.flatMap((b) => (b.callback_data && !b.callback_data.startsWith("h:") ? [b.callback_data] : []));
    await hurts();
    const e1 = bot.view().buttons.map((b) => b.callback_data!);
    await bot.press("🛑");
    const id = (await workouts())[0]!.id;
    for (const data of [...old, ...e1.filter((d) => !d.startsWith("e:r")), `f:${id}:3`, `b:${id}`, `u:${id}:1`]) {
      const from = bot.tg.calls.length;
      await bot.tap(data);
      const sent = bot.tg.calls.slice(from).filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
      expect(sent.map((c) => [c.method, c.payload.text]), data).toEqual([["sendMessage", E2]]);
    }
    await bot.say("/trening");
    expect(bot.view().text).toBe(E2);
    await run("UPDATE workouts SET await_input = ?", JSON.stringify({ p: 1, e: 1, n: 1, r: 8, m: 7 }));
    await bot.say("45");
    expect(bot.view().text).toBe(E2);
    expect(await setRows()).toEqual([]);
    await bot.press("↩️ Помилково");
    expect(bot.view().text).toContain("Підхід 1/3");
    bot.now += 5 * 60 * 60_000;
    await hurts();
    await bot.press("🛑");
    await bot.say("/trening"); // минуло понад 4 год: чинне закриття за часом, а нового тієї ж доби немає (R-8, В1)
    expect((await workouts()).map((w) => w.status)).toEqual(["abandoned"]);
  });

  it("P8.2.7 [↩️ Помилково]: 🛑 знято, раніша позначка про дискомфорт лишилась, екран із тим самим вибором", async () => {
    await strong();
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("🪶");
    await bot.press("+1");
    const screen = bot.view();
    await hurts();
    await bot.press("🛑");
    expect(await events()).toEqual([{ e: 1, level: "mild", n: 0 }, { e: 1, level: "sharp", n: 0 }]);
    await bot.press("↩️ Помилково");
    expect(await events()).toEqual([{ e: 1, level: "mild", n: 0 }]);
    expect(bot.view()).toEqual(screen);
  });
});

describe("P8.2.4 Е2 приходить завжди", () => {
  let tg = fakeTelegram();
  let id = 9000;
  const red = async (data: string, o: { env?: Env; from?: number; rest?: RestTimerPort; fetch?: typeof fetch; id?: number; cold?: boolean; bg?: Promise<unknown>[] } = {}): Promise<Response> => {
    const from = o.from ?? OWNER;
    const e = o.env ?? env;
    const update = { update_id: o.id ?? id++, callback_query: { id: "cb", from: { id: from, is_bot: false, first_name: "Денис" }, chat_instance: "ci", data, message: { message_id: 7, date: 0, chat: { id: from, type: "private", first_name: "Денис" }, text: "екран" } } } as Update;
    const f = o.fetch ?? tg.fetch;
    return handleRequest(webhookRequest(update), e, telegramHandler(e, { fetch: f, botInfo: o.cold ? undefined : botInfo, now: () => bot.now, noveltyEnabled: true, restTimer: o.rest, waitUntil: o.bg ? (p) => void o.bg!.push(p) : undefined }), undefined, { fetch: f });
  };
  /** База, що відмовляє на запитах, які підпадають під `bad`. */
  const broken = (bad: (q: string) => boolean): Env => ({
    ...env,
    DB: new Proxy(env.DB, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === "prepare") return (q: string) => { if (bad(q)) throw new Error("D1_ERROR: недоступна"); return t.prepare(q); };
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }),
  });
  const e2 = () => tg.calls.filter((c) => c.method === "sendMessage" && c.payload.text === E2);
  const other = () => tg.calls.filter((c) => (c.method === "sendMessage" || c.method === "editMessageText") && c.payload.text !== E2);
  let data = "";
  let warn: MockInstance<typeof console.warn>;

  beforeEach(async () => {
    await bot.start();
    await bot.press("✅");
    await hurts();
    data = bot.dataOf("🛑");
    tg = fakeTelegram();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => expect(outgoingProblems(tg.calls)).toEqual([]));

  it.each([
    ["лежить уся", () => true],
    ["лежить після дедупу", (q: string) => !/processed_updates/.test(q)],
    ["не читає профіль", (q: string) => /insert into "users"/i.test(q)],
    ["не читає тренування", (q: string) => /from "workouts"/i.test(q)],
    ["не пише позначку", (q: string) => /INSERT INTO pain_events/.test(q)],
  ] as [string, (q: string) => boolean][])("база %s - рівно один Е2 з кнопками, жодних «щось пішло не так»", async (_n, bad) => {
    expect((await red(data, { env: broken(bad) })).status).toBe(200);
    expect(e2()).toHaveLength(1);
    expect(JSON.stringify(e2()[0]!.payload.reply_markup)).toContain("🏁 Завершити");
    expect(other()).toEqual([]);
  });

  it("база лежить і в гостя, чий доступ не прочитати - Е2 приходить", async () => {
    expect((await red(data, { env: broken(() => true), from: STRANGER })).status).toBe(200);
    expect(e2()).toHaveLength(1);
  });

  it("база лежить, і Telegram не приймає нічого - 500, щоб він повторив доставку; інша кнопка - як і раніше, без Е2", async () => {
    expect((await red(data, { env: broken(() => true), fetch: failing(99, 99) })).status).toBe(500);
    await expect(red(data.replace("e:r:", "e:m:"), { env: broken(() => true) })).rejects.toThrow("D1_ERROR");
    expect(tg.calls).toEqual([]);
  });

  it("таймер лежить - Е2 є, подія є", async () => {
    const boom = async (): Promise<never> => { throw new Error("DO"); };
    await red(data, { rest: { arm: boom, cancel: boom, screen: boom } });
    expect(e2()).toHaveLength(1);
    expect(await events()).toEqual([{ e: 1, level: "sharp", n: 1 }]);
  });

  it("не прибрались кнопки, не пройшла відповідь на натискання - подію все одно записано", async () => {
    await red(data, { fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (/editMessageReplyMarkup|answerCallbackQuery/.test(String(input instanceof Request ? input.url : input)) ? new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), { status: 400 }) : tg.fetch(input, init))) as typeof fetch });
    expect(e2()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
  });

  const method = (input: RequestInfo | URL): string => String(input instanceof Request ? input.url : input).split("/").at(-1)!;
  /** Перші `sends` відправок тексту й перші `alerts` відповідей на натискання падають: мережа або `answer`. */
  const failing = (sends: number, alerts = 0, answer: () => Response | Promise<Response> = () => { throw new Error("network"); }): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const m = method(input);
      if (/^(sendMessage|editMessageText)$/.test(m) && sends-- > 0) return answer();
      if (m === "answerCallbackQuery" && alerts-- > 0) return answer();
      return tg.fetch(input, init);
    }) as typeof fetch;
  const status = (code: number, retry?: number) => () => new Response(JSON.stringify({ ok: false, error_code: code, description: "x", parameters: retry === undefined ? undefined : { retry_after: retry } }), { status: code });
  const spyRest = () => {
    const calls: string[] = [];
    const rest: RestTimerPort = { arm: async () => void calls.push("arm"), cancel: async () => void calls.push("cancel"), screen: async () => undefined };
    return { calls, rest };
  };
  const answers = () => tg.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.payload);
  const SHARP = [{ e: 1, level: "sharp", n: 1 }];

  it("п.1 перша відправка впала - друга доносить текст, вікна немає", async () => {
    await red(data, { fetch: failing(1) });
    expect(e2()).toHaveLength(1);
    expect(answers().map((a) => a.text)).toEqual([undefined]);
    expect(await events()).toEqual(SHARP);
  });

  it("п.1 дві відправки впали - спливне вікно зі 103, тоді третя спроба; таймер і позначка є", async () => {
    const { calls, rest } = spyRest();
    expect((await red(data, { fetch: failing(2), rest })).status).toBe(200);
    expect(answers()).toMatchObject([{ text: ALERT, show_alert: true }]); // рівно одна відповідь на натискання
    expect(e2()).toHaveLength(1);
    expect(other()).toEqual([]);
    expect(await events()).toEqual(SHARP);
    expect(calls).toEqual(["cancel"]);
  });

  it("п.1 текст не дійшов зовсім - вікно є, 200, позначка й таймер є, «щось пішло не так» немає", async () => {
    const { calls, rest } = spyRest();
    const sent: string[] = [];
    const f = failing(99);
    const r = await red(data, { rest, fetch: (async (i: RequestInfo | URL, init?: RequestInit) => { if (method(i) === "sendMessage") sent.push((JSON.parse(String(init!.body)) as { text: string }).text); return f(i, init); }) as typeof fetch });
    expect(r.status).toBe(200);
    expect(sent).toEqual([E2, E2, E2]);
    expect(answers()).toMatchObject([{ text: ALERT, show_alert: true }]);
    expect(await events()).toEqual(SHARP);
    expect(calls).toEqual(["cancel"]);
  });

  it("п.1 не дійшло нічого - 500; повтор доставки шле Е2, але знятої 🛑 не повертає", async () => {
    const tried: string[] = [];
    const f = failing(99, 99);
    const r = await red(data, { id: 777, fetch: (async (i: RequestInfo | URL, init?: RequestInit) => { if (method(i) === "sendMessage") tried.push((JSON.parse(String(init!.body)) as { text: string }).text); return f(i, init); }) as typeof fetch });
    expect(r.status).toBe(500);
    expect(tried).toEqual([E2, E2, E2]); // «Щось пішло не так» навіть не пробували
    expect(tg.calls.filter((c) => c.method !== "editMessageReplyMarkup")).toEqual([]);
    expect(await events()).toEqual(SHARP);
    await bot.tap(data.replace("e:r:", "e:u:"));
    expect(await events()).toEqual([]);
    expect((await red(data, { id: 777 })).status).toBe(200);
    expect(e2()).toHaveLength(1);
    expect(await events()).toEqual([]);
  });

  it("п.1 429: чекаємо стільки, скільки просять; забагато - не чекаємо, а показуємо вікно", async () => {
    let t = Date.now();
    await red(data, { fetch: failing(1, 0, status(429, 1)) });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1000);
    expect(e2()).toHaveLength(1);
    t = Date.now();
    await red(data, { fetch: failing(99, 0, status(429, 60)) });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(answers().at(-1)).toMatchObject({ text: ALERT, show_alert: true });
  });

  it("п.1 бота заблоковано - одна спроба, без нескінченних повторів", async () => {
    let n = 0;
    expect((await red(data, { fetch: failing(99, 99, () => { n++; return status(403)(); }) })).status).toBe(200);
    expect(n).toBeLessThanOrEqual(2); // текст і звичайна відповідь на натискання
    expect(await events()).toEqual(SHARP);
  });

  it("п.1 відправка зависла - за 5 с друга спроба; позначка не чекає", async () => {
    const p = red(data, { fetch: failing(1, 0, () => new Promise<Response>(() => undefined)) });
    await vi.waitFor(async () => expect(await events()).toEqual(SHARP), { timeout: 3000 });
    expect(e2()).toEqual([]);
    await p;
    expect(e2()).toHaveLength(1);
  }, 15_000);

  it("вікно: до 200 символів, без тегів, зі 103", () => {
    expect([...ALERT].length).toBeLessThanOrEqual(200);
    expect(ALERT).not.toMatch(/[<>&]/);
  });

  it("холодний ізолят: без getMe, одразу Е2", async () => {
    await red(data, { cold: true });
    expect(tg.calls[0]).toMatchObject({ method: "sendMessage", payload: { text: E2 } });
    expect(tg.calls.some((c) => c.method === "getMe")).toBe(false);
  });

  it("п.5 [Помилково] одразу, поки відповідь на натискання ще висить: позначку знято назавжди", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const p = red(data, { fetch: (async (i: RequestInfo | URL, init?: RequestInit) => { if (/answer|Markup/.test(method(i))) await gate; return tg.fetch(i, init); }) as typeof fetch });
    await vi.waitFor(async () => expect([e2().length, await events()]).toEqual([1, SHARP]));
    await bot.tap(data.replace("e:r:", "e:u:"));
    open();
    await p;
    expect(await events()).toEqual([]);
    expect(bot.view().text).toContain("Підхід 2/3");
  });

  it("п.6 доступу вже немає, база жива - Е2 є; у базу чужого не пишемо", async () => {
    const before = await all("SELECT update_id FROM processed_updates ORDER BY update_id");
    expect((await red(data, { from: STRANGER })).status).toBe(200);
    expect(e2()).toHaveLength(1);
    expect(await all("SELECT update_id FROM processed_updates ORDER BY update_id")).toEqual(before);
    expect(await all("SELECT id FROM users")).toEqual([{ id: OWNER }]);
    expect(await events()).toEqual([]);
  });

  /** База, що відповідає на все через `ms`. */
  const slow = (ms: number): Env => ({
    ...env,
    DB: new Proxy(env.DB, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k !== "prepare") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
          new Proxy(s, {
            get(a, b) {
              const x = Reflect.get(a, b) as (...z: unknown[]) => unknown;
              if (b === "bind") return (...z: unknown[]) => wrap(a.bind(...z));
              return typeof x === "function" ? async (...z: unknown[]) => (await new Promise((r) => setTimeout(r, ms)), x.apply(a, z)) : x;
            },
          });
        return (q: string) => wrap(t.prepare(q));
      },
    }),
  });

  it.each([["e:r:", "sendMessage", E2], ["e:o:", "editMessageText", E1]])("п.8 база відповідає по 600 мс: %s приходить одразу", async (a, m, text) => {
    const t = Date.now();
    const p = red(data.replace("e:r:", a), { env: slow(600) });
    await vi.waitFor(() => expect(tg.calls.some((c) => c.method === m && c.payload.text === text)).toBe(true), { timeout: 500 });
    expect(Date.now() - t).toBeLessThan(500);
    await p;
    expect(await events()).toEqual(a === "e:r:" ? SHARP : []);
  }, 20_000);

  it("п.7 Е1: Telegram не приймає - вікно зі 103; таймер знято", async () => {
    const { calls, rest } = spyRest();
    expect((await red(data.replace("e:r:", "e:o:"), { fetch: failing(99), rest })).status).toBe(200);
    expect(answers()).toMatchObject([{ text: ALERT, show_alert: true }]);
    expect(calls).toEqual(["cancel"]);
  });

  it("п.12 стара 🛑 вправи A, а людина вже на B з підходом: позначка на B", async () => {
    await bot.tap(data.replace("e:r:", "e:u:")); // екран
    for (let i = 0; i < 3; i++) await bot.press("✅");
    expect(bot.view().text).toContain("Жим лежачи");
    await red(data);
    expect(await events()).toEqual([{ e: 2, level: "sharp", n: 1 }]);
  });

  it("п.11 стара 🛑, коли все зроблено: кнопки є й після /trening, повтору дня не обіцяємо, оцінки не просимо - далі день B", async () => {
    await bot.tap(data.replace("e:r:", "e:u:"));
    await bot.finish();
    await bot.tap(data);
    await bot.say("/trening");
    expect(bot.view().text).toBe(E2);
    await bot.press("🏁");
    // Найменша вага: легше нікуди, тож «щоб почати легше» не обіцяємо (R-8, Д4).
    expect(bot.view().text).toBe(E3_SHARP.replace(" Цей день повториться наступного разу.", "").replace(", щоб почати легше", ""));
    bot.now += DAY; // тієї ж доби тренування не починається (R-8, В1)
    await bot.say("/trening");
    expect(bot.view().text).not.toContain("оцінка");
    expect((await all<{ code: string }>("SELECT d.code FROM workouts w JOIN program_days d ON d.id = w.program_day_id ORDER BY w.id")).map((r) => r.code)).toEqual(["A", "B"]);
  });

  it("m1, m10 відпочинок, поставлений уже після Е1, гасять і 🛑, і [🏁]", async () => {
    const { calls, rest } = spyRest();
    await red(data, { rest });
    expect(calls).toEqual(["cancel"]);
    await red(data.replace("e:r:", "e:z:"), { rest });
    expect(calls).toEqual(["cancel", "cancel"]);
  });

  it("тренування закрите - Е2 є, його порожні кнопки прибрано, події немає", async () => {
    await run("UPDATE workouts SET status = 'abandoned', finished_at = 1");
    await red(data);
    expect(e2()).toHaveLength(1);
    expect(await events()).toEqual([]);
    expect(tg.calls.filter((c) => c.method === "editMessageReplyMarkup").map((c) => c.payload.message_id)).toEqual([7, 1]);
  });

  it.each(["e:r:999:1:1:1:8:600", "e:r:", "e:r:1:2", "e:r:абв"])("стара чи бита кнопка «%s» - Е2 є, події немає", async (d) => {
    await red(d);
    expect(e2()).toHaveLength(1);
    expect(await events()).toEqual([]);
  });

  it("чуже тренування: текст є, чужого не чіпаємо", async () => {
    await repo.upsertUser(222, "Інша", 0);
    await red(data, { from: 222 });
    expect(e2()).toHaveLength(1);
    expect(await events()).toEqual([]);
    expect((await workouts())[0]!.status).toBe("active");
    for (const a of ["o", "m", "x", "f", "z", "u"]) await red(data.replace("e:r:", `e:${a}:`), { from: 222 });
    expect(await events()).toEqual([]);
    expect((await workouts())[0]!.status).toBe("active");
  });

  it.each([["уся", () => true], ["після дедупу", (q: string) => !/processed_updates/.test(q)]] as [string, (q: string) => boolean][])("п.7 Е1 приходить, коли база лежить: %s", async (_n, bad) => {
    expect((await red(data.replace("e:r:", "e:o:"), { env: broken(bad) })).status).toBe(200);
    expect(tg.calls.filter((c) => c.method === "editMessageText").map((c) => c.payload.text)).toEqual([E1]);
  });

  /** Запит, що підпадає під `match`, і таймер висять, доки не відпустять. */
  const hung = (match: (q: string) => boolean, batch = false) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rest: RestTimerPort = { arm: async () => undefined, cancel: () => gate, screen: async () => undefined };
    const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(s, {
        get(a, b) {
          const x = Reflect.get(a, b) as (...z: unknown[]) => unknown;
          if (b === "bind") return (...z: unknown[]) => wrap(a.bind(...z));
          return typeof x === "function" ? async (...z: unknown[]) => (await gate, x.apply(a, z)) : x;
        },
      });
    const db = new Proxy(env.DB, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === "prepare") return (q: string) => (match(q) ? wrap(t.prepare(q)) : t.prepare(q));
        // Позначка пишеться пакетом, повз окремі виклики запиту.
        if (k === "batch" && batch) return async (s: D1PreparedStatement[]) => (await gate, t.batch(s));
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    return { env: { ...env, DB: db } as Env, rest, release };
  };

  it.each([["e:r:", "sendMessage", E2, /(?!)/, true], ["e:o:", "editMessageText", E1, /from "workouts"/i, false]] as const)("а: %s - таймер і база висять: вебхук відповідає за кілька секунд, решта доробляється у waitUntil", async (a, m, text, match, batch) => {
    const h = hung((q) => match.test(q), batch);
    const bg: Promise<unknown>[] = [];
    let done: Response | undefined;
    const p = red(data.replace("e:r:", a), { env: h.env, rest: h.rest, bg }).then((r) => (done = r));
    await vi.waitFor(() => expect(done?.status).toBe(200), { timeout: 6000 });
    expect(tg.calls.filter((c) => c.method === m && c.payload.text === text)).toHaveLength(1);
    expect(await events()).toEqual([]);
    // Недороблене тримає waitUntil: доки таймер і база висять, його проміси не завершені.
    let settled = false;
    void Promise.all(bg).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    h.release();
    await p;
    await Promise.all(bg);
    expect(await events()).toEqual(a === "e:r:" ? SHARP : []);
  }, 20_000);

  it("б: повтор доставки [🩹 Болить] не гасить відпочинку й очікування ваги і не малює Е1 поверх", async () => {
    const { calls, rest } = spyRest();
    const o = data.replace("e:r:", "e:o:");
    await red(o, { id: 555, rest });
    expect(calls).toEqual(["cancel"]);
    // Людина пішла далі: чекає вагу текстом.
    await run("UPDATE workouts SET await_input = 'weight'");
    tg = fakeTelegram();
    expect((await red(o, { id: 555, rest })).status).toBe(200);
    expect(calls).toEqual(["cancel"]);
    expect(tg.calls.map((c) => c.method)).toEqual(["answerCallbackQuery"]);
    expect((await workouts())[0]!.await_input).toBe("weight");
  });

  it("б: Е1 не дійшов зовсім - 500, і повтор доставки таки малює його", async () => {
    const o = data.replace("e:r:", "e:o:");
    expect((await red(o, { id: 556, fetch: failing(99, 99) })).status).toBe(500);
    tg = fakeTelegram();
    expect((await red(o, { id: 556 })).status).toBe(200);
    expect(tg.calls.filter((c) => c.method === "editMessageText").map((c) => c.payload.text)).toEqual([E1]);
  });

  it("в: 429 двічі - вікно зі 103 одразу після другої відмови, а пауза після вікна", async () => {
    const log: [string, number][] = [];
    const f = failing(99, 0, status(429, 1));
    await red(data, { fetch: (async (i: RequestInfo | URL, init?: RequestInit) => { log.push([method(i), Date.now()]); return f(i, init); }) as typeof fetch });
    const sends = log.filter((x) => x[0] === "sendMessage").map((x) => x[1]);
    const alertAt = log.find((x) => x[0] === "answerCallbackQuery")![1];
    expect(alertAt - sends[1]!).toBeLessThan(500);
    expect(sends[2]! - alertAt).toBeGreaterThanOrEqual(900);
  }, 15_000);

  it("г: завислу спробу Е1 обривають сигналом", async () => {
    let signal: AbortSignal | undefined;
    let first = true;
    await red(data.replace("e:r:", "e:o:"), {
      fetch: (async (i: RequestInfo | URL, init?: RequestInit) => {
        if (method(i) === "editMessageText" && first) {
          first = false;
          signal = init!.signal!;
          return new Promise<Response>(() => undefined);
        }
        return tg.fetch(i, init);
      }) as typeof fetch,
    });
    expect(signal?.aborted).toBe(true);
    expect(tg.calls.filter((c) => c.method === "editMessageText").map((c) => c.payload.text)).toEqual([E1]);
  }, 15_000);

  it("д: бот без getMe не лягає в кеш - наступна кнопка питає getMe", async () => {
    vi.resetModules();
    const app = await import("../src/app");
    let asked = 0;
    const f = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (method(i) !== "getMe") return tg.fetch(i, init);
      asked++;
      return new Response(JSON.stringify({ ok: true, result: botInfo }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const send = (d: string) => {
      const update = { update_id: id++, callback_query: { id: "cb", from: { id: OWNER, is_bot: false, first_name: "Денис" }, chat_instance: "ci", data: d, message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "Денис" }, text: "екран" } } } as Update;
      return app.handleRequest(webhookRequest(update), env, app.telegramHandler(env, { fetch: f }), undefined, { fetch: f });
    };
    await send(data);
    expect(asked).toBe(0);
    await send(data.replace("e:r:", "e:m:"));
    expect(asked).toBe(1);
  });

  it("у журналі немає ні рівня, ні вправи, ні слова про біль у людини", async () => {
    await red(data, { env: broken((q) => /INSERT INTO pain_events/.test(q)) });
    expect(warn.mock.calls).toEqual([["pain_step_failed", { step: "record", error: "Error" }]]);
  });
});

describe("P8.2.8–P8.2.14 легше", () => {
  it("P8.2.8 присідання → жим ногами чи гоблет: знімок змінено, позначка на присіданнях, підхід пишеться, програма ціла", async () => {
    const program = await all("SELECT * FROM program_exercises ORDER BY id");
    await strong();
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe(e5("Присідання зі штангою"));
    expect(labels()).toEqual(["🔁 Жим ногами", "🔁 Гоблет-присідання", "🪶 Легша вага: 40 кг", "⏭ Закінчити вправу", "🏁 Завершити", "↩️ Назад"]);
    expect(await events()).toEqual([]);
    const softer = bot.dataOf("🔁 Жим ногами");
    await bot.tap(softer);
    expect(bot.answer()).toBe("Гаразд, робимо мʼякшу");
    expect(await events()).toEqual([{ e: 1, level: "mild", n: 0 }]);
    expect(await all("SELECT exercise_id AS e, fresh FROM workout_slots WHERE program_exercise_id = 1")).toEqual([{ e: 7, fresh: 0 }]);
    expect(bot.view().text).toContain("Жим ногами");
    expect(bot.view().text).toContain("\n🩹 Теж навантажує коліна. Неприємно - пропусти.");
    const screen = bot.view();
    await bot.tap(softer); // повтор
    expect(bot.answer()).toBe("Кнопка застаріла");
    await bot.say("/trening");
    expect(bot.view()).toEqual(screen);
    await bot.press("🔁 Замінити"); // у чинному меню замін вправи, що боліла, теж немає
    expect(labels()).toEqual(["Гоблет-присідання", "↩️ Назад"]);
    await bot.press("↩️ Назад");
    await bot.press("✅");
    expect(await all("SELECT exercise_id AS e, skipped FROM workout_sets")).toEqual([{ e: 7, skipped: 0 }]);
    expect(await all("SELECT * FROM program_exercises ORDER BY id")).toEqual(program);
  });

  it("P8.2.8 навантаження NULL у каталозі - невідоме, а не жодного: така вправа мʼякшою не вважається", async () => {
    await run("UPDATE exercises SET stress = NULL WHERE id = 7");
    await run("UPDATE exercises SET stress = '' WHERE id = 11");
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(labels().filter((l) => l.startsWith("🔁"))).toEqual(["🔁 Гоблет-присідання"]);
  });

  it("P8.2.8 після мʼякшої - звичайна заміна на іншу теж записується", async () => {
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("🔁 Жим ногами");
    await bot.press("🔁 Замінити");
    await bot.press("Гоблет-присідання");
    await bot.press("✅");
    expect((await setRows()).map((r) => r.e)).toEqual([11]);
  });

  it.each([["limits = 'knee'"], ["place = 'home', limits = 'back'"]])("P8.2.9 профіль %s - недозволених мʼякших немає", async (set) => {
    await repo.upsertProfile(OWNER, { place: "gym", limits: "" }, T0);
    await run(`UPDATE user_profiles SET ${set}`);
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    const offered = labels().filter((l) => l.startsWith("🔁")).map((l) => l.slice(3));
    expect(offered).toEqual(set.includes("knee") ? [] : ["Гоблет-присідання"]);
    // Обмеження додали, поки екран був відкритий.
    if (offered.length) {
      const old = bot.dataOf("🔁 Гоблет");
      await run("UPDATE user_profiles SET limits = 'knee'");
      await bot.tap(old);
      expect(bot.answer()).toBe("Кнопка застаріла");
      expect(await events()).toEqual([]);
    }
  });

  it("P8.2.10 жим лежачи: мʼякшої немає - кажемо прямо, є [🪶] і [⏭]", async () => {
    await strong();
    await bot.start();
    await bot.press("⏭");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe(e5("Жим лежачи", NO_SOFTER));
    expect(labels()).toEqual(["🪶 Легша вага: 40 кг", "⏭ Закінчити вправу", "🏁 Завершити", "↩️ Назад"]);
  });

  it("P8.2.11 після двох підходів: 50 → 40 → 40; записане не змінено; удруге - лише закінчити", async () => {
    await strong();
    await bot.start();
    await bot.press("✅");
    await bot.press("✅");
    const before = await setRows();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe(e5("Присідання зі штангою")); // заміни після підходу не обіцяємо й не згадуємо
    expect(labels()).toEqual(["🪶 Легша вага: 40 кг", "⏭ Закінчити вправу", "🏁 Завершити", "↩️ Назад"]);
    await bot.press("🪶");
    expect(bot.answer()).toBe("Гаразд, легше. Знову болить - закінчуй");
    expect(bot.view().text).toContain("Підхід 3/3 · ціль <b>40 кг × 6</b>");
    await bot.say("/trening");
    expect(bot.view().text).toContain("ціль <b>40 кг × 6</b>");
    expect(await setRows()).toEqual(before);
    await run("UPDATE workout_slots SET sets = 4, plan_sets = 4 WHERE program_exercise_id = 1");
    await bot.press("✅");
    expect(bot.view().text).toContain("Підхід 4/4 · ціль <b>40 кг × 6</b>");
    expect((await setRows()).map((r) => r.kg)).toEqual([50, 50, 40]);
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe("🩹 Уже полегшили, а неприємно досі. Краще закінчити цю вправу.");
    expect(labels()).toEqual(["⏭ Закінчити вправу", "🏁 Завершити", "↩️ Назад"]);
  });

  it("P8.2.11 [🪶] до першого підходу; на обраній заміні - закріплює саме її", async () => {
    await strong();
    await repo.setStartWeight(OWNER, 7, 100, 8, T0);
    await bot.start();
    await bot.press("🔁 Замінити");
    await bot.press("Жим ногами");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(labels()).toContain("🪶 Легша вага: 80 кг");
    await bot.press("🪶");
    await bot.say("/trening");
    expect(bot.view().text).toContain("Жим ногами");
    expect(bot.view().text).toContain("ціль <b>80 кг");
    expect(await events()).toEqual([{ e: 7, level: "mild", n: 0 }]);
    await bot.press("✅");
    expect(bot.view().text).toContain("Підхід 2/3 · ціль <b>80 кг");
  });

  const goal = (): string => bot.view().text.match(/ціль <b>(.+?) кг/)![1]!;
  it.each([0, 1])("п.3 після %i підходів поставлено 30, [🪶] дає 20: жоден екран сам не показує більше", async (done) => {
    await strong();
    await bot.start();
    for (let i = 0; i < done; i++) await bot.press("✅");
    await bot.press("⚖️ Вага");
    await bot.say("30");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(labels()).toContain("🪶 Легша вага: 20 кг");
    await bot.press("🪶");
    expect(goal()).toBe("20");
    await bot.say("/trening");
    expect(goal()).toBe("20");
    await bot.press("⚖️ Вага");
    await bot.press("↩️ Скасувати");
    expect(goal()).toBe("20");
    await bot.press("Техніка");
    expect(goal()).toBe("20");
    // Змінила сама людина - її вага й лишається.
    await bot.press("⚖️ Вага");
    await bot.say("25");
    await bot.press("✅");
    expect(goal()).toBe("25");
    await bot.say("/trening");
    expect(goal()).toBe("25");
  });

  it("m6 [🪶] лишає обрані повтори", async () => {
    await strong();
    await bot.start();
    await bot.press("+1");
    await bot.press("+1");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("🪶");
    expect(bot.view().text).toContain("ціль <b>40 кг × 8</b>");
    expect(bot.view().text).not.toContain("Теж навантажує"); // m4: про саму вправу, що боліла, «теж» не кажемо
  });

  it("m11 🛑 на обраній заміні без підходів - позначка на заміні", async () => {
    await bot.start();
    await bot.press("🔁 Замінити");
    await bot.press("Жим ногами");
    await hurts();
    await bot.press("🛑");
    expect(await events()).toEqual([{ e: 7, level: "sharp", n: 0 }]);
  });

  it("п.9 легше нікуди: ні ваги, ні мʼякшої - «можна легше» не кажемо", async () => {
    await run("UPDATE program_exercises SET exercise_id = 13 WHERE id = 1");
    await bot.start();
    await bot.press("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe(`🩹 «Підтягування»: через біль не продовжуй. Краще закінчити цю вправу.\n${KEPT}`);
    expect(labels()).toEqual(["⏭ Закінчити вправу", "🏁 Завершити", "↩️ Назад"]);
  });

  it("P8.2.12 найменша вага - [🪶] немає; вправа без ваги - теж", async () => {
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(labels().some((l) => l.startsWith("🪶"))).toBe(false);
    await run("UPDATE program_exercises SET exercise_id = 13 WHERE id = 3");
    await run("UPDATE workout_slots SET exercise_id = 13 WHERE program_exercise_id = 3");
    await bot.press("⏭");
    await bot.press("⏭");
    expect(bot.view().text).toContain("Підтягування");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    if (bot.view().text === E4) await bot.press("Підтягування");
    expect(labels().some((l) => l.startsWith("🪶"))).toBe(false);
  });

  it("P8.2.13 [⏭ Закінчити]: решта - чинним пропуском; далі вправа зі спільним навантаженням попереджає", async () => {
    await strong();
    await bot.start();
    await bot.press("⏭");
    await bot.press("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("⏭ Закінчити");
    expect(bot.answer()).toBe("Гаразд, ця вправа на сьогодні все");
    expect((await setRows()).filter((r) => r.e === 2)).toEqual([
      { e: 2, n: 1, kg: 50, reps: 6, skipped: 0 },
      { e: 2, n: 2, kg: null, reps: null, skipped: 1 },
      { e: 2, n: 3, kg: null, reps: null, skipped: 1 },
    ]);
    expect(await events()).toEqual([{ e: 2, level: "mild", n: 1 }]);
    expect(bot.view().text).toContain("Тяга верхнього блока");
    await bot.press("⏭");
    expect(bot.view().text).toContain("Жим гантелей сидячи");
    expect(bot.view().text).toContain("🩹 Теж навантажує плечі. Неприємно - пропусти.");
    await bot.press("⏭");
    expect(bot.view().text).not.toContain("🩹");
    await bot.press("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("⏭ Закінчити");
    expect(bot.view().text).toContain("Наскільки було важко?");
  });

  it("«навантажує спину» - знахідний відмінок", async () => {
    await run("UPDATE exercises SET stress = 'back' WHERE id = 2");
    await bot.start();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("⏭ Закінчити");
    expect(bot.view().text).toContain("🩹 Теж навантажує спину. Неприємно - пропусти.");
  });

  it("P8.2.14 Е4: зроблена A, екран B без підходів - подія на A, B без змін", async () => {
    await strong();
    await bot.start();
    for (let i = 0; i < 3; i++) await bot.press("✅");
    await bot.press("+1");
    const b = bot.view();
    await hurts();
    await bot.press("🩹 Дискомфорт");
    expect(bot.view().text).toBe(E4);
    expect(labels()).toEqual(["Присідання зі штангою", "Жим лежачи", "↩️ Назад"]);
    await bot.press("Присідання");
    expect(await events()).toEqual([{ e: 1, level: "mild", n: 3 }]);
    expect(bot.view()).toEqual({ ...b, text: `${b.text}\n🩹 Записав. Наступного разу «Присідання зі штангою» почнемо легше.` });
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("Жим лежачи");
    expect(bot.view().text).toBe(e5("Жим лежачи", NO_SOFTER));
  });

  it("P8.2.14 🛑 у тому ж стані - подія на A", async () => {
    await bot.start();
    for (let i = 0; i < 3; i++) await bot.press("✅");
    await hurts();
    await bot.press("🛑");
    expect(await events()).toEqual([{ e: 1, level: "sharp", n: 3 }]);
  });

  it("[🏁] з дискомфорту: позначка mild, Е3 окремо, тренування закрито", async () => {
    await strong();
    await bot.start();
    await bot.press("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("🏁");
    expect(bot.view().text).toBe(E3);
    expect(await events()).toEqual([{ e: 1, level: "mild", n: 1 }]);
    expect((await workouts())[0]!.status).toBe("abandoned");
  });

  it("Г3 підхід записано, а Е5 ще відкрито: [🔁], [🪶], [⏭] - «застаріла», подій немає", async () => {
    await strong();
    await bot.start();
    const record = bot.dataOf("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    const old = bot.view().buttons.filter((b) => /^e:[vlx]/.test(b.callback_data!)).map((b) => b.callback_data!);
    expect(old).toHaveLength(4);
    await bot.tap(record);
    for (const d of old) {
      await bot.tap(d);
      expect(bot.answer(), d).toBe("Кнопка застаріла");
    }
    expect(await events()).toEqual([]);
    const w = (await workouts())[0]!;
    // Та сама гонка вже в базі: підхід ліг між читанням і записом.
    expect(await repo.recordPain(OWNER, w.id, { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null }, bot.now, { id: 1, to: 7 })).toBe(false);
    expect(await events()).toEqual([]);
    await repo.stopWorkout(OWNER, w.id, bot.now);
    const n = (await setRows()).length;
    await bot.tap(record.replace(/^s:(\d+):1:1:1:/, "s:$1:1:1:2:")); // Г4
    expect((await setRows()).length).toBe(n);
  });
});

describe("сесія з болем поза прогресією", () => {
  const top = { reps: (_t: number, max: number) => max };

  it("P8.2.17 біль 6 разів поспіль: вага не росте й не падає нижче 80 %; без болю сусідня росте", async () => {
    await strong();
    await doneA();
    expect((await nextA(2)).weightKg).toBe(50);
    for (let i = 0; i < 6; i++) {
      await doneA({ ...top, pain: 2 });
      const p = await nextA(2);
      expect([p.weightKg, p.targetReps]).toEqual([40, 6]);
    }
    expect((await nextA(1)).weightKg).toBeGreaterThan(50); // сусідня вправа того ж дня росте
    for (let i = 0; i < 6; i++) await doneA({ pain: 2, reps: () => 1 });
    expect([(await nextA(2)).weightKg, (await nextA(2)).targetReps]).toEqual([40, 6]);
  });

  it("P8.2.17 усі сесії з болем: P - вага, узята в першій; наступні щоразу 80 % від неї, а не від попередньої", async () => {
    await strong();
    await doneA({ ...top, pain: 2 });
    for (let i = 0; i < 6; i++) {
      const p = await nextA(2);
      expect([p.weightKg, p.targetReps]).toEqual([40, 6]);
      await doneA({ pain: 2, reps: () => 7 });
    }
  });

  it("P8.2.17 біль посеред вправи з легшою вагою: P - вага до болю, не та, на яку полегшили", async () => {
    await strong();
    const day = (await repo.getProgramDay(OWNER, "A"))!;
    const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
    const s = day.slots[1]!;
    for (const [n, kg] of [[1, 50], [2, 40], [3, 40]] as const)
      await repo.upsertSet(OWNER, { workoutId: w.id, programExerciseId: s.id, exerciseId: 2, setNo: n, weightKg: kg, reps: 8, prescribedWeightKg: 50, prescribedReps: 8, skipped: false });
    await repo.recordPain(OWNER, w.id, { exerciseId: 2, level: "mild", setsDone: 1, lighterKg: 40 }, bot.now);
    await repo.finishWorkout(OWNER, w.id, 3, bot.now);
    bot.now += 3 * DAY;
    expect((await nextA(2)).weightKg).toBe(40);
  });

  it("пояснення «минулого разу вийшли всі повтори» чи «було коротко» після болю немає, сам рядок «Минулого разу» є", async () => {
    await strong();
    await doneA(top);
    await doneA({ pain: 1, reps: () => 6, kg: (e, t) => (e === 1 ? 50 : t) }); // призначено 55, через біль узято 50
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    await bot.say("/trening");
    const lines = bot.view().text.split("\n");
    expect(lines[2]).toContain("40 кг × 6");
    expect(lines[3]).toMatch(/^<i>Минулого разу: 50 × 6, 6, 6<\/i>$/);
    expect(lines[4]).toBe("🩹 Минулого разу тут було неприємно, починаємо легше. Заболить - зупинись.");
    expect(bot.view().text).not.toMatch(/вийшли всі|коротко|Вага та сама/);
  });

  it("m5 біль, а тоді перерва: чому легше - пояснюємо перервою", async () => {
    await strong();
    await doneA();
    await doneA({ pain: 1 });
    bot.now += 30 * DAY;
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    await bot.say("/trening");
    expect(bot.view().text).toContain("Після перерви йдемо легше, поступово повертаємось до 50 кг");
    const s = (await repo.getProgramDay(OWNER, "A"))!.slots[0]!;
    expect((await prescribeSlot(repo, OWNER, s.exercise, s, bot.now, true)).reason).toBe("return");
  });

  it("m8, m9 новизна: сесія з болем випадає лише в тієї вправи, що боліла", async () => {
    // Третя - на звичній вазі: на легшій вона була б перевірною й теж не рахувалась.
    const ids = [await doneA(), await doneA({ pain: 2 }), await doneA({ kg: (e, t) => (e === 2 ? 50 : t) })];
    const sessions = (await repo.getNoveltyState(OWNER))!.sessions as unknown as ReadonlyMap<number, readonly { workoutId: number }[]>;
    expect(sessions.get(2)!.map((s) => s.workoutId)).toEqual([ids[0], ids[2]]);
    expect(sessions.get(1)!.map((s) => s.workoutId)).toEqual(ids);
  });

  it("m7 пізня оцінка тренування з болем: ні ±1 підходу, ні картки; без болю - підхід додали б", async () => {
    const late = async (pain: boolean): Promise<unknown[]> => {
      await bot.fresh();
      await repo.setNovelty(OWNER, "some", T0);
      await repo.upsertProfile(OWNER, { place: "gym", limits: "", level: "adv", sessionMin: 90 }, T0);
      for (let i = 0; i < 4; i++) await doneA({ reps: (t) => t, effort: 2 });
      const day = (await repo.getProgramDay(OWNER, "A"))!;
      const { workout: w } = (await repo.startWorkout(OWNER, day.id, bot.now))!;
      const before = await all("SELECT id, sets FROM program_exercises ORDER BY id");
      await bot.say("/trening");
      if (pain) await repo.recordPain(OWNER, w.id, { exerciseId: 5, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
      await bot.finish();
      bot.now += 5 * 3_600_000;
      await bot.say("/trening");
      await bot.tap(`f:${w.id}:2`);
      expect((await workouts()).at(-1)!.status).toBe("done");
      const after = await all("SELECT id, sets FROM program_exercises ORDER BY id");
      return after.filter((r, i) => JSON.stringify(r) !== JSON.stringify(before[i]));
    };
    expect(await late(false)).toHaveLength(1);
    expect(await late(true)).toEqual([]);
  });

  it("P8.2.18 тренування з болем і «важко» - не в серії; ±1 підходу, карток і виклику немає", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await run("UPDATE users SET novelty_offered_at = 1");
    await doneA({ effort: 5, pain: 2 });
    await doneA({ effort: 5 });
    expect((await repo.getNoveltyState(OWNER))!.recent.map((r) => r.shortened)).toEqual([true, false]);
    const program = await all("SELECT id, sets FROM program_exercises ORDER BY id");
    for (let i = 0; i < 8; i++) await doneA({ ...top, effort: 2 });
    // Відкрите тренування через бота: дійти до оцінки з позначкою.
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    const w = (await workouts()).at(-1)!;
    await repo.recordPain(OWNER, w.id, { exerciseId: 5, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await bot.say("/trening");
    await bot.finish();
    const from = bot.tg.calls.length;
    await bot.tap(`f:${w.id}:5`);
    expect(bot.tg.calls.slice(from).filter((c) => c.method === "sendMessage")).toEqual([]);
    expect(bot.view().text).not.toContain("➕");
    expect(await all("SELECT id, sets FROM program_exercises ORDER BY id")).toEqual(program);
    expect(await all("SELECT * FROM novelty_offers")).toEqual([]);
    expect(await all("SELECT * FROM challenges")).toEqual([]);
  });

  it("контроль до P8.2.18: те саме без позначки - бот щось пропонує", async () => {
    await repo.setNovelty(OWNER, "some", T0);
    await run("UPDATE users SET novelty_offered_at = 1");
    for (let i = 0; i < 10; i++) await doneA({ ...top, effort: 2 });
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    await bot.say("/trening");
    await bot.finish();
    const from = bot.tg.calls.length;
    await bot.tap(`f:${(await workouts()).at(-1)!.id}:2`);
    expect(bot.tg.calls.slice(from).filter((c) => c.method === "sendMessage").length + (bot.view().text.includes("➕") ? 1 : 0)).toBeGreaterThan(0);
  });

  it("перша пропозиція новизни після тренування з болем не йде й не згорає", async () => {
    for (let i = 0; i < 8; i++) await doneA();
    await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now);
    const w = (await workouts()).at(-1)!;
    await repo.recordPain(OWNER, w.id, { exerciseId: 5, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await bot.say("/trening");
    await bot.finish();
    await bot.tap(`f:${w.id}:3`);
    expect(texts().join()).not.toContain("Додати трохи новизни");
    expect(await all("SELECT novelty_offered_at AS at FROM users")).toEqual([{ at: null }]);
  });
});

describe("дані й приватність", () => {
  it("P8.2.22 крон стирає старше за 60 днів, рівно 60 - ще ні; у всіх користувачів", async () => {
    await repo.upsertUser(222, "Інша", 0);
    const w = await doneA();
    const day = (await all<{ id: number }>("SELECT id FROM program_days LIMIT 1"))[0]!.id;
    const w2 = (await run("INSERT INTO workouts (user_id, program_day_id, status, started_at, finished_at) VALUES (222, ?, 'abandoned', 1, 2)", day)).meta.last_row_id;
    const add = (user: number, workout: number, e: number, at: number) => run("INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) VALUES (?, ?, ?, 'mild', 0, ?)", user, workout, e, at);
    const now = T0 + 100 * DAY;
    await add(OWNER, w, 1, now - 60 * DAY - 1);
    await add(OWNER, w, 2, now - 60 * DAY);
    await add(222, w2, 3, now - 60 * DAY - 1);
    const c = await runCron(env, now, { fetch: fakeTelegram().fetch });
    expect(c.errors).toBe(0);
    expect((await events()).map((e) => e.e)).toEqual([2]);
  });

  it("збій стирання не зупиняє крону й видно в лічильнику помилок", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = { ...repo, purgePain: async () => { throw new Error("x"); } } as unknown as typeof repo;
    const c = await runCron(env, bot.now, { repo: r, fetch: fakeTelegram().fetch });
    expect(c.errors).toBe(1);
    expect(error.mock.calls).toEqual([["cron pain purge failed", { error: "Error" }]]);
  });

  it("чужі позначки не читаються, не пишуться й не стираються", async () => {
    await bot.start();
    const w = (await workouts())[0]!.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
    expect(await repo.getWorkoutPain(222, w)).toEqual([]);
    await repo.recordPain(222, w, { exerciseId: 2, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.forgetSharpPain(222, w);
    expect(await repo.purgePain(222, bot.now + DAY)).toBe(0);
    expect(await repo.stopWorkout(222, w, bot.now)).toBe(false);
    expect(await events()).toEqual([{ e: 1, level: "sharp", n: 0 }]);
    expect((await workouts())[0]!.status).toBe("active");
  });

  it("закрите тренування позначки не приймає", async () => {
    const w = await doneA();
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    expect(await events()).toEqual([]);
  });

  it("ШІ: відповіді всіх інструментів з позначкою не містять її слідів", async () => {
    await strong();
    await doneA();
    await doneA({ pain: 2, level: "sharp" });
    const ctx = { repo, userId: OWNER, tz: "Europe/Kyiv", now: bot.now };
    const out: string[] = [];
    for (const [name, input] of [["get_exercise_history", { exercise_id: 2 }], ["get_recent_workouts", { n: 8 }], ["get_program", {}], ["get_weight_trend", {}], ["get_today_food", {}]] as const) out.push((await runTool(ctx, name, input)).content);
    expect(out.join("\n")).not.toMatch(/pain|hurt|sharp|mild|бол[іи]|дискомфорт/i);
    const next = (JSON.parse(out[0]!) as { next_prescription: Record<string, unknown> }).next_prescription;
    expect(Object.keys(next).sort()).toEqual(["reason", "reps", "weight_kg"]);
    expect(["reps", "increase", "hold", "calibration", "deload"]).toContain(next.reason);
  });

  // Наступного дня нагадування приходить, але починається порадою й не кличе: pain-stop.test.ts, В4 (R-8).
  it("того ж дня після зупинки нагадування про тренування немає; наступний день уже не «зайнятий»", async () => {
    await bot.start();
    const { id, started } = (await all<{ id: number; started: number }>("SELECT id, started_at AS started FROM workouts"))[0]!;
    await repo.stopWorkout(OWNER, id, bot.now);
    expect(await repo.hasWorkoutBetween(OWNER, started, started + DAY)).toBe(false); // звичайне обірване - як і було
    await run("INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) VALUES (?, ?, 1, 'sharp', 0, 1)", OWNER, id);
    expect(await repo.hasWorkoutBetween(OWNER, started, started + DAY)).toBe(true);
    expect(await repo.hasWorkoutBetween(OWNER, started + DAY, started + 2 * DAY)).toBe(false);
  });

  it("привітання гостя каже про позначки й строк", async () => {
    const { GUEST_WELCOME } = await import("../src/bot/texts");
    expect(GUEST_WELCOME("31.01")).toContain("тренування, вагу, їжу, позначки «болить» (60 днів) й листування з ШІ-тренером.");
  });
});

describe("бот памʼятає (8.2b)", () => {
  const MILD_LINE = "🩹 Минулого разу тут було неприємно, починаємо легше. Заболить - зупинись.";
  const SHARP_LINE = "🩹 Минулого разу тут зупинились, починаємо легше. Не минуло - пропусти й покажись лікарю.";
  const WARMUP_LINE = "🩹 Минулого разу зупинились через самопочуття. Не минуло - тренування почекає.";
  const lines = () => bot.view().text.split("\n");
  const startA = async (): Promise<number> => (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;

  it.each([["mild", MILD_LINE, false], ["sharp", SHARP_LINE, true]] as const)("P8.2.15 після %s: 40 замість 50 і рядок про біль; розминка каже лише після 🛑", async (level, line, warned) => {
    await strong();
    await doneA();
    await doneA({ pain: 1, level });
    await bot.say("/trening");
    expect(lines().filter((l) => l === WARMUP_LINE)).toHaveLength(warned ? 1 : 0);
    await run("DELETE FROM workout_slots WHERE workout_id IN (SELECT id FROM workouts WHERE status = 'active')");
    await run("DELETE FROM workouts WHERE status = 'active'");
    await startA();
    await bot.say("/trening");
    expect(lines()[2]).toBe("Підхід 1/3 · ціль <b>40 кг × 6</b>");
    expect(lines()).toContain(line);
    await bot.press("✅");
    expect(lines()).not.toContain(line); // рядок - лише перед першим підходом
  });

  it("незакриті 🛑 і дискомфорт разом - рядок як після 🛑", async () => {
    await strong();
    await doneA();
    await doneA({ pain: 1 });
    await doneA({ pain: 1, level: "sharp" });
    await doneA({ pain: 1 });
    await startA();
    await bot.say("/trening");
    expect(lines()).toContain(SHARP_LINE);
    expect(lines()).not.toContain(MILD_LINE);
  });

  it("порожнє кинуте тренування після 🛑 не ховає попередження на розминці", async () => {
    await strong();
    await doneA({ pain: 1, level: "sharp" });
    const empty = await startA();
    await repo.stopWorkout(OWNER, empty, bot.now);
    bot.now += DAY;
    await bot.say("/trening");
    expect(lines()).toContain(WARMUP_LINE);
  });

  it("Е5 не пропонує вправу, на якій учора була 🛑; не лишилось жодної - так і кажемо", async () => {
    await strong();
    const sore = async (...ids: number[]) => {
      const w = await startA();
      for (const e of ids) await repo.recordPain(OWNER, w, { exerciseId: e, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
      await repo.stopWorkout(OWNER, w, bot.now);
      bot.now += 2 * DAY;
    };
    const softer = async (): Promise<string[]> => {
      await run("UPDATE workouts SET status = 'abandoned', finished_at = 1 WHERE status = 'active'");
      await bot.start();
      await hurts();
      await bot.press("🩹 Дискомфорт");
      return labels().filter((l) => l.startsWith("🔁"));
    };
    const before = await softer();
    expect(before).toHaveLength(2);
    const first = (await all<{ id: number }>("SELECT id FROM exercises WHERE name_uk = ?", before[0]!.slice("🔁 ".length)))[0]!.id;
    await run("UPDATE workouts SET status = 'abandoned', finished_at = 1 WHERE status = 'active'");
    await sore(first);
    const after = await softer();
    expect(after).not.toContain(before[0]);
    expect(after.length).toBeGreaterThan(0);
    await run("UPDATE workouts SET status = 'abandoned', finished_at = 1 WHERE status = 'active'");
    await sore(7, 11, 20, 32, 33, 34);
    expect(await softer()).toEqual([]);
    expect(bot.view().text).toContain("Мʼякшої заміни для неї в мене немає.");
  });

  it("Е4 на найменшій вазі не обіцяє «почнемо легше»", async () => {
    await bot.start();
    for (let i = 0; i < 3; i++) await bot.press("✅");
    await hurts();
    await bot.press("🩹 Дискомфорт");
    await bot.press("Присідання");
    expect(lines().at(-1)).toBe("🩹 Записав.");
  });

  it("P8.2.15 перерва дає 35 - лишається 35, а не 80 % від них", async () => {
    await strong();
    await doneA();
    await doneA({ pain: 1 });
    bot.now += 60 * DAY;
    const p = await nextA(1);
    expect([p.weightKg, p.reason, p.easedFrom?.weightKg]).toEqual([35, "return", 50]);
  });

  it("P8.2.15 ваги з анкети без історії теж легші; найменша вага - про «легше» не кажемо", async () => {
    await strong();
    const w = await startA();
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    expect((await nextA(1)).weightKg).toBe(40);
    await run("DELETE FROM start_weights");
    await startA();
    await bot.say("/trening");
    expect(lines()).toContain("🩹 Минулого разу тут було неприємно. Заболить - зупинись.");
  });

  it("людина поставила більшу вагу - «починаємо легше» вже не кажемо", async () => {
    await strong();
    await doneA();
    await doneA({ pain: 1 });
    await startA();
    await bot.say("/trening");
    await bot.press("⚖️ Вага");
    await bot.say("50");
    expect(lines()[2]).toContain("50 кг");
    expect(lines()).not.toContain(MILD_LINE);
    expect(lines()).toContain("🩹 Минулого разу тут було неприємно. Заболить - зупинись.");
  });

  /** Після болю на жиму: призначено 40 × 6. Яка спокійна сесія на ньому - те й далі. */
  const afterPain = async (kg: number, reps: number) => {
    await strong();
    await doneA();
    await doneA({ pain: 2 });
    expect([(await nextA(2)).weightKg, (await nextA(2)).targetReps]).toEqual([40, 6]);
    await doneA({ kg: (e, t) => (e === 2 ? kg : t), reps: (t) => reps || t });
    const p = await nextA(2);
    return [p.weightKg, p.targetReps];
  };

  it.each([
    [40, 6, [50, 7]], // перевірна: призначене взято - повертаємось до того, що було б без болю
    [45, 6, [50, 7]],
    [40, 3, [40, 6]], // не вийшло й легше - звичайна сесія
    [30, 6, [30, 7]],
    [50, 8, [50, 9]],
  ])("P8.2.16 узято %i × %i", async (kg, reps, next) => {
    expect(await afterPain(kg, reps)).toEqual(next);
  });

  it("P8.2.16 друга спокійна на легшій вазі вже звичайна", async () => {
    expect(await afterPain(40, 6)).toEqual([50, 7]);
    await doneA({ kg: (e, t) => (e === 2 ? 40 : t), reps: (t) => (t === 7 ? 6 : t) });
    const p = await nextA(2);
    expect([p.weightKg, p.targetReps]).toEqual([40, 7]);
  });

  it("P8.2.16 вправу замінили через біль: перевірна - наступна її сесія", async () => {
    await strong();
    await doneA();
    const w = await startA();
    await repo.recordPain(OWNER, w, { exerciseId: 2, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.finishWorkout(OWNER, w, 3, bot.now);
    bot.now += DAY;
    expect((await nextA(2)).weightKg).toBe(40);
    await doneA();
    expect([(await nextA(2)).weightKg, (await nextA(2)).targetReps]).toEqual([50, 7]);
  });

  it("P8.2.16 без ваги: перевірна - за повторами", () => {
    const ex = { weightStepKg: 0, minWeightKg: 0 };
    const slot = { repMin: 6, repMax: 15 };
    const session = (reps: number) => ({ plannedSets: 1, effort: 3, sets: [{ setNo: 1, weightKg: 0, reps, skipped: false }] });
    const count = (reps: number) => dropVerifying([session(10), { ...session(reps), afterPain: { weightKg: 0, targetReps: 8 } }], ex, slot).length;
    expect([count(8), count(10), count(11), count(7)]).toEqual([1, 1, 2, 2]);
  });

  it("перевірна не входить і в історію для правил росту", async () => {
    await strong();
    const ids = [await doneA(), await doneA({ pain: 2 }), await doneA()];
    const sessions = (await repo.getNoveltyState(OWNER))!.sessions as unknown as ReadonlyMap<number, readonly { workoutId: number }[]>;
    expect(sessions.get(2)!.map((s) => s.workoutId)).toEqual([ids[0]]);
    expect(sessions.get(1)!.map((s) => s.workoutId)).toEqual(ids);
  });

  it("М12 чужа позначка не полегшує мою вагу й не прибирає вправу з новизни", async () => {
    await strong();
    await doneA();
    await repo.upsertUser(222, "Інша", 0);
    const day = (await repo.getProgramDay(OWNER, "A"))!.id;
    await run("INSERT INTO workouts (id, user_id, program_day_id, status, started_at, finished_at, effort) VALUES (900, 222, ?, 'done', ?, ?, 3)", day, bot.now, bot.now);
    await run("INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) VALUES (222, 900, 1, 'sharp', 0, ?)", bot.now);
    bot.now += DAY;
    expect((await nextA(1)).weightKg).toBe(50);
    expect([...(await repo.getNoveltyContext(OWNER)).hurt]).toEqual([]);
    expect(await repo.wasLastStopped(OWNER)).toBe(false);
    expect((await repo.getPainCardInput(OWNER, bot.now)).marks).toEqual([]);
  });

  it("P8.2.19 подія за 60 днів - вправу не пропонують свіжою", async () => {
    await repo.setNovelty(OWNER, "more", T0);
    const fresh = () => all<{ e: number }>("SELECT exercise_id AS e FROM workout_slots WHERE fresh = 1 ORDER BY program_exercise_id");
    await bot.say("/trening");
    const offered = (await fresh()).map((x) => x.e);
    expect(offered.length).toBeGreaterThan(0);
    await run("DELETE FROM workout_slots");
    await run("DELETE FROM workouts");
    const b = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "B"))!.id, bot.now))!.workout.id;
    for (const e of offered) await repo.recordPain(OWNER, b, { exerciseId: e, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.upsertSet(OWNER, { workoutId: b, programExerciseId: (await repo.getProgramDay(OWNER, "B"))!.slots[0]!.id, exerciseId: (await repo.getProgramDay(OWNER, "B"))!.slots[0]!.exercise.id, setNo: 1, weightKg: 20, reps: 8, prescribedWeightKg: 20, prescribedReps: 8, skipped: false });
    await repo.finishWorkout(OWNER, b, 3, bot.now);
    bot.now += 2 * DAY;
    await bot.say("/trening");
    const next = (await fresh()).map((x) => x.e);
    expect(next.length).toBeGreaterThan(0);
    for (const e of offered) expect(next).not.toContain(e);
  });
});

describe("картка програми (8.2b)", () => {
  const CARD = "🩹 «Присідання зі штангою»: неприємно вже не вперше за 60 днів. Замінити в програмі на «Гоблет-присідання»? Вона менше навантажує спину.\nБолить і поза залом - покажись лікарю.";
  const NONE = "🩹 «Жим лежачи»: неприємно вже не вперше за 60 днів.\nМʼякшої заміни в мене немає. Покажи техніку тренеру, а болить і поза залом - лікарю.";
  const slotA = async (slotId: number) => (await repo.getProgramDay(OWNER, "A"))!.slots.find((s) => s.id === slotId)!.exercise.id;
  const offers = () => all<{ kind: string; status: string }>("SELECT kind, status FROM novelty_offers ORDER BY id");
  const cards = () => bot.tg.calls.filter((c) => c.method === "sendMessage" && /неприємно вже не вперше|тут уже зупинялись/.test(String(c.payload.text)));
  /** Тренування дня A крізь бот: `hurt` - що заболіло; оцінка «3» - і те, що бот надіслав після неї. */
  const rated = async (...hurt: number[]): Promise<void> => {
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await bot.say("/trening");
    for (const e of hurt) await repo.recordPain(OWNER, w, { exerciseId: e, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await bot.finish();
    bot.tg.calls.length = 0;
    await bot.tap(`f:${w}:3`);
    bot.now += 3 * DAY;
  };
  const twice = async (e = 1) => {
    await strong();
    await doneA({ pain: e });
    await rated(e);
  };

  it.each([true, false])("P8.2.20 друга подія в іншому тренуванні - картка після оцінки (новизна %s); ✅ міняє програму", async (on) => {
    bot.noveltyEnabled = on;
    await twice();
    expect(cards().map((c) => c.payload.text)).toEqual([CARD]);
    expect(bot.view().buttons.map((b) => b.text)).toEqual(["✅ Замінити", "Лишити як є"]);
    expect(await slotA(1)).toBe(1); // без кнопки програма та сама
    const yes = bot.dataOf("✅ Замінити");
    await bot.tap(yes);
    expect(await slotA(1)).not.toBe(1);
    expect(bot.view().text).toContain("Гоблет-присідання");
    expect(await offers()).toEqual([{ kind: "swap", status: "a" }]);
    await bot.tap(yes);
    expect(bot.answer()).toBe("Вже вибрано"); // P8.2.21
  });

  it("P8.2.20 обидві події в одному тренуванні - картки немає", async () => {
    await strong();
    await doneA();
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    for (const level of ["mild", "sharp"] as const) await repo.recordPain(OWNER, w, { exerciseId: 1, level, setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    await rated();
    expect(await events()).toHaveLength(2);
    expect(cards()).toEqual([]);
  });

  it("правило 4: без болю після попереднього готового тренування картки немає; кинуте з болем - рахується", async () => {
    await strong();
    await doneA({ pain: 1 });
    await doneA({ pain: 1 });
    await doneA();
    await rated();
    expect(cards()).toEqual([]);
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    await rated();
    expect(cards()).toHaveLength(1);
  });

  it("P8.2.21 «Лишити як є» - програма та сама, далі тиша до нового болю", async () => {
    await twice();
    await bot.press("Лишити як є");
    expect(bot.view().text).toBe("👌 Лишаємо як є.");
    expect(await slotA(1)).toBe(1);
    await rated();
    expect(cards()).toEqual([]);
    await rated(1);
    expect(cards()).toHaveLength(1);
  });

  it("P8.2.21 чужий і зміна програми - чинні відмови", async () => {
    await twice();
    const yes = bot.dataOf("✅ Замінити");
    await repo.upsertUser(222, "Інша", 0);
    await run("INSERT INTO processed_updates (update_id, created_at) VALUES (0, 0)");
    await bot.tap(yes, 222);
    expect(await offers()).toEqual([{ kind: "swap", status: "pending" }]);
    await run("UPDATE program_exercises SET exercise_id = 7 WHERE id = 1");
    await bot.tap(yes);
    expect(bot.answer()).toBe("Програма вже змінилась");
    expect(await slotA(1)).toBe(7);
  });

  it("P8.2.19 стара картка на вправу, що відтоді заболіла, не застосовується", async () => {
    await twice();
    const yes = bot.dataOf("✅ Замінити");
    const to = (await all<{ p: string }>("SELECT payload_json AS p FROM novelty_offers"))[0]!.p;
    const target = (JSON.parse(to) as { a: number[][] }).a[0]![2]!;
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: target, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    await bot.tap(yes);
    expect(bot.answer()).toBe("Ця пропозиція вже неактуальна");
    expect(await slotA(1)).toBe(1);
  });

  const SHARP = "🩹 «Присідання зі штангою»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.";

  it.each([["sharp", "sharp"], ["sharp", "mild"], ["mild", "sharp"]] as const)("серед подій є 🛑 (%s, потім %s) - без «і поза залом» і без заміни", async (one, two) => {
    await strong();
    await doneA({ pain: 1, level: one });
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: two, setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    await rated();
    expect(cards().map((c) => [c.payload.text, c.payload.reply_markup])).toEqual([[SHARP, undefined]]);
    expect(await offers()).toEqual([]);
  });

  it("болять дві вправи, на одній був 🛑 - спершу порада про лікаря, а не заміна іншої", async () => {
    await strong();
    const other = (await repo.getProgramDay(OWNER, "A"))!.slots[1]!.exercise;
    expect(other.id).toBeGreaterThan(1); // за рівної свіжості перша - вправа 1
    await doneA({ pain: 1 });
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await run("INSERT INTO pain_events (user_id, workout_id, exercise_id, level, sets_done, created_at) SELECT user_id, workout_id, ?, 'sharp', 0, created_at FROM pain_events", other.id);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    await rated();
    expect(cards().map((c) => c.payload.text)).toEqual([`🩹 «${other.nameUk}»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.`]);
  });

  const bothDays = async (exercise: number, lowReps: boolean) => {
    await run("UPDATE program_exercises SET exercise_id = ? WHERE id = 1", exercise);
    const b = "(SELECT pe.id FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id WHERE d.code = 'B' ORDER BY pe.position LIMIT 1)";
    await run(`UPDATE program_exercises SET exercise_id = ? WHERE id = ${b}`, exercise);
    if (lowReps) await run(`UPDATE program_exercises SET rep_min = 4, rep_max = 6 WHERE id = ${b}`);
    await doneA({ pain: exercise });
    await rated(exercise);
    return cards().map((c) => String(c.payload.text));
  };

  it.each([false, true])("вправа в двох днях: заміна мусить годитись обом слотам (другий на низькі повтори: %s)", async (lowReps) => {
    const [text] = await bothDays(6, lowReps);
    expect(text!.includes("Замінити в програмі на")).toBe(!lowReps);
    expect(text!.includes("Мʼякшої заміни в мене немає.")).toBe(lowReps);
  });

  it("вправа в двох днях: ✅ міняє її в обох", async () => {
    await bothDays(1, false);
    await bot.press("✅ Замінити");
    const now = await all<{ e: number }>("SELECT exercise_id AS e FROM program_exercises WHERE exercise_id = 1");
    expect(now).toEqual([]);
    expect(await all("SELECT COUNT(*) AS n FROM program_exercises WHERE exercise_id = 11")).toEqual([{ n: 2 }]);
  });

  it("картка про біль не спалює пропозицію рівня новизни", async () => {
    const offered = async () => (await all<{ at: number | null }>("SELECT novelty_offered_at AS at FROM users WHERE id = ?", OWNER))[0]!.at;
    await strong();
    await doneA({ pain: 1 });
    for (let i = 0; i < 5; i++) await doneA();
    const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
    await repo.recordPain(OWNER, w, { exerciseId: 1, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
    await repo.stopWorkout(OWNER, w, bot.now);
    bot.now += DAY;
    await rated();
    expect(cards()).toHaveLength(1);
    expect(await offered()).toBeNull();
    await rated();
    expect(await offered()).not.toBeNull();
  });

  it("картка не дійшла - рядка пропозиції не лишається", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await strong();
    await doneA({ pain: 1 });
    let refused = 0;
    bot.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(init?.body ?? "").includes("неприємно вже не вперше")) return bot.tg.fetch(input, init);
      refused++;
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }), { status: 400 });
    }) as typeof fetch;
    await rated(1);
    expect(refused).toBe(1);
    expect(await offers()).toEqual([]);
  });

  it("мʼякшої немає - кажемо прямо, без кнопок і без рядка пропозиції", async () => {
    await twice(2);
    expect(cards().map((c) => [c.payload.text, c.payload.reply_markup])).toEqual([[NONE, undefined]]);
    expect(await offers()).toEqual([]);
  });

  describe("картка обмеження (8.2c, P4)", () => {
    const LIMIT =
      "🩹 За 60 днів неприємно було у вправах «Жим лежачи» і «Жим гантелей сидячи», обидві навантажують плечі. Додати обмеження й підібрати план без таких вправ? Спершу покажу план.\nБолить і поза залом - покажись лікарю.";
    const WARN =
      "⚠️ У програмі є вправи, що навантажують плечі: «Жим лежачи», «Жим гантелей сидячи», «Жим від грудей у тренажері», «Підйом ніг у висі».";
    const limitCards = () => bot.tg.calls.filter((c) => c.method === "sendMessage" && /обидві навантажують/.test(String(c.payload.text)));
    const sent = () => bot.tg.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
    const limits = async (): Promise<string | null> => (await repo.getProfile(OWNER))?.limits ?? null;
    /** Анкета пройдена настільки, щоб показати план. */
    const profile = (patch: { limits?: string } = {}) => repo.upsertProfile(OWNER, { goal: "muscle", level: "novice", daysPerWeek: 3, sessionMin: 60, place: "gym", ...patch }, T0);
    const programIds = async () => all<{ e: number }>("SELECT pe.exercise_id AS e FROM program_exercises pe JOIN program_days d ON d.id = pe.program_day_id JOIN programs p ON p.id = d.program_id WHERE p.active = 1 ORDER BY d.position, pe.position");

    it("P8.2.23 дві різні вправи на плечі - картка обмеження дослівно; картки новизни немає", async () => {
      await strong();
      await rated(2, 4);
      expect(limitCards().map((c) => c.payload.text)).toEqual([LIMIT]);
      expect(bot.view().buttons).toEqual([
        { text: "Додати й показати план", callback_data: "e:g:shoulder:y" },
        { text: "Лишити як є", callback_data: "e:g:shoulder:n" },
      ]);
      expect(cards()).toEqual([]);
      expect(await limits()).toBeNull(); // без кнопки профіль той самий
      expect(sent().filter((t) => /нова вправа|Замість|новизн/i.test(t))).toEqual([]);
    });

    it("P8.2.23 біль у різних тренуваннях теж рахується, свіжіша вправа - перша", async () => {
      await strong();
      await doneA({ pain: 4 });
      await rated(2);
      expect(limitCards().map((c) => c.payload.text)).toEqual([LIMIT]);
    });

    it("P8.2.23 можлива й картка програми - лише вона", async () => {
      await strong();
      await doneA({ pain: 1 });
      await rated(1, 5); // присідання вдруге (картка програми) і скручування: спільна спина
      expect(cards()).toHaveLength(1);
      expect(limitCards()).toEqual([]);
    });

    it("одна вправа, без спільного прапорця чи вже позначене обмеження - картки немає", async () => {
      await strong();
      await rated(2);
      expect(limitCards()).toEqual([]);
      await bot.fresh();
      await strong();
      await rated(1, 2); // коліна й спина проти плечей
      expect(limitCards()).toEqual([]);
      await bot.fresh();
      await strong();
      await profile({ limits: "shoulder" });
      await rated(2, 4);
      expect(limitCards()).toEqual([]);
    });

    it("правило 4: без нового болю після попереднього готового тренування картки немає", async () => {
      await strong();
      await doneA({ pain: 2 });
      await doneA({ pain: 4 });
      await doneA();
      await rated();
      expect(limitCards()).toEqual([]);
    });

    it("після 🛑 на такій вправі - порада про лікаря без кнопок, обмеження не пропонуємо", async () => {
      await strong();
      await doneA({ pain: 4, level: "sharp" });
      await rated(2);
      expect(limitCards()).toEqual([]);
      expect(cards().map((c) => c.payload.text)).toEqual(["🩹 «Жим гантелей сидячи»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати."]);
      expect(cards()[0]!.payload.reply_markup).toBeUndefined();
    });

    it("чужий біль моєї картки не складає", async () => {
      await strong();
      await repo.upsertUser(STRANGER, "Інший", T0);
      await env.DB.batch(seedStatements(0).map((q) => env.DB.prepare(q)));
      const day = (await repo.getProgramDay(STRANGER, "A"))!;
      const w = (await repo.startWorkout(STRANGER, day.id, bot.now))!.workout.id;
      await repo.recordPain(STRANGER, w, { exerciseId: 4, level: "mild", setsDone: 0, lighterKg: null }, bot.now);
      await repo.stopWorkout(STRANGER, w, bot.now);
      await rated(2);
      expect(limitCards()).toEqual([]);
    });

    const stopText = (name: string): string => `🩹 «${name}»: тут уже зупинялись через самопочуття. Покажись лікарю, перш ніж продовжувати.`;
    /** 🛑 в окремому тренуванні; `finish` - чи натиснули [🏁]. */
    const stopOn = async (exerciseId: number, finish = true): Promise<void> => {
      const w = (await repo.startWorkout(OWNER, (await repo.getProgramDay(OWNER, "A"))!.id, bot.now))!.workout.id;
      await repo.recordPain(OWNER, w, { exerciseId, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
      if (finish) await repo.stopWorkout(OWNER, w, bot.now);
      bot.now += DAY;
    };

    it.each([
      ["жимі ногами, а болять два жими на плечі", 7, [2, 4], "Жим ногами"],
      ["жимі в тренажері, а болять присідання й скручування", 9, [1, 5], "Жим від грудей у тренажері"],
    ])("В2: незакрита 🛑 на %s - порада про лікаря замість картки з новим планом", async (_, stopped, hurt, name) => {
      await strong();
      await doneA({ pain: stopped, level: "sharp" });
      await rated(...hurt);
      expect(limitCards()).toEqual([]);
      expect(cards().map((c) => c.payload.text)).toEqual([stopText(name)]);
      expect(cards()[0]!.payload.reply_markup).toBeUndefined();
    });

    it("В3: 🛑 на третій, найстарішій вправі зони - теж порада про лікаря", async () => {
      await strong();
      await doneA({ pain: 9, level: "sharp" });
      await doneA({ pain: 4 });
      await rated(2);
      expect(limitCards()).toEqual([]);
      expect(cards().map((c) => c.payload.text)).toEqual([stopText("Жим від грудей у тренажері")]);
    });

    it.each([true, false])("[Додати й показати план] після 🛑 (тренування закрите: %s) - лише порада про лікаря", async (finish) => {
      await strong();
      await profile();
      await rated(2, 4);
      const yes = bot.dataOf("Додати й показати план");
      await stopOn(1, finish);
      bot.tg.calls.length = 0;
      await bot.tap(yes);
      expect(sent()).toEqual([stopText("Присідання зі штангою")]);
      expect(await limits()).toBeNull();
      expect(bot.tg.calls.filter((c) => c.method === "editMessageReplyMarkup")).toHaveLength(1);
    });

    it("🛑 рівно 60 днів тому ще діє, давніша - ні", async () => {
      await strong();
      await profile();
      await rated(2, 4);
      const yes = bot.dataOf("Додати й показати план");
      const at = bot.now;
      await stopOn(1);
      bot.now = at + 60 * DAY;
      bot.tg.calls.length = 0;
      await bot.tap(yes);
      expect(sent()).toEqual([stopText("Присідання зі штангою")]);
      bot.now = at + 60 * DAY + 1;
      await bot.tap(yes);
      expect(await limits()).toBe("shoulder");
    });

    it("чужа 🛑 мого плану не спиняє", async () => {
      await strong();
      await profile();
      await rated(2, 4);
      await repo.upsertUser(STRANGER, "Інший", T0);
      await env.DB.batch(seedStatements(0).map((q) => env.DB.prepare(q)));
      const w = (await repo.startWorkout(STRANGER, (await repo.getProgramDay(STRANGER, "A"))!.id, bot.now))!.workout.id;
      await repo.recordPain(STRANGER, w, { exerciseId: 1, level: "sharp", setsDone: 0, lighterKg: null }, bot.now);
      await bot.press("Додати й показати план");
      expect(await limits()).toBe("shoulder");
    });

    it("[🔄 Підібрати новий план] після 🛑: спершу порада про лікаря, нижче план", async () => {
      await profile({ limits: "shoulder" });
      await bot.say("/prohrama");
      const pick = bot.dataOf("Підібрати");
      await stopOn(1);
      bot.tg.calls.length = 0;
      await bot.tap(pick);
      expect(sent()).toHaveLength(2);
      expect(sent()[0]).toBe(stopText("Присідання зі штангою"));
      expect(sent()[1]).toContain("⚠️ Враховано: плечі");
    });

    it("[🔄 Підібрати новий план] лишає обраний варіант плану", async () => {
      await profile({ limits: "shoulder" });
      await bot.say("/prohrama");
      const pick = bot.dataOf("Підібрати");
      await bot.tap(pick);
      await bot.press("Інший варіант");
      expect(bot.view().text).toContain("Варіант 2 з 3");
      await bot.tap(pick);
      expect(bot.view().text).toContain("Варіант 2 з 3");
    });

    it("[Лишити як є] прибирає кнопки картки", async () => {
      await strong();
      await rated(2, 4);
      const no = bot.dataOf("Лишити як є");
      bot.tg.calls.length = 0;
      await bot.tap(no);
      expect(bot.tg.calls.map((c) => c.method)).toEqual(["editMessageReplyMarkup", "answerCallbackQuery"]);
    });

    it("попередження не дійшло - анкета йде далі", async () => {
      await profile({ limits: "shoulder" });
      await repo.upsertOnboarding(OWNER, { status: "active", step: "limits", sub: 0 }, T0);
      bot.fetch = async (input, init) => {
        if (String(init?.body).includes("У програмі є вправи")) return new Response(JSON.stringify({ ok: false, error_code: 400, description: "x" }), { status: 400 });
        return bot.tg.fetch(input, init);
      };
      await bot.tap("o:l:ok");
      expect((await repo.getOnboarding(OWNER))!.step).toBe("limits_note");
      expect(bot.answer()).toBeUndefined();
    });

    it("запит попередження впав - розминка й /prohrama все одно є", async () => {
      await profile({ limits: "shoulder" });
      const prepare = env.DB.prepare.bind(env.DB);
      vi.spyOn(env.DB, "prepare").mockImplementation((q) => {
        // /prohrama читає програму з профілем, розминка - навантаження сьогоднішніх вправ.
        if (q.includes("JOIN user_profiles up") || q.includes('"stress" from "exercises"')) throw new Error("D1");
        return prepare(q);
      });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await bot.say("/prohrama");
      await bot.say("/trening");
      expect(bot.view().text).toContain("🔥 <b>Розминка</b>");
      expect(sent().join("\n")).not.toContain("⚠️ У програмі");
      expect(sent().join("\n")).not.toContain("Щось пішло не так");
    });

    it("чужу відкриту заміну ШІ мої обмеження не гасять", async () => {
      const swap = (to: number) => ({ kind: "swap_exercise" as const, subjectKey: "swap_exercise:1", payloadJson: JSON.stringify({ program_exercise_id: 1, from_exercise_id: 1, to_exercise_id: to }), reason: "r" });
      await repo.upsertUser(STRANGER, "Інший", T0);
      await repo.createProposal(STRANGER, swap(11), T0);
      await profile({ limits: "knee" });
      await repo.createProposal(OWNER, swap(8), T0);
      expect((await all<{ s: string }>("SELECT status AS s FROM ai_proposals WHERE user_id = ? ORDER BY id", STRANGER)).map((r) => r.s)).toEqual(["pending"]);
    });

    it("P8.2.24 [Додати й показати план]: обмеження в профілі, чинний екран плану; програма - лише після [Прийняти]", async () => {
      await strong();
      await profile();
      await rated(2, 4);
      const before = await programIds();
      const yes = bot.dataOf("Додати й показати план");
      bot.tg.calls.length = 0;
      await bot.tap(yes);
      expect(await limits()).toBe("shoulder");
      // Лише план із кнопкою прийняти: попередження з [🔄] поруч із ним зайве (R-8, Д1).
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toContain("⚠️ Враховано: плечі");
      expect(sent()[0]).toContain("Нічого не зміниться, поки не натиснеш «Прийняти».");
      expect(bot.view().buttons.map((b) => b.text)[0]).toBe("✅ Прийняти");
      expect(await programIds()).toEqual(before);
      expect(bot.tg.calls.filter((c) => c.method === "editMessageReplyMarkup").length).toBeGreaterThan(0); // кнопки картки прибрано
      // Повтор тієї ж кнопки - нічого не шле.
      bot.tg.calls.length = 0;
      await bot.tap(yes);
      expect(sent()).toEqual([]);
      expect(bot.answer()).toBe("Це вже неактуально");
      await bot.say("/prohrama");
      expect(sent().at(-1)).toBe(WARN);
    });

    it("P8.2.24, P8.2.25 прийняли новий план - вправ на плечі немає, попередження зникає", async () => {
      await strong();
      await profile();
      await rated(2, 4);
      await bot.press("Додати й показати план");
      await bot.press("✅ Прийняти");
      const stress = await repo.getStress((await programIds()).map((x) => x.e));
      expect([...stress.values()].flatMap((x) => x ?? [])).not.toContain("shoulder");
      bot.tg.calls.length = 0;
      await bot.say("/prohrama");
      await bot.say("/trening");
      expect(sent().join("\n")).not.toContain("⚠️ У програмі");
    });

    it("анкети не було - обмеження записано, далі питання про ціль, програма та сама", async () => {
      await strong();
      await rated(2, 4);
      const before = await programIds();
      const data = bot.dataOf("Додати й показати план");
      bot.tg.calls.length = 0;
      await bot.tap(data);
      expect(await limits()).toBe("shoulder");
      expect(sent().at(-1)).toContain("Без цілі я не складу план");
      expect(await programIds()).toEqual(before);
    });

    it("[Лишити як є]: профіль той самий, тиша до нового болю", async () => {
      await strong();
      await rated(2, 4);
      const data = bot.dataOf("Лишити як є");
      bot.tg.calls.length = 0;
      await bot.tap(data);
      expect(sent()).toEqual([]);
      expect(await limits()).toBeNull();
      await rated();
      expect(limitCards()).toEqual([]);
      await rated(9); // нова вправа на плечі: та сама вдруге дала б картку програми
      expect(limitCards()).toHaveLength(1);
    });

    it("P8.2.25 борг [Z]: /prohrama з кнопкою, розминка й «Коротше» - рядок без кнопки; [🔄] показує план", async () => {
      await profile({ limits: "shoulder" });
      await bot.say("/prohrama");
      expect(sent().at(-1)).toBe(WARN);
      expect(rows()).toEqual([[{ text: "🔄 Підібрати новий план", callback_data: "e:plan" }]]);
      const pick = bot.dataOf("Підібрати");
      await bot.say("/trening");
      // На розминці - лише сьогоднішній день A, а в «Коротше» - лише те, що лишилось.
      expect(bot.view().text).toContain("\n⚠️ У програмі є вправи, що навантажують плечі: «Жим лежачи», «Жим гантелей сидячи». Змінити після тренування: /prohrama\n<b>Кардіо");
      expect(labels().join()).not.toContain("Підібрати");
      await bot.press("Коротше");
      expect(bot.view().text).toContain("\n⚠️ У програмі є вправи, що навантажують плечі: «Жим лежачи». Змінити після тренування: /prohrama\n");
      bot.tg.calls.length = 0;
      await bot.tap(pick);
      expect(sent().at(-1)).toContain("⚠️ Враховано: плечі");
      expect((await repo.getOnboarding(OWNER))!.step).toBe("plan");
    });

    it("P8.2.25 після збереження обмежень в анкеті - попередження з кнопкою; без обмежень - тиша", async () => {
      await profile({ limits: "" });
      await bot.say("/prohrama");
      expect(sent().join("\n")).not.toContain("⚠️ У програмі");
      const toLimits = async () => {
        await repo.upsertOnboarding(OWNER, { status: "active", step: "limits", sub: 0 }, T0);
      };
      await toLimits();
      bot.tg.calls.length = 0;
      await bot.tap("o:l:ok");
      expect(sent()).toEqual([]);
      await toLimits();
      await bot.tap("o:l:sh1");
      expect(sent()).toEqual([]); // позначку ще не збережено кнопкою
      await bot.tap("o:l:ok");
      expect(sent()).toEqual([WARN]);
      expect(rows()).toEqual([[{ text: "🔄 Підібрати новий план", callback_data: "e:plan" }]]);
      await toLimits();
      bot.tg.calls.length = 0;
      await bot.tap("o:l:s"); // «Пропустити» лишає позначене
      expect(sent()).toContain(WARN);
    });

    it("борг [Z] - лише своя активна програма і свої обмеження", async () => {
      await repo.upsertUser(STRANGER, "Інший", T0);
      await env.DB.batch(seedStatements(0).map((q) => env.DB.prepare(q)));
      await repo.upsertProfile(STRANGER, { limits: "shoulder" }, T0);
      expect(await repo.getLimitConflicts(OWNER)).toBeNull();
      await run("UPDATE programs SET active = 0 WHERE user_id = ?", STRANGER);
      expect(await repo.getLimitConflicts(STRANGER)).toBeNull();
      await profile({ limits: "knee" });
      expect(await repo.getLimitConflicts(OWNER)).toEqual({ flags: ["knee"], names: ["Присідання зі штангою", "Жим ногами"] });
    });

    it("addLimit: у чинному порядку, без повторів, і без профілю", async () => {
      expect(await repo.addLimit(OWNER, "wrist", T0)).toBe(true);
      expect(await repo.addLimit(OWNER, "knee", T0)).toBe(true);
      expect(await repo.addLimit(OWNER, "shoulder", T0)).toBe(true);
      expect(await repo.addLimit(OWNER, "knee", T0)).toBe(false);
      expect(await limits()).toBe("knee,shoulder,wrist");
      await profile({ limits: "" });
      expect(await repo.addLimit(OWNER, "back", T0)).toBe(true);
      expect(await limits()).toBe("back");
    });

    it("стара відкрита заміна ШІ на недозволену вправу не блокує нову на той самий слот", async () => {
      const swap = (to: number) => ({ kind: "swap_exercise" as const, subjectKey: "swap_exercise:1", payloadJson: JSON.stringify({ program_exercise_id: 1, from_exercise_id: 1, to_exercise_id: to }), reason: "r" });
      expect((await repo.createProposal(OWNER, swap(11), T0))!.result).toBe("created"); // гоблет: коліно
      expect((await repo.createProposal(OWNER, swap(7), T0))!.result).toBe("existing"); // обмежень немає - чинна
      await profile({ limits: "knee" });
      expect((await repo.createProposal(OWNER, swap(8), T0))!.result).toBe("created");
      expect((await all<{ s: string }>("SELECT status AS s FROM ai_proposals ORDER BY id")).map((r) => r.s)).toEqual(["expired", "pending"]);
    });

    it("restrictionFrom: невідоме навантаження не рахується; більше вправ (не позначок), далі свіжіша", () => {
      const m = (exerciseId: number, at: number) => ({ exerciseId, at });
      const stress = new Map<number, readonly ("knee" | "back" | "shoulder" | "wrist")[] | null>([[1, ["knee"]], [2, ["knee"]], [3, null], [4, ["shoulder"]], [5, ["shoulder"]], [6, ["shoulder"]]]);
      expect(restrictionFrom([m(1, 5), m(3, 5)], 0, stress, [])).toBeNull();
      expect(restrictionFrom([m(1, 5), m(1, 6)], 0, stress, [])).toBeNull();
      expect(restrictionFrom([m(1, 5), m(2, 6)], 6, stress, [])).toBeNull();
      expect(restrictionFrom([m(1, 5), m(2, 6)], 5, stress, [])).toEqual({ flag: "knee", ids: [2, 1] });
      expect(restrictionFrom([m(1, 9), m(2, 9), m(4, 5), m(5, 5), m(6, 5)], 0, stress, [])!.flag).toBe("shoulder");
      expect(restrictionFrom([m(1, 5), m(2, 5), m(4, 9), m(5, 9)], 0, stress, [])!.flag).toBe("shoulder");
      expect(restrictionFrom([m(1, 9), m(1, 9), m(1, 9), m(2, 9), m(2, 9), m(2, 9), m(4, 5), m(5, 5), m(6, 5)], 0, stress, [])!.flag).toBe("shoulder");
      expect(restrictionFrom([m(1, 5), m(2, 6)], 0, stress, ["knee"])).toBeNull();
    });
  });
});
