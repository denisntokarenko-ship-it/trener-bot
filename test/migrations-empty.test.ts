// Міграції на порожній БД не кладуть жодного рядка даних (рев'ю 7.1, Б1): відновлення прода — «міграції в нову БД, потім
// імпорт дампу» (docs/RUNBOOK.md), а import-data.mjs пише лише в порожню. Каталог і програму на свіжій БД дає сид.
// Окремий файл: у нього свіже сховище, тож тут видно саме те, що лишили міграції.
import { describe, expect, it } from "vitest";
import { env } from "./helpers";

describe("міграції на порожній БД", () => {
  it("усі таблиці даних порожні", async () => {
    const applied = await env.DB.prepare("SELECT count(*) AS n FROM d1_migrations").first<{ n: number }>();
    expect(applied!.n).toBeGreaterThanOrEqual(17);
    const tables = (await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>()).results.map((r) => r.name);
    expect(tables).toContain("exercises");
    const filled: Record<string, number> = {};
    for (const t of tables) {
      const n = (await env.DB.prepare(`SELECT count(*) AS n FROM "${t}"`).first<{ n: number }>())!.n;
      if (n > 0) filled[t] = n;
    }
    expect(filled).toEqual({});
  });
});
