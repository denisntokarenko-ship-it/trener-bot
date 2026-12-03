// Цільовий пульс розминки (src/domain/warmup.ts, docs/spec/phase-1-flow.md, «Розминка»).
import { describe, expect, it } from "vitest";
import { ageFromBirthYear, warmupPulse } from "../src/domain/warmup";

describe("ageFromBirthYear: вік = рік локальної дати − рік народження", () => {
  it("звичайний випадок і межі анкети (14 і 80 років)", () => {
    expect(ageFromBirthYear(1996, 2026)).toBe(30);
    expect(ageFromBirthYear(2012, 2026)).toBe(14);
    expect(ageFromBirthYear(1946, 2026)).toBe(80);
  });
  it("рік переходить — вік росте на 1 (до і після 1 січня локального року)", () => {
    expect(ageFromBirthYear(1996, 2025)).toBe(29);
    expect(ageFromBirthYear(1996, 2026)).toBe(30);
  });
  it("року народження немає → null", () => {
    expect(ageFromBirthYear(null, 2026)).toBeNull();
    expect(ageFromBirthYear(undefined, 2026)).toBeNull();
  });
  it("нульовий або від'ємний вік (рік народження ≥ поточного) → null, не нісенітниця", () => {
    expect(ageFromBirthYear(2026, 2026)).toBeNull();
    expect(ageFromBirthYear(2030, 2026)).toBeNull();
  });
});

describe("warmupPulse: зона 1 = 50–60 % від (220 − вік)", () => {
  it("вік 30: максимум 190 → 95–114", () => {
    expect(warmupPulse(30)).toEqual({ min: 95, max: 114, byAge: true });
  });
  it("вік 14 і 80 (межі анкети)", () => {
    expect(warmupPulse(14)).toEqual({ min: 103, max: 124, byAge: true });
    expect(warmupPulse(80)).toEqual({ min: 70, max: 84, byAge: true });
  });
  it("округлення — Math.round обох меж (вік 29: 95,5 → 96; 114,6 → 115)", () => {
    expect(warmupPulse(29)).toEqual({ min: 96, max: 115, byAge: true });
  });
  it("віку немає → загальний орієнтир 100–120", () => {
    expect(warmupPulse(null)).toEqual({ min: 100, max: 120, byAge: false });
  });
});
