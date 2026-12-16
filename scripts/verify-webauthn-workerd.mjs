#!/usr/bin/env node
// Proves that @simplewebauthn/server runs on workerd (the Cloudflare Workers runtime), not only on Node:
// bundles a tiny worker exactly as wrangler would (esbuild, ESM, workerd conditions), runs it in Miniflare
// (which embeds workerd), and has it register and then authenticate with a simulated ES256 authenticator
// (apps/worker/test/authenticator.ts). Exit 0 and prints the result when both ceremonies verify.
//
//   node scripts/verify-webauthn-workerd.mjs
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = `
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { SoftAuthenticator } from './apps/worker/test/authenticator.ts';
export default {
  async fetch() {
    const origin = 'https://pay.example.com';
    const rpID = 'pay.example.com';
    const auth = await SoftAuthenticator.create(origin);
    const reg = await generateRegistrationOptions({ rpName: 'Opentill', rpID, userName: 'a@example.com', userID: new Uint8Array(16), attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    const r = await verifyRegistrationResponse({ response: await auth.register(reg), expectedChallenge: reg.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    const cred = r.registrationInfo.credential;
    const opts = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    const a = await verifyAuthenticationResponse({ response: await auth.assert(opts), expectedChallenge: opts.challenge, expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: cred.id, publicKey: cred.publicKey, counter: cred.counter }, requireUserVerification: true });
    let wrongOrigin = 'refused';
    try {
      const o2 = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
      await verifyAuthenticationResponse({ response: await auth.assert(o2, { origin: 'https://evil.example' }), expectedChallenge: o2.challenge, expectedOrigin: origin, expectedRPID: rpID,
        credential: { id: cred.id, publicKey: cred.publicKey, counter: a.authenticationInfo.newCounter }, requireUserVerification: true });
      wrongOrigin = 'ACCEPTED';
    } catch {}
    return Response.json({ runtime: navigator.userAgent, registration: r.verified, authentication: a.verified, newCounter: a.authenticationInfo.newCounter, wrongOrigin });
  },
};`;

const out = await build({
  stdin: { contents: source, resolveDir: root, sourcefile: 'webauthn-check.ts', loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  conditions: ['workerd', 'worker', 'browser'],
  mainFields: ['module', 'main'],
  target: 'es2022',
  write: false,
  logLevel: 'silent',
});
const mf = new Miniflare(convertV4MiniflareOptions({ name: 'webauthn-check', modules: true, script: out.outputFiles[0].text, compatibilityDate: '2025-11-01' }));
try {
  const res = await mf.dispatchFetch('http://localhost/');
  const body = await res.json();
  console.log(JSON.stringify(body));
  if (!body.registration || !body.authentication || body.wrongOrigin !== 'refused' || !/Cloudflare-Workers/.test(body.runtime)) process.exitCode = 1;
} finally {
  await mf.dispose();
}
