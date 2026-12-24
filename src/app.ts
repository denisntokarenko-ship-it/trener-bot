// Порядок обробки запиту — phase-0.md, «Порядок обробки запиту». Кроки 1–4 не пишуть у БД і не кличуть Telegram.
import { BotError } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { hasAccess, isMember, memberIds, privateSenderId, secretMatches } from "./access";
import { createBot, replyFailure } from "./bot/bot";
import { isPainStopCb, painStop, parsePainCb } from "./bot/pain-view";
import { INVITE_INVALID } from "./bot/texts";
import { GUEST_ACCESS_UNTIL_MS, GUESTS_MAX, TELEGRAM_SEND_TIMEOUT_MS } from "./config";
import { WEBHOOK_PATH } from "./constants";
import { createDb } from "./db/client";
import { createRepo, type Repo } from "./db/repo";
import { INVITE_CODE_LENGTH, START_PARAM_RE, inviteHash } from "./domain/invite";
import { sendMessage } from "./reminders";
import type { Env } from "./env";
import type { RestTimerPort } from "./domain/rest";
import { restTimerPort } from "./rest/port";

export { WEBHOOK_PATH };
const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";

/** Крок 6. Отримує розібраний апдейт і сире тіло. */
export type UpdateHandler = (update: Update, body: string) => Promise<void>;

const ok = () => new Response(null, { status: 200 });

/** Для логу — лише ім'я помилки; BotError grammY розгортаємо до справжньої причини. */
function errorName(err: unknown): string {
  const cause = err instanceof BotError ? err.error : err;
  return cause instanceof Error ? cause.name : typeof cause;
}

/** Скільки секунд тік крону живе в кеші ізоляту: `/health` публічний, а мінутна точність `cron=Nm` від 30 с не страждає (Д8 рев'ю 2.3). */
export const HEALTH_CACHE_MS = 30_000;
let healthCache: { db: D1Database; at: number; tick: { tickAt: number; okAt: number | null } | null } | undefined;
/** Скидає кеш `/health` (тести: БД між тестами та «годинник» змінюються). */
export function resetHealthCache(): void {
  healthCache = undefined;
}

/**
 * Для `/health`: `cron=7m ok=7m` — вік останнього тіку й останнього тіку без помилок (тік, що впав, «живим» не виглядає).
 * Тіку ще не було чи D1 недоступна — `cron=?`; безпомилкового ще не було — `ok=?`. Health лишається 200.
 * Тік читається з D1 не частіше за раз на `HEALTH_CACHE_MS` на ізолят (кешується сирий момент, вік рахується від поточного `nowMs`);
 * помилку читання не кешуємо — відновлення D1 видно одразу.
 */
async function cronAge(env: Env, nowMs: number): Promise<string> {
  const age = (at: number | null | undefined): string => (at == null ? "?" : `${Math.max(0, Math.floor((nowMs - at) / 60_000))}m`);
  try {
    const c = healthCache;
    let tick: { tickAt: number; okAt: number | null } | null;
    if (c && c.db === env.DB && nowMs >= c.at && nowMs - c.at < HEALTH_CACHE_MS) tick = c.tick;
    else {
      tick = await createRepo(createDb(env.DB)).getCronTick();
      healthCache = { db: env.DB, at: nowMs, tick };
    }
    return `cron=${age(tick?.tickAt)} ok=${age(tick?.okAt)}`;
  } catch {
    return "cron=? ok=?";
  }
}

/**
 * Версія деплою для `/health` (рев'ю 2.5, В1): `v=<8 символів id версії Worker>` з binding `CF_VERSION_METADATA` — id версії, яку Cloudflare
 * справді виконує (збігається з `wrangler versions list`), а не довільне `--message`. Якщо деплой зроблено з `--tag` (напр. git sha) — додається й `tag=`.
 * Binding немає (локально/тести без нього) — порожній рядок: старий формат відповіді не змінюється.
 */
export function versionSuffix(env: Env): string {
  const m = env.CF_VERSION_METADATA;
  if (!m || typeof m.id !== "string" || m.id === "") return "";
  const id = m.id.replace(/[^0-9a-zA-Z-]/g, "").slice(0, 8);
  const tag = typeof m.tag === "string" && /^[\w.-]{1,40}$/.test(m.tag) ? ` tag=${m.tag}` : "";
  return id === "" ? "" : ` v=${id}${tag}`;
}

/**
 * Шлях запрошення для відправника без доступу (phase-6.md, розділ 4, кроки 4.3–4.6). Лише `/start <параметр>` від учасників
 * непорожнього секрету; решта — тиша без записів. Дедуп — до погашення (Г5). Лог — лише `{ invite }`, без коду й тексту (N9).
 * Повертає true — погашено, апдейт іде в обробник (крок 6).
 */
async function redeemPath(update: Update, sender: number, env: Env, repo: Repo, nowMs: number, fetchFn: typeof fetch): Promise<boolean> {
  const text = update.message?.text;
  if (typeof text !== "string" || memberIds(env).size === 0) return false;
  const m = START_PARAM_RE.exec(text);
  if (!m) return false;
  // 4.4. Дедуп до погашення: повтор доставки того самого update_id не дає другої відповіді.
  if (!(await repo.markUpdateProcessed(update.update_id, nowMs))) return false;
  const param = m[1]!;
  // 4.5. Усі умови разом; 4.6 — будь-який виняток погашення: лише лог, без відповіді (batch відкочено, код не витрачено).
  let redeemed: boolean;
  try {
    redeemed = nowMs < GUEST_ACCESS_UNTIL_MS && param.length === INVITE_CODE_LENGTH && (await repo.redeemInvite(sender, await inviteHash(param), nowMs, GUEST_ACCESS_UNTIL_MS, GUESTS_MAX));
  } catch {
    console.error({ invite: "error" });
    return false;
  }
  if (redeemed) {
    console.log({ invite: "ok" });
    return true;
  }
  console.log({ invite: "invalid" });
  // Один текст на всі причини; без grammY і без рядка users.
  if (env.TELEGRAM_BOT_TOKEN) await sendMessage(env.TELEGRAM_BOT_TOKEN, sender, INVITE_INVALID, fetchFn, TELEGRAM_SEND_TIMEOUT_MS);
  return false;
}

export async function handleRequest(
  request: Request,
  env: Env,
  handler: UpdateHandler,
  now: () => number = Date.now,
  opts: { fetch?: typeof fetch } = {},
): Promise<Response> {
  const { pathname } = new URL(request.url);

  // 1. Метод і шлях.
  if (pathname === "/health") {
    return request.method === "GET" ? new Response(`ok ${await cronAge(env, now())}${versionSuffix(env)}`) : new Response("Not Found", { status: 404 });
  }
  if (pathname !== WEBHOOK_PATH) return new Response("Not Found", { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  // 2. Секрет.
  if (!secretMatches(request.headers.get(SECRET_HEADER), env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response(null, { status: 401 });
  }

  // 3. Тіло.
  const body = await request.text();
  let update: Update;
  try {
    update = JSON.parse(body) as Update;
  } catch {
    return ok();
  }
  if (typeof update !== "object" || update === null || !Number.isSafeInteger(update.update_id)) return ok();

  // 4. Відправник: лише приватний чат і доступ (src/access.ts: учасник або активний гість). Тіло нестандартної форми ({"message":1}) — як чужий.
  let sender: number | undefined;
  try {
    sender = privateSenderId(update);
  } catch {
    return ok();
  }
  if (sender === undefined || !Number.isSafeInteger(sender)) return ok();
  const nowMs = now();
  const repo = createRepo(createDb(env.DB));
  const fetchFn = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const stopData = update.callback_query?.data;
  /**
   * 🛑 «Болить», а база лежить ще до обробника: сталий текст із 103 шлемо одразу (phase-8-pain.md, P8.2.4). Кнопку людина
   * мала лише від бота, даних у тексті немає, тож доступ тут не вирішує. Не дійшло - виняток летить далі, Telegram повторить.
   */
  const orStop = async <T>(run: () => Promise<T>): Promise<T | "stopped"> => {
    try {
      return await run();
    } catch (e) {
      if (!isPainStopCb(stopData) || !env.TELEGRAM_BOT_TOKEN) throw e;
      const s = painStop(parsePainCb(stopData!));
      if (!(await sendMessage(env.TELEGRAM_BOT_TOKEN, sender, s.text, fetchFn, TELEGRAM_SEND_TIMEOUT_MS, s.keyboard)).ok) throw e;
      console.warn("pain_stop_failed", { step: "webhook", error: errorName(e) });
      return "stopped";
    }
  };
  // 4.7: виняток D1 у hasAccess летить далі — Worker відповідає 500, Telegram повторить.
  const access = await orStop(() => hasAccess(env, repo, sender, nowMs));
  if (access === "stopped") return ok();
  if (!access) {
    // 4.3–4.6: шлях запрошення; погашено — одразу крок 6 (дедуп уже зроблено в 4.4).
    if (!(await redeemPath(update, sender, env, repo, nowMs, fetchFn))) return ok();
    return runHandler(update, body, handler);
  }

  // 5. Дедуп (at-most-once): рядок лишається, навіть якщо обробник упаде.
  const first = await orStop(() => repo.markUpdateProcessed(update.update_id));
  if (first !== true) return ok();
  return runHandler(update, body, handler);
}

async function runHandler(update: Update, body: string, handler: UpdateHandler): Promise<Response> {
  // 6. Обробник.
  try {
    await handler(update, body);
  } catch (err) {
    console.error("update failed", { update_id: update.update_id, error: errorName(err) });
  }
  return ok();
}

/** Рев'ю 5.1, Д3: binding `REST_TIMER` не успадковується env-блоками — його відсутність вимикає таймер; кажемо про це один раз на ізолят. */
let restUnboundWarned = false;
/** Скидає позначку «вже попереджено» (тести). */
export function resetRestUnboundWarning(): void {
  restUnboundWarned = false;
}

function restPortFor(env: Env, explicit: RestTimerPort | undefined): RestTimerPort | undefined {
  if (explicit) return explicit;
  if (env.REST_TIMER) return restTimerPort(env.REST_TIMER);
  if (!restUnboundWarned) {
    restUnboundWarned = true;
    console.warn("rest_timer_unbound");
  }
  return undefined;
}

// getMe — один раз на ізолят: далі botInfo передається новим Bot без звернення до Telegram.
let cachedBotInfo: UserFromGetMe | undefined;

export function telegramHandler(
  env: Env,
  opts: {
    fetch?: typeof fetch;
    botInfo?: UserFromGetMe;
    now?: () => number;
    /** ctx.waitUntil Worker (N2): робота ШІ після відповіді 200. Немає (тести) — обробник чекає її до кінця. */
    waitUntil?: (p: Promise<unknown>) => void;
    anthropicFetch?: typeof fetch;
    foodTimeoutMs?: number;
    chatTimeoutMs?: number;
    /** Новизна (Фаза 7); типово — `NOVELTY_ENABLED`, тести вмикають явно. */
    noveltyEnabled?: boolean;
    /** Порт таймера відпочинку (тести підставляють шпигуна); немає — з binding `REST_TIMER`. */
    restTimer?: RestTimerPort;
  } = {},
): UpdateHandler {
  return async (update) => {
    if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set");
    const background: Promise<unknown>[] = [];
    const bot = createBot(env.TELEGRAM_BOT_TOKEN, createRepo(createDb(env.DB)), {
      botInfo: opts.botInfo ?? cachedBotInfo,
      fetch: opts.fetch,
      now: opts.now,
      waitUntil: opts.waitUntil ?? ((p) => void background.push(p)),
      anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
      anthropicFetch: opts.anthropicFetch,
      foodTimeoutMs: opts.foodTimeoutMs,
      chatTimeoutMs: opts.chatTimeoutMs,
      noveltyEnabled: opts.noveltyEnabled,
      restTimer: restPortFor(env, opts.restTimer),
      isMember: (id) => isMember(env, id),
    });
    try {
      // Без webhookCallback: апдейт уже розібрано й перевірено в handleRequest (шлях, секрет, доступ, дедуп),
      // тож другий Request і розбір тіла зайві. webhookCallback додавав ще таймаут 10 с, що кидав помилку (і «Щось пішло
      // не так» людині), поки обробник ще працював, — тепер обробник виконується до кінця (ШІ — у waitUntil).
      if (!bot.isInited()) await bot.init();
      await bot.handleUpdate(update);
    } catch (err) {
      await replyFailure(err);
      throw err; // лог — у handleRequest (крок 6)
    }
    if (!opts.botInfo && bot.isInited()) cachedBotInfo = bot.botInfo;
    await Promise.all(background); // лише без waitUntil; фонові задачі самі ловлять свої помилки
  };
}
