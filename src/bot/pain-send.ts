// Доставка Е1 й Е2 «Болить» (docs/spec/phase-8-pain.md, розділ 2): текст із 103 має дійти, навіть коли Telegram відмовляє
// чи висить. Дві спроби, тоді спливне вікно на саме натискання, тоді ще одна спроба. Дубль кращий за тишу.
import { GrammyError, type Context } from "grammy";
import { PAIN_RETRY_MAX_S, TELEGRAM_SEND_TIMEOUT_MS } from "../config";
import { PAIN_ALERT } from "./texts";

/** Тип сигналу в grammY - з пакета для Node, у Workers це той самий об'єкт. */
export type Signal = NonNullable<Parameters<Context["reply"]>[2]>;

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Один виклик Telegram не довше за TELEGRAM_SEND_TIMEOUT_MS: зависле з'єднання не має тримати решту. */
export async function limited<T>(run: (signal: Signal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(controller.signal as unknown as Signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("telegram timeout"));
          controller.abort();
        }, TELEGRAM_SEND_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Результат, але чекаємо не довше за `ms`: пізніше - undefined (сам проміс триває, його тримає waitUntil). */
export async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Скільки чекати перед наступною спробою; Telegram просить забагато - не чекаємо, є інший канал. */
function pauseMs(e: unknown): number {
  const s = e instanceof GrammyError && e.error_code === 429 ? (e.parameters.retry_after || 1) : 0;
  return s <= PAIN_RETRY_MAX_S ? s * 1000 : 0;
}

export interface Delivery<T> {
  /** Що повернула вдала відправка; null - сам текст не дійшов. */
  sent: T | null;
  /** На натискання вже відповіли спливним вікном. */
  alerted: boolean;
}

/** Не кидає, доки людина побачила хоч щось або заблокувала бота; інакше - виняток: вебхук віддасть 500, Telegram повторить. */
export async function deliver<T>(ctx: Context, send: (signal: Signal) => Promise<T>): Promise<Delivery<T>> {
  let alerted = false;
  let last: unknown;
  for (const attempt of [1, 2, 3]) {
    // Вікно зі 103 - одразу після другої відмови: пауза, яку просить Telegram, його не відкладає.
    if (attempt === 3) {
      alerted = await limited((signal) => ctx.answerCallbackQuery({ text: PAIN_ALERT, show_alert: true }, signal)).then(() => true, () => false);
    }
    if (attempt > 1) await new Promise((r) => setTimeout(r, pauseMs(last)));
    try {
      return { sent: await limited(send), alerted };
    } catch (e) {
      last = e;
      console.warn("pain_send_failed", { attempt, error: errorName(e) });
      if (e instanceof GrammyError && e.error_code === 403) return { sent: null, alerted }; // бота заблоковано
    }
  }
  if (!alerted) throw last;
  return { sent: null, alerted };
}
