// Реалізація порту таймера відпочинку для бота (phase-5.md, розділ 2): одна інстанція DO на користувача.
import type { RestTimerPort } from "../domain/rest";
import type { RestTimer } from "./timer-do";

export function restTimerPort(ns: DurableObjectNamespace<RestTimer>): RestTimerPort {
  const stub = (userId: number) => ns.get(ns.idFromName(String(userId)));
  return {
    async arm(userId, a) {
      await stub(userId).arm({ userId, workoutId: a.workoutId, rows: a.rows, dueAt: a.dueAt, messageId: a.messageId });
    },
    async cancel(userId) {
      await stub(userId).cancel();
    },
    async screen(userId, a) {
      await stub(userId).screen({ userId, ...a });
    },
  };
}
