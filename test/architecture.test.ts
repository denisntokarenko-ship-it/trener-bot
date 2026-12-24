import { describe, expect, it } from "vitest";

// Сирі тексти файлів підтягує Vite під час збирання тесту (у workerd немає доступу до диска).
const botFiles = import.meta.glob("../src/bot/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const aiFiles = import.meta.glob("../src/ai/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const srcFiles = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const FORBIDDEN = [/from\s+["']drizzle-orm(\/[^"']*)?["']/, /from\s+["'][./]*\/?db\/client["']/, /import\(\s*["']drizzle-orm/];

describe("архітектура", () => {
  it("src/bot/** знайдено (позитивний контроль глоба)", () => {
    expect(Object.keys(botFiles).length).toBeGreaterThan(0);
    expect(Object.values(botFiles).join("\n")).toContain("from \"grammy\"");
  });

  it("src/bot/** не імпортує drizzle-orm і src/db/client", () => {
    const offenders = Object.entries(botFiles).filter(([, src]) => FORBIDDEN.some((re) => re.test(src)));
    expect(offenders.map(([path]) => path)).toEqual([]);
  });

  it("P4.1: src/ai/** не імпортує drizzle-orm і src/db/client — лише repo з userId", () => {
    expect(Object.keys(aiFiles).length).toBeGreaterThan(0);
    const offenders = Object.entries(aiFiles).filter(([, src]) => FORBIDDEN.some((re) => re.test(src)));
    expect(offenders.map(([path]) => path)).toEqual([]);
  });

  it("шаблон ловить заборонені імпорти (позитивний контроль)", () => {
    for (const line of ['import { eq } from "drizzle-orm";', "import { sqliteTable } from 'drizzle-orm/sqlite-core';", 'import { createDb } from "../db/client";']) {
      expect(FORBIDDEN.some((re) => re.test(line)), line).toBe(true);
    }
    expect(FORBIDDEN.some((re) => re.test('import type { Repo } from "../db/repo";'))).toBe(false);
  });

  it("P3.2: у src/bot/** немає літералів «День A»/«День B» (назва — з БД)", () => {
    const LITERAL = /День\s+[AB]\b/;
    const offenders = Object.entries(botFiles).filter(([, src]) => LITERAL.test(src));
    expect(offenders.map(([path]) => path)).toEqual([]);
    expect(LITERAL.test('const x = "День A";')).toBe(true); // позитивний контроль
    expect(LITERAL.test("`День ${d.code}`")).toBe(false);
  });

  it("P7.2: підходи слота міняє лише оператор, перед яким той самий batch заморозив знімки", () => {
    const CHANGE = /UPDATE\s+[`"]?program_exercises[`"]?\s+SET\s[^`]*\bsets\s*=|\.update\(programExercises\)/g;
    const FROZEN = /prepare\(FREEZE_SLOT\([^\n]*\n\s*d1\.prepare\(`UPDATE program_exercises SET sets = /g;
    const count = (re: RegExp) => Object.fromEntries(Object.entries(srcFiles).flatMap(([path, src]) => (src.match(re) ? [[path, src.match(re)!.length]] : [])));
    expect(count(CHANGE)).toEqual({ "../src/db/repo.ts": 1 });
    expect(count(FROZEN)).toEqual(count(CHANGE));
    expect("UPDATE program_exercises SET exercise_id = ?, sets = 3".match(CHANGE)).toHaveLength(1); // позитивний контроль
  });
});
