// Завдання 5.1: чисті функції таймера відпочинку (src/domain/rest.ts) і його тексти (docs/spec/phase-5.md).
import { describe, expect, it } from "vitest";
import { restHint, restRemind1Next, restRemind1Set, withRestHint } from "../src/bot/texts";
import { isPremature, restAlarmDecision, restDueAt, restHhmm, restPosition, restVerdict, type RestFacts, type RestState } from "../src/domain/rest";

// Значення зі спеки (3.2), а не імпорт констант: тест не рухається разом зі зламаною константою.
const STALE = 4 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const s0: RestState = { v: 1, userId: 111, workoutId: 5, rows: 4, gen: 1, stage: 1, dueAt: NOW - 10 };
const facts = (o: Partial<RestFacts> = {}): RestFacts => ({
  now: NOW,
  workout: { status: "active", startedAt: NOW - 60 * 60 * 1000 },
  rowCount: 4,
  hasPosition: true,
  allowed: true,
  ...o,
});

describe("restDueAt (3.2)", () => {
  it("compound — 120 с, accessory і NULL — 90 с; ✅, що завершило слот, — ще +30 с", () => {
    expect(restDueAt(NOW, "compound", false)).toBe(NOW + 120_000);
    expect(restDueAt(NOW, "accessory", false)).toBe(NOW + 90_000);
    expect(restDueAt(NOW, null, false)).toBe(NOW + 90_000);
    expect(restDueAt(NOW, undefined, false)).toBe(NOW + 90_000);
    expect(restDueAt(NOW, "compound", true)).toBe(NOW + 150_000);
    expect(restDueAt(NOW, "accessory", true)).toBe(NOW + 120_000);
  });
});

describe("isPremature (крок 2)", () => {
  it("now < dueAt − 1000 — передчасний; рівно dueAt − 1000 і пізніше — ні", () => {
    expect(isPremature(NOW - 1001, NOW)).toBe(true);
    expect(isPremature(NOW - 1000, NOW)).toBe(false);
    expect(isPremature(NOW + 5, NOW)).toBe(false);
  });
});

describe("restVerdict (крок 4)", () => {
  it("усе збіглося — надіслати", () => {
    expect(restVerdict(s0, facts())).toBe("send");
  });
  it.each([
    ["тренування немає", { workout: null }],
    ["done", { workout: { status: "done", startedAt: NOW - 1000 } }],
    ["abandoned", { workout: { status: "abandoned", startedAt: NOW - 1000 } }],
    ["rows не збігся (більше)", { rowCount: 5 }],
    ["rows не збігся (менше)", { rowCount: 3 }],
    ["позиції немає", { hasPosition: false }],
    ["вимикач 0 (5.2)", { remindersOn: false }],
    ["не в білому списку", { allowed: false }],
  ] as const)("стоп: %s", (_n, o) => {
    expect(restVerdict(s0, facts(o as Partial<RestFacts>))).toBe("stop");
  });
  it("P5.1.8: межа як в abandonStale — startedAt = now − 4 год рівно ще активне, на 1 мс раніше — стоп", () => {
    expect(restVerdict(s0, facts({ workout: { status: "active", startedAt: NOW - STALE } }))).toBe("send");
    expect(restVerdict(s0, facts({ workout: { status: "active", startedAt: NOW - STALE - 1 } }))).toBe("stop");
  });
});

describe("restAlarmDecision (кроки 4–5)", () => {
  it("send → надіслати й видалити t до відправки (5.1: кожен етап останній)", () => {
    expect(restAlarmDecision(s0, { ...s0 }, facts())).toEqual({ send: true, write: { op: "delete" } });
  });
  it("стоп → видалити t, не слати", () => {
    expect(restAlarmDecision(s0, { ...s0 }, facts({ rowCount: 5 }))).toEqual({ send: false, write: { op: "delete" } });
  });
  it("P5.1.6: s₀.gen = 1, s₁.gen = 2 → нічого (ні відправки, ні запису); s₁ немає → теж нічого", () => {
    const none = { send: false, write: { op: "none" } };
    expect(restAlarmDecision(s0, { ...s0, gen: 2, rows: 5 }, facts())).toEqual(none);
    expect(restAlarmDecision(s0, { ...s0, gen: 2, rows: 5 }, facts({ rowCount: 5 }))).toEqual(none);
    expect(restAlarmDecision(s0, null, facts())).toEqual(none);
    expect(restAlarmDecision(s0, null, facts({ workout: null }))).toEqual(none);
  });
  it("P5.1.23: s₀ = { gen: 1 }, s₁ — нового arm після cancel (gen 2, ті самі rows і етап) → нічого", () => {
    expect(restAlarmDecision(s0, { ...s0, gen: 2, dueAt: NOW + 90_000 }, facts())).toEqual({ send: false, write: { op: "none" } });
  });
  it("інший етап у s₁ (той самий gen) → нічого", () => {
    expect(restAlarmDecision(s0, { ...s0, stage: 2 }, facts())).toEqual({ send: false, write: { op: "none" } });
  });
});

describe("restPosition", () => {
  const slots = [
    { id: 10, sets: 2 },
    { id: 11, sets: 3 },
  ];
  it("перший слот, де рядків менше за sets; done і перша фактична вправа", () => {
    expect(restPosition(slots, [])).toMatchObject({ index: 0, done: 0, firstExerciseId: null });
    expect(restPosition(slots, [{ programExerciseId: 10, exerciseId: 7 }])).toMatchObject({ index: 0, done: 1, firstExerciseId: 7 });
    const full = [
      { programExerciseId: 10, exerciseId: 7 },
      { programExerciseId: 10, exerciseId: 7 },
    ];
    expect(restPosition(slots, full)).toMatchObject({ index: 1, done: 0, slot: { id: 11 } });
    expect(restPosition(slots, [...full, ...[1, 2, 3].map(() => ({ programExerciseId: 11, exerciseId: 9 }))])).toBeNull();
  });
});

describe("тексти (розділ 5) і HH:MM", () => {
  it("знімки текстів 5.1", () => {
    expect(restHint("10:42")).toBe("⏱ Відпочинок до 10:42");
    expect(restRemind1Set("Жим лежачи", 2, 3)).toBe("⏰ Відпочинок минув — пора: Жим лежачи, підхід 2/3");
    expect(restRemind1Next("Тяга верхнього блока", 3, 5)).toBe("⏰ Відпочинок минув — наступна вправа: Тяга верхнього блока (вправа 3/5)");
    expect(restRemind1Set("A <b> & B", 1, 2)).toBe("⏰ Відпочинок минув — пора: A &lt;b&gt; &amp; B, підхід 1/2");
    expect(withRestHint("екран\nрядок", "07:05")).toBe("екран\nрядок\n⏱ Відпочинок до 07:05");
  });
  it("restHhmm: локальний час за tz, секунди відкидаються, літній/зимовий час", () => {
    expect(restHhmm(Date.UTC(2026, 10, 30, 8, 42, 10), "Europe/Kyiv")).toBe("10:42"); // UTC+2
    expect(restHhmm(Date.UTC(2026, 6, 1, 8, 42, 59), "Europe/Kyiv")).toBe("11:42"); // UTC+3
    expect(restHhmm(Date.UTC(2026, 10, 30, 23, 5, 0), "Europe/Kyiv")).toBe("01:05");
    expect(restHhmm(Date.UTC(2026, 10, 30, 8, 42, 10), "America/New_York")).toBe("03:42");
  });
});
