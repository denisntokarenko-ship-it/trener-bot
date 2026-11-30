// Збірка відкату Фази 5 (5.4): код прода до релізу (6d0ef5f) + порожній клас RestTimer.
// Cloudflare не дає задеплоїти версію без класу, чий namespace уже створено (orphaned_provisioned_namespace, 100402),
// тож клас лишається живим, але таймера немає: alarm, що встиг стати до відкату, лише прибирає сховище й мовчить.
import { DurableObject } from "cloudflare:workers";

export class RestTimer extends DurableObject {
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 410 });
  }
}
