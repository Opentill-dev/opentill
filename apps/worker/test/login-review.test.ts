// Regression tests for the independent review of the merchant login (docs/security-review-login.md, ADR 0011):
// LOGIN-01 (an email link is no step-up for money, webhooks or keys), LOGIN-02 (notifications), LOGIN-03 (webhooks
// are security settings), LOGIN-04 (no apply without a delivered alert), LOGIN-06 (kill switch), LOGIN-07 (keyed
// IP hash) and LOGIN-08 (activity scope). LOGIN-09 (invite lifetime) is in provision.test.ts, the 0013 migration in
// migrations.test.ts.
import { pbkdf2Sync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { legacyMessageHash } from '@opentill/core';
import { addWebhook, createHarness, SESSION_PEPPER, STORE, type Harness } from './harness';
import { addUser, Browser, lastLinkToken, MINUTE, ownerWithPasskey, registerPasskey, signInByEmail, signInWithPasskey, stepUpWithPasskey } from './auth-helpers';
import { SoftAuthenticator } from './authenticator';
import { audit, ipHash } from '../src/auth/audit';
import { pepperedHash } from '../src/auth/tokens';
import { applyDueWalletChanges } from '../src/wallet-change';
import { sha256Hex } from '../src/crypto';

const SEED = pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512');
const master = HDKey.fromMasterSeed(SEED);
const fp = master.fingerprint.toString(16).padStart(8, '0');
const descriptor = (n: number) => `wpkh([${fp}/84'/0'/${n}']${master.derive(`m/84'/0'/${n}'`).publicExtendedKey}/0/*)`;
const OLD_KEY0 = master.derive("m/84'/0'/0'/0/0").privateKey!;
const signLegacy = (message: string, priv: Uint8Array) => {
  const s = secp256k1.sign(legacyMessageHash(message), priv, { prehash: false, format: 'recovered' });
  return base64.encode(concatBytes(Uint8Array.of(39 + s[0]!), s.slice(1)));
};

const T0 = Date.UTC(2026, 11, 3, 12);
const HOUR = 3_600_000;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const store = (p: string) => `/session/v1/stores/${STORE}/${p}`;
let h: Harness;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Change = { id: string; challenge: string; alertsPending: boolean; status: string };
async function previewOf(b: Browser, desc = descriptor(1)) {
  return (await (await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: desc } })).json()) as { firstAddress: string };
}
async function file(b: Browser, desc = descriptor(1)) {
  const p = await previewOf(b, desc);
  const res = await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: desc, confirmedFirstAddress: p.firstAddress } });
  return { res, body: (await res.json()) as Change };
}
const sign = (b: Browser, c: Change) => b.fetch(store(`wallet/change-request/${c.id}/signature`), { method: 'POST', json: { signature: signLegacy(c.challenge, OLD_KEY0) } });
const row = (id: string) => h.db.prepare('SELECT * FROM wallet_change_requests WHERE id = ?').get(id) as Record<string, number | string | null>;
const subjects = (to?: string) => h.emails.filter((m) => !to || m.to === to).map((m) => m.subject);
const alertLines = () =>
  (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"level":"alert"'));

describe('LOGIN-01: an email link is not a step-up for wallet, webhook, API key or recovery code changes', () => {
  it('the review chain (mailbox only, owner without a passkey) is stopped at the first step', async () => {
    await addWebhook(h);
    const attacker = new Browser(h, '198.51.100.66');
    expect((await signInByEmail(attacker, 'a@example.com')).status).toBe(200);
    const s = await attacker.session();
    expect(s.stepUpUntil).not.toBeNull(); // the link still lets a user without a passkey enrol the first one
    expect(s).toMatchObject({ stepUpMethod: 'magic-link', stepUpStrong: false });
    // silence the alert channel: refused
    const put = await attacker.fetch(store('webhooks/wh1'), { method: 'PUT', json: { enabled: false } });
    expect(put.status).toBe(403);
    expect(await put.json()).toMatchObject({ code: 'step-up-required', strong: true });
    // file the change: refused at preview, connect and request
    for (const p of ['wallet/preview', 'wallet/change-request', 'wallet/connect']) {
      const res = await attacker.fetch(store(p), { method: 'POST', json: { descriptor: descriptor(1) } });
      expect(res.status, p).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'step-up-required', strong: true });
    }
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM wallet_change_requests').get()).toEqual({ n: 0 });
    expect(h.db.prepare('SELECT enabled FROM webhooks WHERE id = ?').get('wh1')).toEqual({ enabled: 1 });
  });

  it('every route that moves money, alerts, keys or factors refuses the email-link step-up', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    const attempts: Array<[string, string, unknown]> = [
      ['POST', store('wallet/preview'), { descriptor: descriptor(1) }],
      ['POST', store('wallet/connect'), { descriptor: descriptor(1) }],
      ['POST', store('wallet/change-request'), { descriptor: descriptor(1) }],
      ['POST', store('wallet/change-request/r1/email'), {}],
      ['POST', store('webhooks'), { url: 'https://hooks.test/new' }],
      ['PUT', store('webhooks/wh1'), { enabled: false }],
      ['POST', store('api-keys'), { label: 'x', permissions: ['btcpay.store.canviewinvoices'] }],
      ['POST', '/account/recovery-codes', {}],
    ];
    for (const [method, path, json] of attempts) {
      const res = await b.fetch(path, { method, json });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: 'step-up-required', strong: true });
    }
  });

  it('a user without a passkey can still enrol the first one with the email link, and nothing else changes', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    await registerPasskey(b); // first run
    expect(await b.session()).toMatchObject({ passkeys: 1 });
  });

  it('a user who has a passkey cannot add another after an email link alone (no step-up at all), nor ask for an email step-up', async () => {
    await ownerWithPasskey(h);
    const mail = new Browser(h, '198.51.100.5');
    await signInByEmail(mail, 'a@example.com');
    expect((await mail.session()).stepUpUntil).toBeNull();
    expect((await mail.fetch('/account/passkeys/options', { method: 'POST', json: {} })).status).toBe(403);
    expect((await mail.fetch('/auth/step-up/email', { method: 'POST', json: {} })).status).toBe(409);
  });

  it('a session older than migration 0013 (step-up with no recorded method) counts as an email-link step-up', async () => {
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(1) } })).status).toBe(200);
    h.db.prepare('UPDATE sessions SET step_up_method = NULL WHERE revoked_at IS NULL').run();
    const res = await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(1) } });
    expect(res.status).toBe(403);
    expect(await b.session()).toMatchObject({ stepUpStrong: false });
  });

  it('a recovery code is a strong step-up', async () => {
    const { b } = await ownerWithPasskey(h);
    const { codes } = (await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] };
    const lost = new Browser(h, '198.51.100.9'); // new device, passkey lost: email link, then a recovery code
    await signInByEmail(lost, 'a@example.com');
    expect((await lost.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(1) } })).status).toBe(403);
    expect((await lost.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[0] } })).status).toBe(200);
    expect(await lost.session()).toMatchObject({ stepUpMethod: 'recovery-code', stepUpStrong: true });
    expect((await lost.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(1) } })).status).toBe(200);
  });

  it('the strong step-up survives rotation (a new passkey does not downgrade or upgrade it)', async () => {
    const { b } = await ownerWithPasskey(h);
    await registerPasskey(b, 'Phone');
    expect(await b.session()).toMatchObject({ stepUpMethod: 'passkey', stepUpStrong: true });
    const w = new Browser(h);
    await signInByEmail(w, 'a@example.com');
    await registerPasskey(w, 'x').catch(() => undefined); // refused: a passkey exists
    expect(await w.session()).toMatchObject({ stepUpMethod: null, stepUpStrong: false });
  });

  it('an email approval needs the strong step-up, waits 7 days (not 72 h), alerts every owner, and applies only then', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b, auth } = await ownerWithPasskey(h);
    const { body } = await file(b);
    at(10 * MINUTE);
    expect((await b.fetch(store(`wallet/change-request/${body.id}/email`), { method: 'POST', json: {} })).status).toBe(403); // stale step-up
    await stepUpWithPasskey(b, auth);
    expect((await b.fetch(store(`wallet/change-request/${body.id}/email`), { method: 'POST', json: {} })).status).toBe(202);
    const mail = h.emails.filter((m) => m.to === 'a@example.com').at(-1)!;
    expect(mail.text).toContain('168 hours');
    const ok = await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(h, 'a@example.com') } });
    expect(ok.status).toBe(200);
    expect(row(body.id)).toMatchObject({ status: 'approved', approval_method: 'email', not_before: T0 + 10 * MINUTE + 168 * HOUR });
    for (const to of ['a@example.com', 'b@example.com']) expect(subjects(to).some((s) => s.startsWith('Wallet change approved'))).toBe(true);
    at(10 * MINUTE + 73 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(0);
    at(10 * MINUTE + 167 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(0);
    at(10 * MINUTE + 169 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });

  it('a signature approval keeps the 72 h cooldown (cooldown from WALLET_CHANGE_COOLDOWN_HOURS; email waits max(7 days, 2x))', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    expect((await sign(b, body)).status).toBe(200);
    expect(row(body.id)).toMatchObject({ approval_method: 'signature', not_before: T0 + 72 * HOUR });
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ cooldownHours: 72, emailCooldownHours: 168 });
    h.env.WALLET_CHANGE_COOLDOWN_HOURS = '120';
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ cooldownHours: 120, emailCooldownHours: 240 });
  });

  it('opening an email-approval link in a session that was only stepped up by email does not approve', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    const weak = new Browser(h, '198.51.100.7');
    await signInByEmail(weak, 'b@example.com'); // u2 has no passkey: a weak step-up
    const sess = h.db.prepare("SELECT id_hash FROM sessions WHERE user_id = 'u2' AND revoked_at IS NULL").get() as { id_hash: string };
    const token = 'T'.repeat(43);
    const nonce = 'N'.repeat(32);
    h.db
      .prepare(`INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, session_hash, request_id, created_at, expires_at) VALUES (?, 'u2', 'wallet-change', ?, ?, ?, ?, ?)`)
      .run(await pepperedHash(SESSION_PEPPER, 'link', token), await pepperedHash(SESSION_PEPPER, 'nonce', nonce), sess.id_hash, body.id, Date.now(), Date.now() + 15 * MINUTE);
    weak.cookies.set('__Host-ot_link', nonce);
    const res = await weak.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'step-up-required' });
    expect(row(body.id).status).toBe('pending');
  });
});

describe('LOGIN-02: notifications and audit when sign-in factors, API keys and webhooks change', () => {
  beforeEach(() => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
  });
  const auditActions = () => (h.db.prepare('SELECT action FROM audit_log ORDER BY id').all() as Array<{ action: string }>).map((r) => r.action);

  it('a stolen cookie that adds a passkey, replaces the recovery codes and mints a key now alerts every owner, and each is audited', async () => {
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const thief = new Browser(h, '198.51.100.99');
    thief.cookies = new Map(b.cookies);
    await thief.session();
    const auth = await SoftAuthenticator.create('https://pay.example.com');
    const o = (await (await thief.fetch('/account/passkeys/options', { method: 'POST', json: {} })).json()) as { challengeId: string; options: never };
    expect((await thief.fetch('/account/passkeys', { method: 'POST', json: { challengeId: o.challengeId, response: await auth.register(o.options), name: 'Laptop' } })).status).toBe(201);
    expect((await thief.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(201);
    const key = await thief.fetch(store('api-keys'), { method: 'POST', json: { label: 'woo', permissions: ['btcpay.store.canmodifystoresettings'] } });
    expect(key.status).toBe(201);
    const made = (await key.json()) as { key: string; id: string };
    for (const to of ['a@example.com', 'b@example.com']) {
      expect(subjects(to)).toEqual(expect.arrayContaining([expect.stringContaining('A passkey was added'), expect.stringContaining('New recovery codes'), expect.stringContaining('An API key was created')]));
    }
    expect(h.emails.map((m) => m.text).join('\n')).not.toContain(made.key); // the key is never mailed
    expect(auditActions()).toEqual(expect.arrayContaining(['passkey_added', 'recovery_codes_generated', 'api_key_created']));
  });

  it('removing a passkey, revoking a key and using a recovery code are announced too', async () => {
    const { b } = await ownerWithPasskey(h);
    await registerPasskey(b, 'Phone');
    const { codes } = (await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] };
    const k = (await (await b.fetch(store('api-keys'), { method: 'POST', json: { label: 'k', permissions: ['btcpay.store.canviewinvoices'] } })).json()) as { id: string };
    const list = (await (await b.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string; name: string }> };
    h.emails.length = 0;
    expect((await b.fetch(`/account/passkeys/${list.passkeys.find((p) => p.name === 'Phone')!.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await b.fetch(store(`api-keys/${k.id}`), { method: 'DELETE' })).status).toBe(200);
    const lost = new Browser(h, '198.51.100.4');
    await signInByEmail(lost, 'a@example.com');
    expect((await lost.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[0] } })).status).toBe(200);
    for (const to of ['a@example.com', 'b@example.com']) {
      expect(subjects(to)).toEqual(expect.arrayContaining([expect.stringContaining('A passkey was removed'), expect.stringContaining('An API key was revoked'), expect.stringContaining('A recovery code was used')]));
    }
    expect(auditActions()).toEqual(expect.arrayContaining(['passkey_removed', 'api_key_revoked', 'recovery_code_used']));
  });

  it('a co-owner is told when the other owner adds a passkey, and a viewer adding one tells the owners', async () => {
    addUser(h, { id: 'u3', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    const v = new Browser(h);
    await signInByEmail(v, 'viewer@example.com');
    await registerPasskey(v, 'Viewer key');
    for (const to of ['a@example.com', 'b@example.com', 'viewer@example.com']) expect(subjects(to).some((s) => s.includes('A passkey was added'))).toBe(true);
  });
});

describe('LOGIN-03: webhooks are security settings', () => {
  const hooks = (id = 'wh1') => h.db.prepare('SELECT url, events, enabled FROM webhooks WHERE id = ?').get(id) as { url: string; events: string; enabled: number };
  beforeEach(() => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
  });

  it('create, update, disable and re-enable by a signed-in owner: strong step-up, audit rows, an email to every owner (host only)', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const created = (await (await b.fetch(store('webhooks'), { method: 'POST', json: { url: 'https://hooks.test/a?token=SECRET' } })).json()) as { id: string; secret: string };
    expect(created.secret).toMatch(/^whsec_/);
    for (const to of ['a@example.com', 'b@example.com']) expect(subjects(to)).toEqual([expect.stringContaining('A webhook was created')]);
    expect(h.emails.map((m) => m.text).join('\n')).not.toContain('SECRET');
    expect(h.emails.map((m) => m.text).join('\n')).not.toContain(created.secret);

    const put = (body: unknown) => b.fetch(store(`webhooks/${created.id}`), { method: 'PUT', json: body });
    expect(await (await put({ url: 'https://hooks.test/b', events: ['InvoiceExpired'] })).json()).toMatchObject({ url: 'https://hooks.test/b', events: ['InvoiceExpired'], enabled: true });
    expect((await put({ url: 'https://localhost./x' })).status).toBe(422);
    expect((await put({})).status).toBe(422);
    expect((await put({ secret: 'x' })).status).toBe(422);
    expect(await (await put({ enabled: false })).json()).toMatchObject({ enabled: false, warning: expect.stringContaining('cannot be redelivered') });
    h.db.prepare('UPDATE webhooks SET url = ? WHERE id = ?').run('https://foo.local./x', created.id);
    expect((await put({ enabled: true })).status).toBe(422); // a stored URL that today's rules refuse cannot be revived
    expect((await put({ enabled: true, url: 'https://hooks.test/c' })).status).toBe(200);
    expect(hooks(created.id)).toMatchObject({ enabled: 1, url: 'https://hooks.test/c' });
    const changed = subjects('b@example.com').filter((s) => s.includes('A webhook was changed'));
    expect(changed).toHaveLength(3); // events+url, disabled, re-enabled; the refused ones sent nothing
    const mailed = h.emails.filter((m) => m.to === 'a@example.com' && m.subject.includes('changed')).map((m) => m.text);
    expect(mailed[1]).toContain('Enabled: yes -> no');
    expect(mailed[0]).toContain('Events: * -> InvoiceExpired');
    expect(mailed[0]).toContain('Host: hooks.test');
    expect(h.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'webhook_%' ORDER BY id").all()).toEqual([
      { action: 'webhook_created' }, { action: 'webhook_updated' }, { action: 'webhook_updated' }, { action: 'webhook_updated' },
    ]);
    // a stale step-up is refused again
    at(6 * MINUTE);
    expect((await put({ enabled: false })).status).toBe(403);
    await stepUpWithPasskey(b, auth);
    expect((await put({ enabled: false })).status).toBe(200);
  });

  it('an API key can create a webhook (the owners are told) but cannot change or disable one', async () => {
    await addWebhook(h);
    const api = (path: string, init: RequestInit = {}) => h.api(`/api/v1/stores/${STORE}/${path}`, init);
    const res = await api('webhooks', { method: 'POST', body: JSON.stringify({ url: 'https://hooks.test/plugin' }) });
    expect(res.status).toBe(200);
    for (const to of ['a@example.com', 'b@example.com']) {
      const m = h.emails.find((x) => x.to === to)!;
      expect(m.subject).toContain('A webhook was created');
      expect(m.text).toMatch(/By: API key k1/);
    }
    for (const body of [{ url: 'https://hooks.test/attacker', events: ['InvoiceSettled'] }, { enabled: false }, { events: ['InvoiceSettled'] }]) {
      const put = await api('webhooks/wh1', { method: 'PUT', body: JSON.stringify(body) });
      expect(put.status).toBe(403);
      expect(await put.json()).toMatchObject({ code: 'dashboard-required' });
    }
    expect(hooks()).toEqual({ url: 'https://hooks.test/hook', events: '["*"]', enabled: 1 });
  });

  it('webhooks stay frozen while a wallet change is open (409), checked in the UPDATE itself', async () => {
    await addWebhook(h);
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    const put = await b.fetch(store('webhooks/wh1'), { method: 'PUT', json: { enabled: false } });
    expect(put.status).toBe(409);
    expect(hooks().enabled).toBe(1);
    // the same guard in the statement: a request that appears after the early check still blocks the write
    const d1 = h.env.DB;
    const realPrepare = d1.prepare.bind(d1);
    let injected = false;
    h.db.prepare("UPDATE wallet_change_requests SET status = 'cancelled' WHERE id = ?").run(body.id);
    d1.prepare = ((sql: string) => {
      if (!injected && sql.startsWith('UPDATE webhooks SET url')) {
        injected = true;
        h.db
          .prepare(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by) VALUES ('late', ?, 'onchain', 'x', 'pending', 0, 0, 'u1')`)
          .run(STORE);
      }
      return realPrepare(sql);
    }) as typeof d1.prepare;
    const raced = await b.fetch(store('webhooks/wh1'), { method: 'PUT', json: { enabled: false } });
    d1.prepare = realPrepare as typeof d1.prepare;
    expect(injected).toBe(true);
    expect(raced.status).toBe(409);
    expect(hooks().enabled).toBe(1);
  });

  it('wallet-change alerts reach every owner by email whatever the webhooks are subscribed to or set to', async () => {
    await addWebhook(h);
    h.db.prepare(`UPDATE webhooks SET events = '["InvoiceSettled"]', enabled = 0 WHERE id = 'wh1'`).run();
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const { res, body } = await file(b);
    expect(res.status).toBe(202);
    expect((await sign(b, body)).status).toBe(200);
    for (const to of ['a@example.com', 'b@example.com']) {
      expect(subjects(to)).toEqual([expect.stringContaining('Wallet change requested'), expect.stringContaining('Wallet change approved')]);
    }
  });

  it('creating an API key needs the strong step-up', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    const res = await b.fetch(store('api-keys'), { method: 'POST', json: { label: 'x', permissions: ['btcpay.store.canviewinvoices'] } });
    expect(res.status).toBe(403);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE label IS NOT NULL').get()).toEqual({ n: 0 });
  });
});

describe('LOGIN-04: no apply without a delivered alert; the alerts are retried and the hold is visible', () => {
  const working = () => h.env.EMAIL;
  const broken = () => {
    h.env.EMAIL = { send: async () => { throw new Error('quota'); } } as unknown as typeof h.env.EMAIL;
  };

  it('email down at request and approval: filed and approved, but held at the cron with ALERT lines; restored email alerts, moves the start back 24 h, then it applies', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const ok = working();
    broken();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { res, body } = await file(b);
    expect(res.status).toBe(202);
    expect(body.alertsPending).toBe(true);
    expect((await sign(b, body)).status).toBe(200);
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ change: { status: 'approved', alertsPending: true } });
    expect(alertLines().some((l) => l.includes('wallet_change.not_alerted'))).toBe(true);

    at(73 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, held: 1 });
    expect(row(body.id).status).toBe('approved');
    expect(alertLines().some((l) => l.includes('wallet_change.held_not_alerted'))).toBe(true);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM wallets WHERE retired_at IS NOT NULL').get()).toEqual({ n: 0 });

    h.env.EMAIL = ok; // the email service is back
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, realerted: 2 });
    expect(subjects('a@example.com').filter((x) => x.startsWith('Wallet change'))).toEqual([expect.stringContaining('Wallet change requested'), expect.stringContaining('Wallet change approved')]);
    expect(h.emails[0]!.text).toContain('sent again');
    expect(row(body.id)).toMatchObject({ status: 'approved', not_before: T0 + 73 * HOUR + 24 * HOUR });
    const again = new Browser(h);
    await signInWithPasskey(again, auth); // the first session went idle long ago
    expect(await (await again.fetch(store('wallet'))).json()).toMatchObject({ change: { alertsPending: false, effectiveAt: T0 + 97 * HOUR } });
    at(96 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(0);
    at(97 * HOUR + 1);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });

  it('only the approval alert missing: held until it is delivered', async () => {
    const { b } = await ownerWithPasskey(h);
    const ok = working();
    const { body } = await file(b);
    expect(body.alertsPending).toBe(false);
    broken();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await sign(b, body)).status).toBe(200);
    expect(row(body.id)).toMatchObject({ approval_alerted_at: null });
    at(80 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, held: 1 });
    h.env.EMAIL = ok;
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, realerted: 1 });
    at(105 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });

  it('one reachable owner is enough: it applies on time when only one of two mailboxes fails', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const ok = h.env.EMAIL!;
    h.env.EMAIL = { send: async (m: { to: string }) => { if (m.to === 'a@example.com') throw new Error('bounce'); return ok.send(m as never); } } as unknown as typeof h.env.EMAIL;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { body } = await file(b);
    expect(body.alertsPending).toBe(false);
    expect((await sign(b, body)).status).toBe(200);
    expect(subjects('b@example.com')).toHaveLength(2);
    at(73 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });

  it('requests that were open when migration 0013 ran (no alert recorded) are alerted again before they can apply', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    expect((await sign(b, body)).status).toBe(200);
    h.db.prepare('UPDATE wallet_change_requests SET request_alerted_at = NULL, approval_alerted_at = NULL WHERE id = ?').run(body.id);
    h.emails.length = 0;
    at(73 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, realerted: 2 });
    expect(h.emails.filter((m) => m.subject.startsWith('Wallet change'))).toHaveLength(2);
    at(98 * HOUR);
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });

  it('a pending request whose alert failed is re-alerted by the cron before it expires', async () => {
    const { b } = await ownerWithPasskey(h);
    const ok = working();
    broken();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { body } = await file(b);
    h.env.EMAIL = ok;
    at(20 * MINUTE);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ realerted: 1 });
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ change: { id: body.id, alertsPending: false } });
  });
});

describe('LOGIN-06: the kill switch holds approved changes', () => {
  it('with WALLET_CHANGE_REQUESTS_ENABLED off the cron applies nothing and says so; with it on again the change applies', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    expect((await sign(b, body)).status).toBe(200);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.env.WALLET_CHANGE_REQUESTS_ENABLED = 'false';
    at(73 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0, held: 1 });
    expect(row(body.id).status).toBe('approved');
    expect(alertLines().some((l) => l.includes('wallet_change.held_kill_switch'))).toBe(true);
    h.env.WALLET_CHANGE_REQUESTS_ENABLED = 'true';
    expect((await applyDueWalletChanges(h.env, Date.now())).applied).toBe(1);
  });
});

describe('LOGIN-07: the audit IP hash is keyed', () => {
  it('is an HMAC with SESSION_PEPPER (not SHA-256 of the IP), differs per pepper, correlates equal IPs, and is null without a pepper', async () => {
    const ip = '203.0.113.7';
    const a = await ipHash(h.env, ip);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe((await sha256Hex(`audit-ip:${ip}`)).slice(0, 16)); // the old, enumerable form
    expect(a).toBe(await ipHash(h.env, ip));
    expect(a).not.toBe(await ipHash(h.env, '203.0.113.8'));
    expect(a).not.toBe(await ipHash({ SESSION_PEPPER: Buffer.alloc(32, 1).toString('base64') }, ip));
    expect(await ipHash({ SESSION_PEPPER: undefined }, ip)).toBeNull();
    expect(await ipHash(h.env, undefined)).toBeNull();
    await audit(h.env, { action: 'sign_in', userId: 'u1', ip });
    expect(h.db.prepare('SELECT ip_hash FROM audit_log ORDER BY id DESC LIMIT 1').get()).toEqual({ ip_hash: a });
    void SESSION_PEPPER;
  });
});

describe('LOGIN-08: Activity shows account events of the store owners only', () => {
  it("an owner does not see a viewer's sign-ins or passkey names (they may be work for another store)", async () => {
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    addUser(h, { id: 'u3', email: 'co@example.com', store: STORE, role: 'owner' });
    const v = new Browser(h);
    await signInByEmail(v, 'viewer@example.com');
    await registerPasskey(v, 'Viewer private name');
    await ownerWithPasskey(h, 'co@example.com');
    const { b } = await ownerWithPasskey(h);
    const { entries } = (await (await b.fetch(store('activity'))).json()) as { entries: Array<{ actor: string; action: string; detail: Record<string, unknown> }> };
    expect(entries.some((e) => e.actor === 'viewer@example.com')).toBe(false);
    expect(JSON.stringify(entries)).not.toContain('Viewer private name');
    expect(entries.some((e) => e.action === 'sign_in' && e.actor === 'a@example.com')).toBe(true);
    expect(entries.some((e) => e.action === 'sign_in' && e.actor === 'co@example.com')).toBe(true);
  });
});
