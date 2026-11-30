// Міграція 0014 (docs/spec/phase-5.md, розділ 2, P5.2.5): вимикач таймера відпочинку users.rest_reminders.
// «Як прод»: тестова БД уже має 0014 — знімаємо колонку, наповнюємо дані, застосовуємо SQL міграції й дивимось результат.
import { beforeEach, describe, expect, it } from "vitest";
import migration0014 from "../migrations/0014_rest_reminders.sql?raw";
import { seedStatements } from "../scripts/seed-core";
import { createDb } from "../src/db/client";
import { createRepo } from "../src/db/repo";
import { env, resetDb } from "./helpers";

const repo = createRepo(createDb(env.DB));
const run = () => env.DB.batch(migration0014.split("--> statement-breakpoint").map((s) => env.DB.prepare(s)));
const hasColumn = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('users') WHERE name = 'rest_reminders'").first<{ n: number }>())!.n === 1;

async function counts(): Promise<Record<string, number>> {
  const tables = (
    await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").all<{ name: string }>()
  ).results;
  const out: Record<string, number> = {};
  for (const { name } of tables) out[name] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).first<{ n: number }>())!.n;
  return out;
}

describe("міграція 0014: users.rest_reminders", () => {
  beforeEach(async () => {
    await resetDb();
    await repo.upsertUser(111, "Денис", 0);
    await repo.upsertUser(222, "Інший", 0);
    await env.DB.batch(seedStatements(0).map((s) => env.DB.prepare(s)));
    const day = (await repo.getProgramDay(111, "A"))!;
    await repo.startWorkout(111, day.id, 1_000);
    // Стан прода до 0014: колонки ще немає.
    if (await hasColumn()) await env.DB.prepare("ALTER TABLE users DROP COLUMN rest_reminders").run();
  });

  it("P5.2.5: у всіх users rest_reminders = 1; інші таблиці без змін", async () => {
    const before = await counts();
    expect(before.users).toBe(2);
    expect(before.workouts).toBe(1);
    await run();
    expect(await hasColumn()).toBe(true);
    const rows = (await env.DB.prepare("SELECT id, rest_reminders AS r FROM users ORDER BY id").all<{ id: number; r: number }>()).results;
    expect(rows).toEqual([
      { id: 111, r: 1 },
      { id: 222, r: 1 },
    ]);
    expect(await counts()).toEqual(before);
    expect(await repo.getRestReminders(111)).toBe(true);
  });

  it("P5.2.5: новий користувач після міграції — увімкнено (DEFAULT 1)", async () => {
    await run();
    await env.DB.prepare("INSERT INTO users (id, first_name, created_at) VALUES (333, 'Новий', 0)").run();
    expect((await env.DB.prepare("SELECT rest_reminders AS r FROM users WHERE id = 333").first<{ r: number }>())!.r).toBe(1);
  });

  it("P5.2.5: UPDATE … rest_reminders = 2 падає на CHECK, NULL — на NOT NULL; 0 дозволено", async () => {
    await run();
    await expect(env.DB.prepare("UPDATE users SET rest_reminders = 2 WHERE id = 111").run()).rejects.toThrow(/CHECK/i);
    await expect(env.DB.prepare("UPDATE users SET rest_reminders = NULL WHERE id = 111").run()).rejects.toThrow(/NOT NULL/i);
    await env.DB.prepare("UPDATE users SET rest_reminders = 0 WHERE id = 111").run();
    expect(await repo.getRestReminders(111)).toBe(false);
  });

  it("SQL міграції лише додає колонку users", () => {
    const code = migration0014.replace(/^--.*$/gm, "");
    expect(code.match(/ALTER\s+TABLE\s+`?(\w+)`?/gi)).toEqual(["ALTER TABLE `users`"]);
    expect(code).not.toMatch(/UPDATE|INSERT|DELETE|DROP/i);
  });
});
