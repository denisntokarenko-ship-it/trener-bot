// Таймер відпочинку (docs/spec/phase-5.md): чисті рішення без I/O і без Date.now — час параметром.
// Що робити, вирішує цей модуль; Durable Object (src/rest/timer-do.ts) лише читає, пише свій стан і шле.
import { REST_ACCESSORY_SEC, REST_BETWEEN_EXTRA_SEC, REST_COMPOUND_SEC, REST_EARLY_MS, REST_REMIND2_AFTER_SEC, STALE_AFTER_MS } from "../config";
import { localParts } from "./time";

/** Що людина вже обрала на екрані вправи (кнопки −1/+1, вага, заміна, техніка), щоб нагадування-екран цього не скинуло. */
export interface ScreenView {
  /** Слот (`program_exercises.id`) і номер підходу, для яких обрано; на іншій позиції вибір не діє. */
  p: number;
  n: number;
  e: number;
  /** Вага в десятих кг. */
  g?: number;
  r?: number;
  cues?: boolean;
}

/** Порт для бота: `src/bot/**` не знає класу DO (розділ 2, «Порт для бота»). */
export interface RestTimerPort {
  /** `messageId` — повідомлення з кнопками, на якому натиснули ✅: його замінить нагадування. */
  arm(userId: number, a: { workoutId: number; rows: number; dueAt: number; messageId?: number }): Promise<void>;
  cancel(userId: number): Promise<void>;
  /** Під час відпочинку повідомлення з кнопками змінилось (нове або відредаговане). Без `arm` — нічого. */
  screen(userId: number, a: { workoutId: number; messageId: number; view: ScreenView | null }): Promise<void>;
}

/** Повідомлення з кнопками поточного відпочинку: ключ `s` сховища DO. */
export interface RestScreen {
  /** `gen` постановки; `rev` росте з кожним `screen` — alarm після відправки бачить, чи людина щось натиснула. */
  gen: number;
  rev: number;
  workoutId: number;
  messageId: number | null;
  view: ScreenView | null;
  /**
   * Повідомлення з кнопками, які прибере сам таймер: його нагадування й попередній екран, поки йде його видалення
   * (рев'ю RS, ВП1). Немає — стан записано до появи поля.
   */
  live?: number[];
}

/**
 * Натискання (або новий екран) на `messageId`: якщо це не повідомлення таймера, усі його повідомлення з кнопками —
 * зайві (`drop`), людина вже на іншому екрані. `messageId` невідомий — нічого не змінюємо.
 */
export function settleLive(live: readonly number[], messageId: number | null): { keep: number[]; drop: number[] } {
  if (messageId === null || live.includes(messageId)) return { keep: [...live], drop: [] };
  return { keep: [], drop: [...live] };
}

/** Чи можна видаляти попереднє повідомлення: після відправки стан той самий, що й до неї (ні нового `arm`, ні `cancel`, ні натискань). */
export function sameScreen(before: RestScreen | null, after: RestScreen | null): boolean {
  return before !== null && after !== null && before.gen === after.gen && before.rev === after.rev;
}

/** Стан DO під ключем `t` (розділ 2). */
export interface RestState {
  v: 1;
  userId: number;
  workoutId: number;
  /** Рядків `workout_sets` тренування одразу після ✅, що поставив таймер. */
  rows: number;
  /** Номер постановки з монотонного лічильника `g`. */
  gen: number;
  /** Етап, який виконає наступний alarm: 1 — нагадування 1, 2 — нагадування 2 (5.2). */
  stage: number;
  /** UTC мс, на коли поставлено alarm етапу. */
  dueAt: number;
}

/** Момент кінця відпочинку: `compound` — 120 с, інше (і `NULL`) — 90 с; ✅, що завершило слот, — ще +30 с. */
export function restDueAt(now: number, kind: string | null | undefined, between: boolean): number {
  return now + (kind === "compound" ? REST_COMPOUND_SEC : REST_ACCESSORY_SEC) * 1000 + (between ? REST_BETWEEN_EXTRA_SEC * 1000 : 0);
}

/** Крок 2: alarm раніше за `dueAt − REST_EARLY_MS` — повтор доставки після успішного етапу; лише переставити alarm. */
export function isPremature(now: number, dueAt: number): boolean {
  return now < dueAt - REST_EARLY_MS;
}

/** Що alarm прочитав з D1 на кроці 3 (за `s₀.userId`). */
export interface RestFacts {
  now: number;
  /** Тренування `s₀.workoutId` цього користувача; немає — null. */
  workout: { status: string; startedAt: number } | null;
  /** Рядків `workout_sets` тренування зараз. */
  rowCount: number;
  /** Є поточна позиція (слот, де рядків менше за `sets`). */
  hasPosition: boolean;
  /** Доступ за `hasAccess` (src/access.ts): учасник або активний гість. */
  allowed: boolean;
  /** `users.rest_reminders` (5.2): вимкнено — тиша. */
  remindersOn: boolean;
}

/** Крок 4: «стоп», якщо хоч одна умова не виконана; інакше — надіслати етап `s₀.stage`. */
export function restVerdict(s0: RestState, f: RestFacts): "send" | "stop" {
  const w = f.workout;
  if (!w || w.status !== "active") return "stop";
  // Та сама умова, що в abandonStale: `startedAt < now − STALE_AFTER_MS` — закинуте; рівно 4 год — ще активне.
  if (w.startedAt < f.now - STALE_AFTER_MS) return "stop";
  if (f.rowCount !== s0.rows) return "stop";
  if (!f.hasPosition) return "stop";
  if (!f.remindersOn) return "stop";
  if (!f.allowed) return "stop";
  return "send";
}

export type RestWrite = { op: "none" } | { op: "delete" } | { op: "put"; state: RestState };

/**
 * Кроки 4–5: рішення з фактів і захоплення етапу. `s1` — повторне читання `t` після D1.
 * `s1` немає чи інша постановка/етап → нічого (стан уже належить новому `arm`): ні відправки, ні запису.
 * Стоп → видалити `t`. Надіслати етап 1 → до відправки перейти на етап 2 через `REST_REMIND2_AFTER_SEC` від `dueAt₁`
 * (не від `now`: запізнілий alarm не зсуває другого нагадування). Надіслати етап 2 → видалити `t`: далі тиша.
 */
export function restAlarmDecision(s0: RestState, s1: RestState | null, f: RestFacts): { send: boolean; write: RestWrite } {
  if (!s1 || s1.gen !== s0.gen || s1.stage !== s0.stage) return { send: false, write: { op: "none" } };
  if (restVerdict(s0, f) === "stop") return { send: false, write: { op: "delete" } };
  if (s0.stage === 1) return { send: true, write: { op: "put", state: { ...s0, stage: 2, dueAt: s0.dueAt + REST_REMIND2_AFTER_SEC * 1000 } } };
  return { send: true, write: { op: "delete" } };
}

/** Позиція для тексту нагадування: перший слот, де рядків менше за `sets` (як екран /trening). */
export function restPosition<S extends { id: number; sets: number }>(
  slots: readonly S[],
  rows: readonly { programExerciseId: number; exerciseId: number }[],
): { index: number; slot: S; done: number; firstExerciseId: number | null } | null {
  for (const [index, slot] of slots.entries()) {
    const mine = rows.filter((r) => r.programExerciseId === slot.id);
    if (mine.length < slot.sets) return { index, slot, done: mine.length, firstExerciseId: mine[0]?.exerciseId ?? null };
  }
  return null;
}

/** «Вправа i з m» (i — з нуля): слоти, прибрані на сьогодні (0 підходів), не рахуються. */
export function slotOrder(slots: readonly { id: number; sets: number }[], id: number): { index: number; count: number } {
  const today = slots.filter((s) => s.sets > 0);
  return { index: today.findIndex((s) => s.id === id), count: today.length };
}

/** `HH:MM` моменту `utcMs` у `tz` для підказки на екрані; секунди відкидаються. */
export function restHhmm(utcMs: number, tz: string): string {
  const { minutes } = localParts(utcMs, tz);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
