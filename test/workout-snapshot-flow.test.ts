// Знімок тренування (7.3a): потік /trening однаковий зі знімком, без нього (старий код, відкрите під час деплою) і зі
// знімком лише частини слотів — ті самі виклики Telegram, ті самі рядки workout_sets (P7.2.6, P7.2.8).
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { createFlowBot } from "./flow-kit";
import { OWNER, env } from "./helpers";

const repo = createRepo(createDb(env.DB));
const bot = createFlowBot();

describe("знімок не міняє потоку /trening", () => {
  const whole = () => bot.play(async () => undefined);
  const rows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM workout_slots").first<{ n: number }>())!.n;

  it("P7.2.6, P7.2.8 без знімка й зі знімком трьох слотів із п'яти — ті самі повідомлення й підходи", async () => {
    const full = await whole();
    expect(await rows()).toBe(15); // три тренування по п'ять слотів
    expect(full.calls.length).toBeGreaterThan(150);
    expect(full.sets).toHaveLength(43);
    const none = await bot.play(() => env.DB.prepare("DELETE FROM workout_slots").run());
    expect(await rows()).toBe(0);
    expect(none).toEqual(full);
    const part = await bot.play(() => env.DB.prepare("DELETE FROM workout_slots WHERE position IN (2, 4)").run());
    expect(await rows()).toBe(9);
    expect(part).toEqual(full);
  }, 30_000);
});

describe("P7.2.7 кнопка пише лише в поточний слот", () => {
  beforeEach(async () => {
    await bot.fresh();
    await bot.say("/trening");
    await bot.press("Пропустити");
  });
  const setCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM workout_sets").first<{ n: number }>())!.n;
  const answer = () => [...bot.tg.calls].reverse().find((c) => c.method === "answerCallbackQuery")!.payload.text;
  /** Перша вправа дня йде в кінець: кнопки на екрані лишились від неї. */
  const moveFirstLast = async () => {
    const w = (await repo.getActiveWorkout(OWNER))!;
    const p = (from: number, to: number) => env.DB.prepare("UPDATE workout_slots SET position = ? WHERE workout_id = ? AND position = ?").bind(to, w.id, from);
    await env.DB.batch([p(1, 9), p(5, 1), p(9, 5)]);
  };

  it.each(["✅", "⏭", "+1", "⚖️ Вага", "🔁 Замінити", "Техніка"])("після перестановки стара кнопка «%s» нічого не пише й показує поточну вправу", async (name) => {
    const before = await setCount();
    const old = bot.view().text;
    const data = bot.dataOf(name);
    await moveFirstLast();
    await bot.tap(data);
    expect(await setCount()).toBe(before);
    expect(answer()).toBe("Кнопка застаріла");
    expect(bot.view().text).toContain("вправа 1/5");
    expect(bot.view().text).not.toBe(old);
    expect((await repo.getActiveWorkout(OWNER))!.awaitInput).toBe(null);
  });

  it("повтор ✅ і ⏭ уже закритого слота — «Записано», інші повтори — поточний екран", async () => {
    await bot.press("✅");
    await bot.press("✅");
    const last = bot.dataOf("✅");
    await bot.press("✅"); // слот закрито, на екрані друга вправа
    const other = last.split(":");
    other[5] = String(Number(other[5]) + 1);
    const before = await setCount();
    await bot.tap(last);
    expect(answer()).toBe("Записано");
    await bot.tap(other.join(":"));
    expect(answer()).toBe("Кнопка застаріла — показую поточний підхід");
    const skip = bot.dataOf("⏭");
    await bot.press("⏭");
    const after = await setCount();
    await bot.tap(skip);
    expect(answer()).toBe("Записано");
    expect([before, await setCount()]).toEqual([3, after]);
    expect(bot.view().text).toContain("вправа 3/5");
  });

  it("P7.2.12 повторна оцінка після нового плану — підсумок за днем самого тренування", async () => {
    for (let i = 0; i < 30 && !bot.view().text.startsWith("✅ <b>Готово!</b>"); i++) await bot.press("✅");
    const rate = bot.view().buttons[2]!.callback_data!;
    await bot.tap(rate);
    const summary = bot.view().text;
    expect(summary).toContain("Все тіло A");
    await env.DB.prepare("UPDATE programs SET active = 0").run();
    const pid = (await env.DB.prepare("INSERT INTO programs (user_id, name, active, created_at) VALUES (?, 'Нова', 1, 0)").bind(OWNER).run()).meta.last_row_id;
    await env.DB.prepare("INSERT INTO program_days (program_id, code, position, title) VALUES (?, 'A', 1, 'Верх')").bind(pid).run();
    await bot.tap(rate);
    expect(answer()).toBe("Оцінку вже записано");
    expect(bot.view().text.split("\n").slice(0, 3)).toEqual(summary.split("\n").slice(0, 3));
  });

  it.each([2, 0])("слот скорочено до %i: екран і лічильник — за знімком, а не за програмою", async (sets) => {
    const w = (await repo.getActiveWorkout(OWNER))!;
    await env.DB.prepare("UPDATE workout_slots SET sets = ? WHERE workout_id = ? AND position = 1").bind(sets, w.id).run();
    expect((await repo.getWorkoutDay(OWNER, w))!.slots.map((s) => s.sets)).toEqual([sets, 3, 3, 2, 3]);
    await bot.say("/trening");
    for (let n = 1; n <= sets; n++) {
      expect(bot.view().text).toContain(`Підхід ${n}/${sets}`);
      await bot.press("✅");
    }
    expect(bot.view().text).toContain(`вправа ${sets ? "2/5" : "1/4"}`);
    expect(bot.view().text).toContain("<b>Жим лежачи</b>");
    expect(await setCount()).toBe(sets);
  });

  it.each(["✅", "⏭"])("P7.2.11 «%s» і перестановка одночасно: потік передає позицію, тож підхід не лягає у відкладений слот", async (name) => {
    const data = bot.dataOf(name);
    let moved = false;
    bot.env = {
      ...env,
      DB: new Proxy(env.DB, {
        get: (t, k) => {
          const v = Reflect.get(t, k) as unknown;
          if (k !== "prepare") return typeof v === "function" ? (v as () => unknown).bind(t) : v;
          return (q: string) => {
            const stmt = t.prepare(q);
            if (moved || !q.includes("INSERT INTO workout_sets")) return stmt;
            // Слот відкладають між читанням дня й записом підходу.
            return { bind: (...b: unknown[]) => ({ run: async () => { moved = true; await moveFirstLast(); return stmt.bind(...b).run(); } }) };
          };
        },
      }),
    };
    await bot.tap(data);
    expect(moved).toBe(true);
    expect(await setCount()).toBe(0);
    expect(bot.answer()).toBe("Кнопка застаріла");
  });

  it("вибрана заміна не поточного слота (y) — теж", async () => {
    await bot.press("🔁 Замінити");
    const y = bot.view().buttons.find((b) => b.callback_data?.startsWith("y:"))!.callback_data!;
    await moveFirstLast();
    await bot.tap(y);
    expect(answer()).toBe("Кнопка застаріла");
  });

  it("вага текстом для не поточного слота не змінює екрана поточної вправи", async () => {
    await bot.press("⚖️ Вага");
    await moveFirstLast();
    await bot.say("45");
    const w = (await repo.getActiveWorkout(OWNER))!;
    expect(w.awaitInput).toBe(null);
    const first = (await repo.getWorkoutDay(OWNER, w))!.slots[0]!;
    expect(bot.view().text).toContain(first.exercise.nameUk);
  });
});
