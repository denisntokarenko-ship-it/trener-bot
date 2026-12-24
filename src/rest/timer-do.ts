// Таймер відпочинку (docs/spec/phase-5.md, розділи 1–4): Durable Object, одна інстанція на користувача
// (`idFromName(String(userId))`). Джерело правди — D1: DO лише будить і перевіряє, у D1 нічого не пише.
// Рішення «що робити» — чисті функції src/domain/rest.ts; тут — сховище DO, читання D1 через repo і відправка.
import { DurableObject } from "cloudflare:workers";
import { hasAccess } from "../access";
import type { InlineKeyboard } from "grammy";
import { restRemind1Next, restRemind1Set, restRemind2Next, restRemind2Set, withRestReminder } from "../bot/texts";
import { createWorkoutFlow } from "../bot/workout-flow";
import { NOVELTY_ENABLED, TELEGRAM_SEND_TIMEOUT_MS } from "../config";
import { createDb } from "../db/client";
import { createRepo } from "../db/repo";
import { isPremature, restAlarmDecision, restPosition, sameScreen, settleLive, slotOrder, type RestFacts, type RestScreen, type RestState, type ScreenView } from "../domain/rest";
import type { Env } from "../env";
import { deleteMessage, removeKeyboard, sendMessage } from "../reminders";

/** Ключ стану поточного відпочинку. */
const STATE = "t";
/** Лічильник постановок: монотонний на все життя об'єкта, `cancel` його не скидає (ABA, рев'ю 5.0, В1). */
const GEN = "g";
/** Повідомлення з кнопками поточного відпочинку (`RestScreen`): живе й після етапу 2, знімає `cancel`. */
const SCREEN = "s";

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

export interface ArmInput {
  userId: number;
  workoutId: number;
  rows: number;
  dueAt: number;
  messageId?: number;
}

/** Нагадування: `keyboard` є — це екран вправи, що заміняє попереднє повідомлення з кнопками. */
interface Reminder {
  text: string;
  keyboard?: InlineKeyboard;
}

export class RestTimer extends DurableObject<Env> {
  /** Годинник alarm (Фаза 6, розділ 5): прод — Date.now; тести ставлять `i.clock = () => T` у runInDurableObject. */
  clock: () => number = Date.now;
  /** Новизна (Фаза 7); тести вмикають так само, як годинник. */
  noveltyEnabled: boolean = NOVELTY_ENABLED;

  /** Нова постановка: `g + 1` → `t` етапу 1 → alarm на `dueAt` (поверх наявного — замінює). */
  async arm(a: ArmInput): Promise<void> {
    if (!isId(a.userId) || !isId(a.workoutId) || !Number.isSafeInteger(a.rows) || a.rows < 0 || !Number.isSafeInteger(a.dueAt)) {
      throw new RangeError("rest timer: bad arm input");
    }
    const gen = ((await this.ctx.storage.get<number>(GEN)) ?? 0) + 1;
    await this.ctx.storage.put(GEN, gen);
    const t: RestState = { v: 1, userId: a.userId, workoutId: a.workoutId, rows: a.rows, gen, stage: 1, dueAt: a.dueAt };
    await this.ctx.storage.put(STATE, t);
    const messageId = isId(a.messageId) ? a.messageId : null;
    const old = await this.ctx.storage.get<RestScreen>(SCREEN);
    const { keep, drop } = settleLive(old?.live ?? [], messageId);
    const s: RestScreen = { gen, rev: 0, workoutId: a.workoutId, messageId, view: null, live: keep };
    await this.ctx.storage.put(SCREEN, s);
    await this.ctx.storage.setAlarm(a.dueAt);
    await this.strip(a.userId, drop);
  }

  /** Повідомлення з кнопками змінилось під час відпочинку. Без постановки для цього тренування — нічого. */
  async screen(a: { userId: number; workoutId: number; messageId: number; view: ScreenView | null }): Promise<void> {
    const s = await this.ctx.storage.get<RestScreen>(SCREEN);
    if (!s || s.workoutId !== a.workoutId || !isId(a.messageId) || !isId(a.userId)) return;
    const { keep, drop } = settleLive(s.live ?? [], a.messageId);
    await this.ctx.storage.put(SCREEN, { ...s, rev: s.rev + 1, messageId: a.messageId, view: a.view, live: keep });
    await this.strip(a.userId, drop);
  }

  /**
   * Людина на екрані, якого таймер не надсилав: у його нагадувань прибрати кнопки (рев'ю RS, ВП1). Стан уже записано
   * до цього I/O, тож паралельні виклики бачать порожній `live`. Невдача лише логується.
   */
  private async strip(userId: number, ids: readonly number[]): Promise<void> {
    const token = this.env.TELEGRAM_BOT_TOKEN;
    if (!token) return;
    for (const id of ids) {
      const res = await removeKeyboard(token, userId, id, (input, init) => fetch(input, init), TELEGRAM_SEND_TIMEOUT_MS);
      if (!res.ok) console.warn("rest_reminder_keyboard_failed", { status: res.status });
    }
  }

  /** Зняти відпочинок; `g` лишається. Повторний виклик — без помилки. */
  async cancel(): Promise<void> {
    await this.ctx.storage.delete(STATE);
    await this.ctx.storage.delete(SCREEN);
    await this.ctx.storage.deleteAlarm();
  }

  /** Обробник за розділом 4. До захоплення етапу (крок 5) помилка D1 летить далі — платформа повторить; після — не кидає. */
  async alarm(): Promise<void> {
    // 1. Стан.
    const s0 = await this.ctx.storage.get<RestState>(STATE);
    if (!s0) return;
    const now = this.clock();
    // 2. Передчасний запуск (повтор доставки після успішного етапу): лише переставити alarm.
    if (isPremature(now, s0.dueAt)) {
      await this.ctx.storage.setAlarm(s0.dueAt);
      return;
    }
    // 3. D1 через repo за s₀.userId; нагадування — теж тут, щоб між повторним читанням і записом не було зовнішнього I/O.
    const screen0 = (await this.ctx.storage.get<RestScreen>(SCREEN)) ?? null;
    const { facts, message } = await this.load(s0, now, screen0?.view ?? null);
    // 4–5. Рішення й захоплення етапу: повторне читання й запис — без зовнішнього I/O між ними.
    const s1 = (await this.ctx.storage.get<RestState>(STATE)) ?? null;
    const d = restAlarmDecision(s0, s1, facts);
    if (d.write.op === "delete") await this.ctx.storage.delete(STATE);
    else if (d.write.op === "put") {
      await this.ctx.storage.put(STATE, d.write.state);
      await this.ctx.storage.setAlarm(d.write.state.dueAt);
    }
    // 6. Відправка. Після кроку 5 обробник не кидає: щонайбільше одне повідомлення на етап.
    if (!d.send || message === null) return;
    try {
      const token = this.env.TELEGRAM_BOT_TOKEN;
      const res = token
        ? await sendMessage(token, s0.userId, message.text, (input, init) => fetch(input, init), TELEGRAM_SEND_TIMEOUT_MS, message.keyboard)
        : ({ ok: false, definite: true, status: null } as const);
      if (res.ok) {
        // Спершу новий екран, потім видалення старого: при будь-якому збої людина не лишається без кнопок.
        if (token && message.keyboard) await this.replaceScreen(token, s0.userId, screen0, res.messageId);
        return;
      }
      console.warn("rest_reminder_not_sent", { status: res.status });
      if (res.status === 403) {
        // Бот заблоковано — наступного етапу не буде. Стан нового `arm` (інший gen) не чіпаємо.
        const s2 = await this.ctx.storage.get<RestState>(STATE);
        if (s2 && s2.gen === s0.gen) {
          await this.ctx.storage.delete(STATE);
          await this.ctx.storage.delete(SCREEN);
          await this.ctx.storage.deleteAlarm();
        }
      }
    } catch (e) {
      console.warn("rest_reminder_not_sent", { status: null, error: errorName(e) });
    }
  }

  /**
   * Новий екран надіслано: запамʼятати його й видалити попередній. Якщо за час відправки людина щось натиснула
   * (`arm`, `cancel`, `screen`) — нічого не видаляємо й не пишемо, а в того з двох екранів, яким вона не користується,
   * прибираємо кнопки (рев'ю RS, В2). Невдача прибирання лише логується. Надіслане з кнопками потрапляє в `live`.
   */
  private async replaceScreen(token: string, userId: number, before: RestScreen | null, sentId: number | null): Promise<void> {
    const after = (await this.ctx.storage.get<RestScreen>(SCREEN)) ?? null;
    if (!before) return; // стан без `s` (поставлено до появи ключа): що прибирати — невідомо
    if (!sameScreen(before, after)) {
      // Натиснула вже на новому — зайвий старий, а новий тепер її екран і нагадування таймера; інакше зайвий щойно надісланий.
      const onSent = after !== null && sentId !== null && after.messageId === sentId;
      if (onSent) await this.ctx.storage.put(SCREEN, { ...after, live: [...(after.live ?? []).filter((id) => id !== before.messageId), sentId] });
      await this.strip(userId, [onSent ? before.messageId : sentId].filter(isId));
      return;
    }
    const prev = before.messageId;
    // `prev` лишається в `live`, поки його видаляємо: натискання на ньому в цьому вікні не прибирає кнопок нагадування.
    const live = [...new Set([...(before.live ?? []), ...[prev, sentId].filter(isId)])];
    await this.ctx.storage.put(SCREEN, { ...before, messageId: sentId, live });
    if (prev === null || prev === sentId) return;
    const del = await deleteMessage(token, userId, prev, (input, init) => fetch(input, init), TELEGRAM_SEND_TIMEOUT_MS);
    if (!del.ok) console.warn("rest_reminder_delete_failed", { status: del.status });
    // Вікно put → delete (рев'ю RS, ВП1): людина натиснула на `prev`, і його видалено разом з її вибором — відстежувати
    // знову нагадування, яке точно є в чаті. І при збої delete: таймаут не каже, чи `prev` вцілів, а вцілілий `prev`
    // наступним натисканням сам прибере кнопки нагадування (`settleLive`). Повторне читання й запис — без I/O між ними.
    const s2 = await this.ctx.storage.get<RestScreen>(SCREEN);
    if (!s2) return;
    const repoint = s2.messageId === prev && isId(sentId);
    await this.ctx.storage.put(SCREEN, { ...s2, live: (s2.live ?? []).filter((id) => id !== prev), ...(repoint ? { messageId: sentId } : {}) });
  }

  /** Крок 3: тренування, його рядки, позиція (і нагадування етапу `s₀.stage` за нею), вимикач, доступ (`hasAccess` на `now`). */
  private async load(s0: RestState, now: number, view: ScreenView | null): Promise<{ facts: RestFacts; message: Reminder | null }> {
    const repo = createRepo(createDb(this.env.DB));
    const workout = await repo.getWorkout(s0.userId, s0.workoutId);
    const sets = workout ? await repo.getWorkoutSets(s0.userId, workout.id) : [];
    const day = workout ? await repo.getWorkoutDay(s0.userId, workout) : null;
    const pos = day ? restPosition(day.slots, sets) : null;
    const remindersOn = await repo.getRestReminders(s0.userId);
    const [remindSet, remindNext] = s0.stage === 1 ? [restRemind1Set, restRemind1Next] : [restRemind2Set, restRemind2Next];
    let message: Reminder | null = null;
    if (workout && day && pos) {
      // Той самий екран, що й у /trening; назва в рядку «⏰» — вправа, яка на ньому (заміна, обрана на екрані, теж).
      const screen = await createWorkoutFlow(repo, () => now, undefined, this.noveltyEnabled).exerciseScreen(s0.userId, workout, day, sets, view);
      if (screen) {
        const order = slotOrder(day.slots, pos.slot.id);
        const line = pos.done > 0 ? remindSet(screen.exerciseName, pos.done + 1, pos.slot.sets) : remindNext(screen.exerciseName, order.index + 1, order.count);
        // Чекаємо вагу текстом: підказку вводу не заміняємо й не видаляємо — лише коротке нагадування, як раніше.
        message = workout.awaitInput === null ? { text: withRestReminder(line, screen.text), keyboard: screen.keyboard } : { text: line };
      }
    }
    return {
      facts: {
        now,
        workout: workout ? { status: workout.status, startedAt: workout.startedAt } : null,
        rowCount: sets.length,
        hasPosition: pos !== null,
        remindersOn,
        allowed: await hasAccess(this.env, repo, s0.userId, now),
      },
      message,
    };
  }
}
