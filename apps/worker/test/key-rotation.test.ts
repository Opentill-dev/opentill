// Final audit O-12: scripts/rotate-wallet-key.mjs against the Worker's own crypto, AADs and routes.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptConfig, encryptConfig } from '../src/crypto';
import { requestAad } from '../src/wallet-change';
import { webhookSecretAad } from '../src/env';
import { resetHealthCache } from '../src/health';
import { addWebhook, ADDR0, createHarness, createInvoice, ENC_KEY, revealAddress, STORE, type Harness } from './harness';

type Rotate = {
  QUERY: string;
  parseRows(json: unknown): Array<Record<string, unknown>>;
  verifyRows(rows: unknown[], key: string | undefined): Promise<string[]>;
  rotationSql(rows: unknown[], oldKey: string | undefined, newKey: string | undefined, now?: number): Promise<{ sql: string; counts: Record<string, number> }>;
};
const SCRIPT = join(import.meta.dirname, '..', '..', '..', 'scripts', 'rotate-wallet-key.mjs');
const load = async (): Promise<Rotate> => (await import(/* @vite-ignore */ SCRIPT)) as Rotate;
const NEW_KEY = Buffer.alloc(32, 3).toString('base64');
let h: Harness;

beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  h = await createHarness();
  await addWebhook(h);
});
afterEach(() => vi.restoreAllMocks());

describe('O-12: WALLET_ENC_KEY rotation', () => {
  it('re-encrypts wallets and webhook secrets; with the new key the Worker issues the same address and reads the secret', async () => {
    const { QUERY, parseRows, rotationSql, verifyRows } = await load();
    // an open wallet change request, encrypted under its own AAD
    h.db.prepare(
      "INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by) VALUES ('r1', ?, 'onchain', ?, 'pending', 1, 2, 'u1')",
    ).run(STORE, await encryptConfig(ENC_KEY, 'cfg', requestAad(STORE, 'r1')));
    const rows = parseRows([{ results: h.db.prepare(QUERY).all(), success: true }]);
    expect(rows.map((r) => r.t).sort()).toEqual(['wallet_change_requests', 'wallets', 'webhooks']);
    expect(await verifyRows(rows, NEW_KEY)).toHaveLength(3); // nothing rotated yet
    const { sql, counts } = await rotationSql(rows, ENC_KEY, NEW_KEY);
    expect(counts).toEqual({ wallets: 1, wallet_change_requests: 1, webhooks: 1 });
    expect(sql).not.toContain(ENC_KEY);
    expect(sql).not.toContain(NEW_KEY);
    h.db.exec(sql);
    expect(await verifyRows(h.db.prepare(QUERY).all(), NEW_KEY)).toEqual([]);
    const { encrypted_config: req } = h.db.prepare("SELECT encrypted_config FROM wallet_change_requests WHERE id = 'r1'").get() as { encrypted_config: string };
    expect(await decryptConfig(NEW_KEY, req, requestAad(STORE, 'r1'))).toBe('cfg');
    h.env.WALLET_ENC_KEY = NEW_KEY;
    resetHealthCache();
    expect((await h.request('/health/config')).status).toBe(200);
    const id = await createInvoice(h);
    const reveal = await revealAddress(h, id);
    expect(reveal.status).toBe(200);
    expect(await reveal.json()).toMatchObject({ address: ADDR0 });
    const { encrypted_secret } = h.db.prepare("SELECT encrypted_secret FROM webhooks WHERE id = 'wh1'").get() as { encrypted_secret: string };
    expect(await decryptConfig(NEW_KEY, encrypted_secret, webhookSecretAad(STORE, 'wh1'))).toBe('whsec');
    await expect(decryptConfig(ENC_KEY, encrypted_secret, webhookSecretAad(STORE, 'wh1'))).rejects.toThrow();
    expect(h.db.prepare("SELECT action FROM audit_log WHERE action = 'operator_wallet_key_rotated'").all()).toHaveLength(1);
  });

  it('prints nothing when the old key is wrong or a key is malformed, and leaves a row that changed since the export alone', async () => {
    const { QUERY, rotationSql, verifyRows } = await load();
    const rows = h.db.prepare(QUERY).all();
    await expect(rotationSql(rows, NEW_KEY, Buffer.alloc(32, 5).toString('base64'))).rejects.toThrow(/do not decrypt/);
    await expect(rotationSql(rows, ENC_KEY, 'short')).rejects.toThrow(/NEW_WALLET_ENC_KEY/);
    await expect(rotationSql(rows, ENC_KEY, ENC_KEY)).rejects.toThrow(/same/);
    const { sql } = await rotationSql(rows, ENC_KEY, NEW_KEY);
    await addWebhook(h, 'wh1-x');
    h.db.exec("UPDATE webhooks SET encrypted_secret = (SELECT encrypted_secret FROM webhooks WHERE id = 'wh1-x') WHERE id = 'wh1'"); // changed in between
    const before = (h.db.prepare("SELECT encrypted_secret FROM webhooks WHERE id = 'wh1'").get() as { encrypted_secret: string }).encrypted_secret;
    h.db.exec(sql);
    expect((h.db.prepare("SELECT encrypted_secret FROM webhooks WHERE id = 'wh1'").get() as { encrypted_secret: string }).encrypted_secret).toBe(before);
    expect(await verifyRows(h.db.prepare(QUERY).all(), NEW_KEY)).toEqual(expect.arrayContaining(['webhooks wh1', 'webhooks wh1-x'])); // --verify names what was skipped
  });
});
