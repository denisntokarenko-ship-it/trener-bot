// Новизна без втрати прогресу (docs/spec/phase-7.md). Зараз тут лише дані каталогу (7.1); рушій дописує 7.2.
import type { Pattern } from "./plan";

/** Пул замін і свіжих вправ (`exercises.pool`): патерни плану й руки, яких у CHECK `pattern` немає. */
export type Pool = Pattern | "arms";

/**
 * Драбина ваги тіла: slug → наступна, складніша вправа того самого пулу (phase-7-catalog.md). Константа, а не
 * стовпець: SQL її не читає, а FK таблиці на саму себе ламає відновлення дампу.
 */
export const HARDER: Readonly<Record<string, string>> = {
  "push-up": "decline-push-up",
  "decline-push-up": "dips",
  "glute-bridge": "single-leg-glute-bridge",
  "single-leg-glute-bridge": "barbell-hip-thrust",
  "dead-bug": "lying-leg-raise",
  "lying-leg-raise": "hanging-knee-raise",
  "hanging-knee-raise": "hanging-leg-raise",
  "hanging-leg-raise": "toes-to-bar",
  "chin-up": "pull-up",
};
