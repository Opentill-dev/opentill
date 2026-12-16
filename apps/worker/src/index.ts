import { app } from './app';
import { authHousekeeping, reconcileInvoices, refreshRates } from './cron';
import { applyDueWalletChanges } from './wallet-change';
import { networkOf, type Env, type WebhookJob } from './env';
import { emitTickMetrics } from './metrics';
import { probeSources } from './source-probe';
import { consumeWebhooks } from './webhook-consumer';

export { InvoiceObject } from './invoice-object';
export { AddressAllocatorObject } from './address-allocator-object';
export { HeaderChainObject } from './header-chain-object';

export default {
  fetch: app.fetch,

  // Refresh BTC rates into KV (with timestamps) and re-arm invoices whose
  // Durable Object has not checked in recently (CODE-03, CODE-13, DO-02).
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = Date.now();
    ctx.waitUntil(refreshRates(env, now).catch((err: Error) => console.error('rate refresh failed', err.message)));
    // Keep the shared header chain syncing (ADR 0010).
    ctx.waitUntil(env.HEADER_CHAIN.get(env.HEADER_CHAIN.idFromName(networkOf(env))).ensureAlarm().catch((err: Error) => console.error('header chain alarm failed', err.message)));
    // Approved wallet changes whose cooldown is over, expiry of unapproved ones, reminders (ADR 0011).
    ctx.waitUntil(applyDueWalletChanges(env, now).then(() => undefined, (err: Error) => console.error('wallet change cron failed', err.message)));
    ctx.waitUntil(authHousekeeping(env, now).catch((err: Error) => console.error('auth housekeeping failed', err.message)));
    ctx.waitUntil(emitTickMetrics(env, now).then(() => undefined, (err: Error) => console.error('metrics failed', err.message)));
    // Whether both chain sources still answer this Worker (/health/sources).
    ctx.waitUntil(probeSources(env, now).then(() => undefined, (err: Error) => console.error('source probe failed', err.message)));
    await reconcileInvoices(env, now);
  },

  // Deliver Greenfield webhooks; failures are retried, never acked (CODE-13).
  async queue(batch: MessageBatch<WebhookJob>, env: Env, _ctx: ExecutionContext): Promise<void> {
    await consumeWebhooks(batch, env);
  },
} satisfies ExportedHandler<Env, WebhookJob>;
