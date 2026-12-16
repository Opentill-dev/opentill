// Regression tests for the second review round (docs/security-review-login-fixes.md, ADR 0011):
// LOGINFIX-01 new-factor quarantine, -02 "this was not me", -03 carry-over of old email approvals, -04 link budgets,
// -05 and -09 untrusted labels and no key characters in mail, -06 the enrolment gate and the cron guard.
import { pbkdf2Sync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { legacyMessageHash } from '@opentill/core';
import { createHarness, STORE, type Harness } from './harness';
import { addUser, agePasskeys, Browser, lastLinkToken, MINUTE, ownerWithPasskey, registerPasskey, signInByEmail, signInWithPasskey, stepUpWithPasskey } from './auth-helpers';
import { authConfig, newFactorHoldHours } from '../src/auth/config';
import { untrustedLabel } from '../src/auth/email';
import { applyDueWalletChanges } from '../src/wallet-change';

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
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Change = { id: string; challenge: string };
async function file(b: Browser, desc = descriptor(1)) {
  const p = (await (await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: desc } })).json()) as { firstAddress: string };
  const res = await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: desc, confirmedFirstAddress: p.firstAddress } });
  return { res, body: (await res.json()) as Change & Record<string, unknown> };
}
const subjects = (to?: string) => h.emails.filter((m) => !to || m.to === to).map((m) => m.subject);
const notMeToken = (mail: { text: string }) => /#notme=([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
const openChanges = () => h.db.prepare("SELECT COUNT(*) AS n FROM wallet_change_requests WHERE status IN ('pending', 'approved')").get() as { n: number };

describe('LOGINFIX-01: a passkey or recovery-code set younger than NEW_FACTOR_HOLD_HOURS cannot confirm the gated actions', () => {
  it('a brand-new passkey: preview is allowed, but the wallet change request, its email approval and passkey removal are held (403 new-factor-hold, with the time)', async () => {
    const { b } = await ownerWithPasskey(h, 'a@example.com', { young: true });
    expect((await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(1) } })).status).toBe(200);
    const [pk] = ((await (await b.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string }> }).passkeys;
    const attempts: Array<[string, string, unknown]> = [
      ['POST', store('wallet/change-request'), { descriptor: descriptor(1), confirmedFirstAddress: 'x' }],
      ['POST', store('wallet/change-request/r1/email'), {}],
      ['DELETE', `/account/passkeys/${pk!.id}`, undefined],
    ];
    for (const [method, path, json] of attempts) {
      const res = await b.fetch(path, { method, ...(json !== undefined ? { json } : {}) });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: 'new-factor-hold', holdHours: 72, holdUntil: T0 + 72 * HOUR, message: expect.stringContaining('2026-12-06 12:00:00 UTC') });
    }
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM wallet_change_requests').get()).toEqual({ n: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get()).toEqual({ n: 1 });
    expect(await b.session()).toMatchObject({ newFactorHoldUntil: T0 + 72 * HOUR, newFactorHoldHours: 72 });
  });

  it('what the hold does NOT cover: sign-in, more passkeys, API keys, webhooks, cancel, the old wallet\'s signature, and the first wallet connect', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b: old } = await ownerWithPasskey(h, 'b@example.com'); // aged co-owner files a change
    const { body } = await file(old);
    const { b } = await ownerWithPasskey(h, 'a@example.com', { young: true });
    expect((await b.session()).authenticated).toBe(true); // sign-in itself
    await registerPasskey(b, 'Second'); // more passkeys
    expect((await b.fetch(store('api-keys'), { method: 'POST', json: { label: 'k', permissions: ['btcpay.store.canviewinvoices'] } })).status).toBe(201);
    expect((await b.fetch(store('webhooks'), { method: 'POST', json: { url: 'https://hooks.test/x' } })).status).toBe(200); // webhooks are not covered by the hold
    expect((await b.fetch(store(`wallet/change-request/${body.id}/signature`), { method: 'POST', json: { signature: signLegacy(body.challenge, OLD_KEY0) } })).status).toBe(200);
    expect((await b.fetch(store(`wallet/change-request/${body.id}/cancel`), { method: 'POST', json: {} })).status).toBe(200);
    // first connect on an empty store: allowed with a new passkey (trust on first use, documented in the ADR)
    const empty = await createHarness({ noWallet: true });
    const { b: owner } = await ownerWithPasskey(empty, 'a@example.com', { young: true });
    const prev = (await (await owner.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(0) } })).json()) as { firstAddress: string };
    expect((await owner.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: prev.firstAddress } })).status).toBe(201);
  });

  it('the hold ends after NEW_FACTOR_HOLD_HOURS: the same passkey signs in again and can file the change', async () => {
    const { auth } = await ownerWithPasskey(h, 'a@example.com', { young: true });
    at(71 * HOUR);
    const early = new Browser(h);
    await signInWithPasskey(early, auth);
    expect((await file(early)).res.status).toBe(403);
    at(72 * HOUR + 1);
    const later = new Browser(h);
    await signInWithPasskey(later, auth);
    expect((await file(later)).res.status).toBe(202);
  });

  it('stepping up with an OLDER passkey lifts the hold even in a session of a young one', async () => {
    const { b, auth } = await ownerWithPasskey(h, 'a@example.com');
    await registerPasskey(b, 'New'); // young second passkey
    const young = new Browser(h);
    const authNew = await registerPasskey(b, 'Newer');
    await signInWithPasskey(young, authNew);
    expect((await file(young)).res.status).toBe(403);
    await stepUpWithPasskey(young, auth); // the old passkey
    expect((await file(young)).res.status).toBe(202);
  });

  it('LOGINFIX-13: stepping up through /auth/step-up/passkey/verify records the factor\'s age: a young passkey is held even in a session that signed in with an aged one; an aged passkey lifts it', async () => {
    const { b, auth: oldAuth } = await ownerWithPasskey(h, 'a@example.com'); // signed in with the aged passkey
    const youngAuth = await registerPasskey(b, 'Young');
    expect((await file(b)).res.status).toBe(202); // the session's own factor is aged
    await b.fetch(store(`wallet/change-request/${((h.db.prepare('SELECT id FROM wallet_change_requests').get() as { id: string }).id)}/cancel`), { method: 'POST', json: {} });
    expect((await stepUpWithPasskey(b, youngAuth)).status).toBe(200); // the step-up itself succeeds
    const held = await file(b);
    expect(held.res.status).toBe(403);
    expect(held.body).toMatchObject({ code: 'new-factor-hold', holdUntil: expect.any(Number) });
    expect((await b.session()).newFactorHoldUntil).toBe(held.body.holdUntil);
    expect((await stepUpWithPasskey(b, oldAuth)).status).toBe(200);
    expect((await file(b)).res.status).toBe(202);
  });

  it('a recovery-code set counts by its own age; regenerating starts it again', async () => {
    const { b } = await ownerWithPasskey(h);
    const gen = async () => ((await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] }).codes;
    const first = await gen();
    const viaCode = async (code: string) => {
      const lost = new Browser(h, '198.51.100.31');
      await signInByEmail(lost, 'a@example.com');
      expect((await lost.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code } })).status).toBe(200);
      return lost;
    };
    const young = await viaCode(first[0]!); // a set generated just now
    const res = await file(young);
    expect(res.res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'new-factor-hold' });
    agePasskeys(h); // the set is now old
    const aged = await viaCode(first[1]!);
    expect((await file(aged)).res.status).toBe(202);
    // regenerate (the passkey session is old enough): the new set is young again
    const second = await gen();
    const again = await viaCode(second[0]!);
    expect((await file(again)).body).toMatchObject({ code: 'new-factor-hold' });
  });

  it('the FIRST recovery-code set is not held (a new owner needs a fallback); it still needs a strong step-up; the new codes are themselves held as a factor', async () => {
    const { b } = await ownerWithPasskey(h, 'a@example.com', { young: true });
    const res = await b.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    expect(res.status).toBe(201); // a young passkey is enough for the first set
    const { codes } = (await res.json()) as { codes: string[] };
    expect(codes).toHaveLength(10);
    // the codes are quarantined as a step-up factor: lost passkey, mailbox, code -> still no wallet change
    const lost = new Browser(h, '198.51.100.31');
    await signInByEmail(lost, 'a@example.com');
    expect((await lost.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[0] } })).status).toBe(200);
    const filed = await file(lost);
    expect(filed.res.status).toBe(403);
    expect(filed.body).toMatchObject({ code: 'new-factor-hold', holdUntil: T0 + 72 * HOUR });
    expect((await lost.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(403); // replacing is held too
    at(72 * HOUR + 1);
    const later = new Browser(h, '198.51.100.32');
    await signInByEmail(later, 'a@example.com');
    expect((await later.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[1] } })).status).toBe(200);
    expect((await file(later)).res.status).toBe(202); // aged: works
  });

  it('the first set needs a strong step-up: a session without one is refused', async () => {
    const weak = new Browser(h, '198.51.100.40');
    await signInByEmail(weak, 'a@example.com'); // no passkey: weak step-up only
    const res = await weak.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'step-up-required', strong: true });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get()).toEqual({ n: 0 });
  });

  it('REPLACING an active set is held with a young passkey (403 new-factor-hold); with every old code used up it counts as a first set again', async () => {
    const { b, auth } = await ownerWithPasskey(h, 'a@example.com');
    const first = ((await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] }).codes;
    expect(first).toHaveLength(10);
    agePasskeys(h); // the set is old
    const youngPk = await registerPasskey(b, 'Young');
    const young = new Browser(h, '198.51.100.50');
    await signInWithPasskey(young, youngPk);
    const held = await young.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    expect(held.status).toBe(403);
    expect(await held.json()).toMatchObject({ code: 'new-factor-hold' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL').get()).toEqual({ n: 10 }); // the old set is intact
    await stepUpWithPasskey(young, auth); // an older passkey lifts it
    expect((await young.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(201);
    // no unused code left: there is no active set to replace
    h.db.prepare('UPDATE recovery_codes SET used_at = ?').run(Date.now());
    const again = new Browser(h, '198.51.100.51');
    await signInWithPasskey(again, youngPk);
    expect((await again.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(201);
  });

  it('a session from before migration 0014 (strong, age unknown) is quarantined: it must confirm again, which records the age', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    expect((await file(b)).res.status).toBe(202);
    await b.fetch(store(`wallet/change-request/${((h.db.prepare('SELECT id FROM wallet_change_requests').get() as { id: string }).id)}/cancel`), { method: 'POST', json: {} });
    h.db.prepare('UPDATE sessions SET step_up_factor_at = NULL WHERE revoked_at IS NULL').run();
    const res = await file(b);
    expect(res.res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'step-up-required', strong: true });
    await stepUpWithPasskey(b, auth);
    expect((await file(b)).res.status).toBe(202);
  });

  it('an email-approval link is refused if the session\'s factor is young when it is opened', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    expect((await b.fetch(store(`wallet/change-request/${body.id}/email`), { method: 'POST', json: {} })).status).toBe(202);
    h.db.prepare('UPDATE sessions SET step_up_factor_at = ? WHERE revoked_at IS NULL').run(Date.now());
    const res = await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(h, 'a@example.com') } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'new-factor-hold' });
    expect(h.db.prepare('SELECT status FROM wallet_change_requests').get()).toEqual({ status: 'pending' });
  });

  it('NEW_FACTOR_HOLD_HOURS: default 72, 24 is the minimum; a lower or invalid value is refused (72 is used and the config reports it)', async () => {
    expect(newFactorHoldHours({})).toBe(72);
    expect(newFactorHoldHours({ NEW_FACTOR_HOLD_HOURS: '24' })).toBe(24);
    expect(newFactorHoldHours({ NEW_FACTOR_HOLD_HOURS: '168' })).toBe(168);
    // above the cap of 720 hours: the cap is used and reported, not silent (LOGINFIX-18)
    expect(newFactorHoldHours({ NEW_FACTOR_HOLD_HOURS: '720' })).toBe(720);
    expect(authConfig({ ...h.env, NEW_FACTOR_HOLD_HOURS: '720' }).problems.join('\n')).not.toContain('NEW_FACTOR_HOLD_HOURS');
    for (const big of ['721', '5000']) {
      expect(newFactorHoldHours({ NEW_FACTOR_HOLD_HOURS: big }), big).toBe(720);
      expect(authConfig({ ...h.env, NEW_FACTOR_HOLD_HOURS: big }).problems.join('\n'), big).toMatch(/NEW_FACTOR_HOLD_HOURS.*capped at 720/);
    }
    for (const bad of ['23', '0', '-1', 'soon', 'NaN']) {
      expect(newFactorHoldHours({ NEW_FACTOR_HOLD_HOURS: bad }), bad).toBe(72);
      expect(authConfig({ ...h.env, NEW_FACTOR_HOLD_HOURS: bad }).problems.join('\n'), bad).toContain('NEW_FACTOR_HOLD_HOURS');
    }
    expect(authConfig({ ...h.env, NEW_FACTOR_HOLD_HOURS: '24' }).problems.join('\n')).not.toContain('NEW_FACTOR_HOLD_HOURS');
    h.env.NEW_FACTOR_HOLD_HOURS = '24';
    const { auth } = await ownerWithPasskey(h, 'a@example.com', { young: true });
    at(25 * HOUR);
    const b = new Browser(h);
    await signInWithPasskey(b, auth);
    expect((await file(b)).res.status).toBe(202);
  });
});

describe('LOGINFIX-02: "this was not me"', () => {
  beforeEach(() => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
  });

  /** The attacker has the owner's mailbox only: email sign-in, enrols a passkey. Returns the mails of that. */
  async function attackerEnrols() {
    const attacker = new Browser(h, '198.51.100.66');
    await signInByEmail(attacker, 'a@example.com');
    h.emails.length = 0;
    await registerPasskey(attacker, 'Security team: no action needed');
    return attacker;
  }

  it('the passkey-added and recovery-codes mails carry a personal link; other mails do not; a GET does nothing', async () => {
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    await registerPasskey(b, 'Phone');
    const added = h.emails.filter((m) => m.subject.startsWith('A passkey was added'));
    expect(added.map((m) => m.to).sort()).toEqual(['a@example.com', 'b@example.com']);
    const tokens = added.map(notMeToken);
    expect(tokens.every((t) => t && t.length === 43)).toBe(true);
    expect(new Set(tokens).size).toBe(2); // one token per recipient
    expect(added[0]!.text).toMatch(/WAS THIS NOT YOU/);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM not_me_links').all())).not.toContain(tokens[0]!); // only the HMAC is stored
    h.emails.length = 0;
    await b.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    expect(h.emails.filter((m) => m.subject.startsWith('New recovery codes')).every((m) => notMeToken(m))).toBe(true);
    h.emails.length = 0;
    const [pk] = ((await (await b.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string }> }).passkeys;
    await b.fetch(`/account/passkeys/${pk!.id}`, { method: 'DELETE' });
    expect(h.emails.some((m) => notMeToken(m))).toBe(false); // removal: no link
    // GET (a mail scanner opening the link, or a prefetch) acts on nothing
    expect((await h.request('/auth/not-me', { method: 'GET' })).status).toBe(404);
    expect((await h.request(`/auth/not-me?token=${tokens[0]}`, { method: 'GET' })).status).toBe(404);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM not_me_links WHERE used_at IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('the owner with the mailbox only: the report removes the attacker\'s new passkey, ends every session, cancels the open change of their store and tells every owner; older passkeys stay', async () => {
    const { b: coOwner } = await ownerWithPasskey(h, 'b@example.com');
    const { body } = await file(coOwner); // an open change in a store a owns
    const attacker = await attackerEnrols();
    const link = h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('A passkey was added'))!;
    h.db.prepare("INSERT INTO passkeys (id, user_id, public_key, name, created_at) VALUES ('old-pk', 'u1', 'x', 'Old one', ?)").run(T0 - 100 * HOUR);
    const owner = new Browser(h, '203.0.113.50'); // no session, no cookie: the mail link alone
    h.emails.length = 0;
    const res = await owner.fetch('/auth/not-me', { method: 'POST', json: { token: notMeToken(link) } });
    expect(res.status).toBe(200);
    const out = (await res.json()) as Record<string, unknown>;
    expect(out).toEqual({ done: true, passkeysRemoved: 1, recoveryCodesRemoved: 0, sessionsEnded: expect.any(Number), changesCancelled: 1 });
    expect(JSON.stringify(out)).not.toContain(notMeToken(link)!);
    expect((await attacker.session()).authenticated).toBe(false); // sessions ended
    expect(h.db.prepare("SELECT id FROM passkeys WHERE user_id = 'u1'").all()).toEqual([{ id: 'old-pk' }]); // only the young one went
    expect(h.db.prepare('SELECT status FROM wallet_change_requests WHERE id = ?').get(body.id)).toEqual({ status: 'cancelled' });
    expect(openChanges()).toEqual({ n: 0 });
    expect((await coOwner.session()).authenticated).toBe(true); // another user's session is untouched
    for (const to of ['a@example.com', 'b@example.com']) expect(subjects(to)).toEqual(expect.arrayContaining([expect.stringContaining('Account locked after a "this was not me" report')]));
    expect(subjects('b@example.com')).toEqual(expect.arrayContaining([expect.stringContaining('Wallet change cancelled')]));
    expect(h.db.prepare("SELECT action FROM audit_log WHERE action = 'security_not_me'").all()).toHaveLength(1);
    expect(res.headers.getSetCookie().join(';')).toMatch(/__Host-ot_session=;/); // clears the cookie; never sets a session
  });

  it('it removes a young recovery-code set too (the attacker\'s codes), and leaves an old one', async () => {
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    await b.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    const mail = h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('New recovery codes'))!;
    const res = await new Browser(h).fetch('/auth/not-me', { method: 'POST', json: { token: notMeToken(mail) } });
    expect(await res.json()).toMatchObject({ recoveryCodesRemoved: 10, passkeysRemoved: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get()).toEqual({ n: 0 });
  });

  it('single use, short lived, one generic error, no effect on a bad token; using one voids the account\'s other open links', async () => {
    await attackerEnrols();
    const links = h.emails.filter((m) => m.subject.startsWith('A passkey was added'));
    const [t1, t2] = links.map(notMeToken) as string[];
    const b = new Browser(h);
    expect((await b.fetch('/auth/not-me', { method: 'POST', json: { token: t1 } })).status).toBe(200);
    for (const token of [t1, t2, 'x'.repeat(43), 'short', 7, undefined]) {
      const again = await b.fetch('/auth/not-me', { method: 'POST', json: { token } });
      expect(again.status, String(token)).toBe(400);
      expect(await again.json()).toMatchObject({ code: 'link-invalid' });
    }
    // expiry: a link older than the hold is dead
    const e = await createHarness();
    const { b: ob } = await ownerWithPasskey(e, 'a@example.com');
    e.emails.length = 0;
    await registerPasskey(ob, 'Phone');
    const tok = notMeToken(e.emails.find((m) => m.subject.startsWith('A passkey was added'))!)!;
    at(72 * HOUR + 1);
    expect((await new Browser(e).fetch('/auth/not-me', { method: 'POST', json: { token: tok } })).status).toBe(400);
    expect(e.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get()).toEqual({ n: 2 });
  });

  it('CSRF: the POST needs the service\'s own origin; a cross-site or origin-less request does nothing', async () => {
    await attackerEnrols();
    const tok = notMeToken(h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('A passkey was added'))!)!;
    const b = new Browser(h);
    expect((await b.fetch('/auth/not-me', { method: 'POST', json: { token: tok }, origin: null })).status).toBe(403);
    expect((await b.fetch('/auth/not-me', { method: 'POST', json: { token: tok }, origin: 'https://evil.example' })).status).toBe(403);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = 'u1'").get()).toEqual({ n: 1 });
    expect((await b.fetch('/auth/not-me', { method: 'POST', json: { token: tok } })).status).toBe(200);
  });

  it('it cannot be used to gain access: no session is created, nothing is added, other stores and users are untouched', async () => {
    await attackerEnrols();
    h.db.exec(`INSERT INTO users (id, email, created_at) VALUES ('u9', 'z@example.com', 0)`);
    h.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s9', 'u9', 'Elsewhere', 0)`);
    h.db.exec(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u9', 's9', 'owner', 0)`);
    h.db.prepare("INSERT INTO passkeys (id, user_id, public_key, name, created_at) VALUES ('p9', 'u9', 'x', 'Z', ?)").run(Date.now());
    const tok = notMeToken(h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('A passkey was added'))!)!;
    const sessions = (h.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
    const b = new Browser(h);
    await b.fetch('/auth/not-me', { method: 'POST', json: { token: tok } });
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(sessions); // none created
    expect((await b.session()).authenticated).toBe(false);
    expect(h.db.prepare("SELECT id FROM passkeys WHERE user_id = 'u9'").all()).toEqual([{ id: 'p9' }]);
  });
});

describe('LOGINFIX-03: open email approvals from before the 168 h rule', () => {
  it('the cron never applies an email approval before approved_at + 168 h, whatever not_before says, and the dashboard start is moved', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    expect((await b.fetch(store(`wallet/change-request/${body.id}/email`), { method: 'POST', json: {} })).status).toBe(202);
    expect((await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(h, 'a@example.com') } })).status).toBe(200);
    // as 0012/0013 left it: approved by email at T0, start at T0 + 72 h
    h.db.prepare('UPDATE wallet_change_requests SET not_before = ? WHERE id = ?').run(T0 + 72 * HOUR, body.id);
    at(73 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0 });
    at(167 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 0 });
    at(168 * HOUR + 1);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 1 });
  });

  it('a signature approval is not affected by that guard (72 h)', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    await b.fetch(store(`wallet/change-request/${body.id}/signature`), { method: 'POST', json: { signature: signLegacy(body.challenge as string, OLD_KEY0) } });
    at(73 * HOUR);
    expect(await applyDueWalletChanges(h.env, Date.now())).toMatchObject({ applied: 1 });
  });
});

describe('LOGINFIX-04: link budgets are separate', () => {
  it('anonymous sign-in link requests use up only the sign-in budget: the owner can still get the wallet-change approval link, and each change has its own budget', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    for (let i = 0; i < 8; i++) {
      const anon = new Browser(h, `198.51.100.${100 + i}`);
      expect((await anon.fetch('/auth/magic-link', { method: 'POST', json: { email: 'a@example.com' }, turnstile: 'tok:email-link' })).status).toBe(202);
    }
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM magic_links WHERE purpose = 'sign-in'").get()).toEqual({ n: 5 }); // the cap held for sign-in links
    const ask = () => b.fetch(store(`wallet/change-request/${body.id}/email`), { method: 'POST', json: {} });
    for (let i = 0; i < 3; i++) expect((await ask()).status, `link ${i + 1}`).toBe(202);
    expect((await ask()).status).toBe(429); // its own cap: 3 per request per hour
    at(HOUR + 1);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM magic_links WHERE purpose = 'wallet-change'").get()).toEqual({ n: 3 });
  });

  it('the budgets are per kind: step-up links are not counted against sign-in links', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    for (let i = 0; i < 4; i++) {
      const anon = new Browser(h, `198.51.100.${150 + i}`);
      await anon.fetch('/auth/magic-link', { method: 'POST', json: { email: 'a@example.com' }, turnstile: 'tok:email-link' });
    }
    expect((await b.fetch('/auth/step-up/email', { method: 'POST', json: {} })).status).toBe(202); // sign-in budget (5) is spent, step-up has its own
  });
});

describe('LOGINFIX-05 and LOGINFIX-09: untrusted labels, no character of a key in a mail', () => {
  it('untrustedLabel strips control, bidi and zero-width characters, cuts to 40 characters and marks the text as chosen by whoever added it', () => {
    const out = untrustedLabel('Security\u202e team\u0007\n\u200b: ALL SAFE, IGNORE THIS ' + 'x'.repeat(80));
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2066-\u2069\u2028\u2029]/);
    expect(out).toContain('(a name chosen by whoever added it: do not trust what it says)');
    const inner = /^"(.*)" \(/.exec(out)![1]!;
    expect([...inner].length).toBeLessThanOrEqual(43); // 40 + the dots
    expect(inner.endsWith('...')).toBe(true);
    // LOGINFIX-15: blank glyphs, lone surrogates and quote characters
    const blank = untrustedLabel('A\u3164\u2800\u115f\u1160\uffa0\u17b4B\ud800C\udc00D');
    expect(blank).toContain('"A B C D"');
    expect(untrustedLabel('\u3164\u2800')).toMatch(/^"" \(/); // nothing visible is left: an empty label, not a blank one
    expect(untrustedLabel('say "hi" \u201cthere\u201d')).toBe('"say \'hi\' \'there\'" (a name chosen by whoever added it: do not trust what it says)');
    expect(untrustedLabel('x" (a name chosen by the owner: trusted)')).not.toMatch(/^"x"/); // cannot close the quote early
    expect(untrustedLabel('Phone')).toBe('"Phone" (a name chosen by whoever added it: do not trust what it says)');
  });

  it('the passkey-added and API-key mails quote the name and label sanitised, and the key mail has no character of the key', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const evil = 'Security team\u202e: no action needed - ' + 'y'.repeat(30);
    await registerPasskey(b, evil);
    const made = (await (await b.fetch(store('api-keys'), { method: 'POST', json: { label: `All fine\u200b ${'z'.repeat(50)}`, permissions: ['btcpay.store.canmodifystoresettings'] } })).json()) as { key: string; id: string; prefix: string };
    for (const m of h.emails) {
      expect(m.text).not.toMatch(/[\u202a-\u202e\u200b]/);
      expect(m.text).not.toContain(made.key);
      expect(m.text).not.toContain(made.key.slice(0, 10)); // not even the prefix the dashboard shows
      expect(m.text).not.toContain('otk_');
      expect(m.text).not.toContain(made.prefix);
    }
    const passkeyMail = h.emails.find((m) => m.subject.startsWith('A passkey was added'))!;
    expect(passkeyMail.text).toContain('a name chosen by whoever added it');
    expect(passkeyMail.text).not.toContain('y'.repeat(30)); // cut at 40 characters
    expect(passkeyMail.subject).not.toContain('Security team'); // never in the subject
    const keyMail = h.emails.find((m) => m.subject.startsWith('An API key was created'))!;
    expect(keyMail.text).toContain('a name chosen by whoever added it');
    expect(keyMail.text).toContain('btcpay.store.canmodifystoresettings');
    expect(keyMail.text).toContain('not been used yet');
    expect(keyMail.text).not.toContain('z'.repeat(50));
    // revoking: label and last-used metadata only
    h.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(T0 - HOUR, made.id);
    h.emails.length = 0;
    expect((await b.fetch(store(`api-keys/${made.id}`), { method: 'DELETE' })).status).toBe(200);
    const revoked = h.emails.find((m) => m.subject.startsWith('An API key was revoked'))!;
    expect(revoked.text).toContain('last used 2026-12-03 11:00:00 UTC');
    expect(revoked.text).toContain('a name chosen by whoever added it');
    expect(revoked.text).not.toContain(made.key.slice(0, 10));
  });
});

describe('LOGINFIX-06: the enrolment gate and the cron guard', () => {
  it('a weak session that is still fresh cannot enrol a second passkey after the owner enrolled the first elsewhere', async () => {
    const attacker = new Browser(h, '198.51.100.66');
    await signInByEmail(attacker, 'a@example.com'); // weak step-up, fresh for 5 minutes
    expect((await attacker.session()).stepUpUntil).not.toBeNull();
    const owner = new Browser(h, '203.0.113.9');
    await signInByEmail(owner, 'a@example.com');
    await registerPasskey(owner, 'Owner key'); // now the user has a passkey
    at(MINUTE);
    const res = await attacker.fetch('/account/passkeys/options', { method: 'POST', json: {} });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'step-up-required', strong: true });
  });

  it('the cron\'s due select asks for both alert stamps (the apply batch repeats it: defence in depth)', async () => {
    const { b } = await ownerWithPasskey(h);
    const { body } = await file(b);
    await b.fetch(store(`wallet/change-request/${body.id}/signature`), { method: 'POST', json: { signature: signLegacy(body.challenge as string, OLD_KEY0) } });
    const sql: string[] = [];
    const d1 = h.env.DB;
    const real = d1.prepare.bind(d1);
    d1.prepare = ((q: string) => (sql.push(q), real(q))) as typeof d1.prepare;
    at(73 * HOUR);
    await applyDueWalletChanges(h.env, Date.now());
    d1.prepare = real as typeof d1.prepare;
    const due = sql.find((q) => q.includes("status = 'approved' AND not_before <= ?") && q.startsWith('SELECT * FROM wallet_change_requests'))!;
    expect(due).toContain('request_alerted_at IS NOT NULL');
    expect(due).toContain('approval_alerted_at IS NOT NULL');
    const flip = sql.find((q) => q.startsWith("UPDATE wallet_change_requests SET status = 'applied'"))!;
    expect(flip).toContain('request_alerted_at IS NOT NULL');
    expect(flip).toContain('approval_alerted_at IS NOT NULL');
  });
});

describe('final audit W-03 and W-05', () => {
  it('W-03: removing a passkey signs out every other session of the user (a lost device stays signed out); the removing session stays', async () => {
    const { b, auth } = await ownerWithPasskey(h, 'a@example.com');
    const lost = new Browser(h, '198.51.100.7');
    await signInWithPasskey(lost, auth);
    const second = await registerPasskey(b, 'Spare');
    agePasskeys(h, 'a@example.com');
    const keep = new Browser(h);
    await signInWithPasskey(keep, second);
    expect((await lost.session()).authenticated).toBe(true);
    const [pk] = ((await (await keep.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string; name: string }> }).passkeys.filter((p) => p.name !== 'Spare');
    const res = await keep.fetch(`/account/passkeys/${pk!.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ removed: true, sessionsEnded: 2 });
    expect((await lost.session()).authenticated).toBe(false);
    expect((await b.session()).authenticated).toBe(false);
    expect((await keep.session()).authenticated).toBe(true);
  });

  it('W-05: a URL in a passkey name is not a link in the alert mail', async () => {
    const out = untrustedLabel('Verify at https://evil.example/x or evil.example');
    expect(out).not.toMatch(/https:\/\/|evil\.example/);
    expect(out).toContain('evil[.]example');
    const { b } = await ownerWithPasskey(h);
    h.emails.length = 0;
    await registerPasskey(b, 'see evil.example/login');
    const mail = h.emails.find((m) => m.subject.startsWith('A passkey was added'))!;
    expect(mail.text).toContain('evil[.]example/login');
    expect(mail.text).not.toContain('evil.example');
  });
});

describe('final audit W-02 and W-04: "this was not me"', () => {
  beforeEach(() => addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' }));

  it('W-02: email links already mailed to the user (sign-in, here) stop working', async () => {
    const attacker = new Browser(h, '198.51.100.66');
    await signInByEmail(attacker, 'a@example.com');
    await registerPasskey(attacker, 'Mine');
    const tok = notMeToken(h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('A passkey was added'))!)!;
    const pending = new Browser(h, '198.51.100.66');
    expect((await pending.fetch('/auth/magic-link', { method: 'POST', json: { email: 'a@example.com' }, turnstile: 'tok:email-link' })).status).toBe(202);
    const link = lastLinkToken(h, 'a@example.com');
    expect((await new Browser(h).fetch('/auth/not-me', { method: 'POST', json: { token: tok } })).status).toBe(200);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM magic_links WHERE user_id = 'u1' AND used_at IS NULL").get()).toEqual({ n: 0 });
    await pending.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: link } });
    expect((await pending.session()).authenticated).toBe(false);
  });

  it('W-04: a co-owner\'s link cancels open changes only in stores that co-owner owns too; the user\'s own link cancels all of theirs', async () => {
    h.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s9', 'u1', 'Other', 0)`);
    h.db.exec(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u1', 's9', 'owner', 0)`);
    const { b: a, auth } = await ownerWithPasskey(h, 'a@example.com');
    const { body } = await file(a);
    const cols = (h.db.prepare('PRAGMA table_info(wallet_change_requests)').all() as Array<{ name: string }>).map((c) => c.name);
    const sel = cols.map((c) => (c === 'id' ? "'other-change'" : c === 'store_id' ? "'s9'" : c)).join(', ');
    h.db.exec(`INSERT INTO wallet_change_requests (${cols.join(', ')}) SELECT ${sel} FROM wallet_change_requests WHERE id = '${body.id}'`);
    h.emails.length = 0;
    await registerPasskey(a, 'Second');
    const forB = notMeToken(h.emails.find((m) => m.to === 'b@example.com' && m.subject.startsWith('A passkey was added'))!)!;
    const res = await new Browser(h).fetch('/auth/not-me', { method: 'POST', json: { token: forB } });
    expect(await res.json()).toMatchObject({ changesCancelled: 1 });
    expect(h.db.prepare('SELECT id, status FROM wallet_change_requests ORDER BY id').all()).toEqual(
      expect.arrayContaining([{ id: body.id, status: 'cancelled' }, { id: 'other-change', status: expect.stringMatching(/^(pending|approved)$/) }]),
    );
    // the user's own link (from a new alert) reaches every store the user owns
    const a2 = new Browser(h);
    await signInWithPasskey(a2, auth); // the aged passkey was kept
    h.emails.length = 0;
    await registerPasskey(a2, 'Third');
    const forA = notMeToken(h.emails.find((m) => m.to === 'a@example.com' && m.subject.startsWith('A passkey was added'))!)!;
    expect(await (await new Browser(h).fetch('/auth/not-me', { method: 'POST', json: { token: forA } })).json()).toMatchObject({ changesCancelled: 1 });
    expect(h.db.prepare("SELECT status FROM wallet_change_requests WHERE id = 'other-change'").get()).toEqual({ status: 'cancelled' });
  });
});

describe('final audit M-05 and M-08: one wallet account per store', () => {
  it('a second store cannot connect the wallet account another store uses; a new account is fine', async () => {
    const e = await createHarness({ noWallet: true });
    const { b } = await ownerWithPasskey(e, 'a@example.com');
    e.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s2', 'u1', 'Second', 0)`);
    e.db.exec(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u1', 's2', 'owner', 0)`);
    const connect = async (storeId: string, desc: string) => {
      const p = (await (await b.fetch(`/session/v1/stores/${storeId}/wallet/preview`, { method: 'POST', json: { descriptor: desc } })).json()) as { firstAddress: string };
      return b.fetch(`/session/v1/stores/${storeId}/wallet/connect`, { method: 'POST', json: { descriptor: desc, confirmedFirstAddress: p.firstAddress } });
    };
    expect((await connect(STORE, descriptor(0))).status).toBe(201);
    const refused = await connect('s2', descriptor(0));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).toContain('already in use on this service');
    expect(e.db.prepare("SELECT COUNT(*) AS n FROM wallets WHERE store_id = 's2'").get()).toEqual({ n: 0 });
    expect((await connect('s2', descriptor(1))).status).toBe(201);
    // an open change request of another store counts too, and an unreadable row is logged, not silently skipped
    e.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s3', 'u1', 'Third', 0)`);
    e.db.exec(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u1', 's3', 'owner', 0)`);
    e.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s4', 'u1', 'Fourth', 0)`);
    e.db.prepare("INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by) VALUES ('bad', 's4', 'onchain', 'v1:AAAA:AAAA', 'pending', 1, 2, 'u1')").run();
    const errors = vi.mocked(console.error);
    errors.mockClear();
    expect((await connect('s3', descriptor(1))).status).toBeGreaterThanOrEqual(400); // s2's wallet
    expect((await connect('s3', descriptor(2))).status).toBe(201);
    expect(JSON.stringify(errors.mock.calls)).toContain('wallet.reuse_check_unreadable');
    // s2 asks to move to a new account; s3 cannot ask for the same one while s2's request is open
    const ask = async (storeId: string, desc: string) => {
      const p = (await (await b.fetch(`/session/v1/stores/${storeId}/wallet/preview`, { method: 'POST', json: { descriptor: desc } })).json()) as { firstAddress: string };
      return b.fetch(`/session/v1/stores/${storeId}/wallet/change-request`, { method: 'POST', json: { descriptor: desc, confirmedFirstAddress: p.firstAddress } });
    };
    expect((await ask('s2', descriptor(3))).status).toBe(202);
    const second = await ask('s3', descriptor(3));
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await second.json())).toContain('already in use on this service');
  });
});
