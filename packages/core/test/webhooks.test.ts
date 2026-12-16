import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { btcpaySignature, checkWebhookUrl, parseAllowedPorts, deliveryIdFor, opentillSignature, webhookBody, webhookWants } from '../src/webhooks';

describe('webhook signatures (CODE-13)', () => {
  it('BTCPay-Sig is sha256=hex(HMAC-SHA256(utf8(secret), body))', () => {
    const body = '{"type":"InvoiceSettled"}';
    const expected = `sha256=${createHmac('sha256', 'sëcret').update(body).digest('hex')}`;
    expect(btcpaySignature('sëcret', body)).toBe(expected);
  });

  it('Opentill-Sig binds timestamp and delivery id (WH-01)', () => {
    const sig = opentillSignature('s', 1700000000, 'd1', '{}');
    expect(sig).toBe(`t=1700000000,v1=${createHmac('sha256', 's').update('1700000000.d1.{}').digest('hex')}`);
    expect(opentillSignature('s', 1700000001, 'd1', '{}')).not.toBe(sig);
  });

  it('delivery ids are stable per (event, webhook)', () => {
    expect(deliveryIdFor('e1', 'w1')).toBe(deliveryIdFor('e1', 'w1'));
    expect(deliveryIdFor('e1', 'w1')).not.toBe(deliveryIdFor('e1', 'w2'));
  });

  it('builds a BTCPay-shaped body', () => {
    const body = JSON.parse(webhookBody({
      deliveryId: 'd', webhookId: 'w', type: 'InvoiceSettled', timestamp: 5, storeId: 's', invoiceId: 'i',
      metadata: { orderId: 'A' }, data: { manuallyMarked: false, overPaid: false },
    }));
    expect(body).toEqual({
      deliveryId: 'd', webhookId: 'w', originalDeliveryId: 'd', isRedelivery: false, type: 'InvoiceSettled',
      timestamp: 5, storeId: 's', invoiceId: 'i', metadata: { orderId: 'A' }, manuallyMarked: false, overPaid: false,
    });
  });

  it('event filters and URL checks', () => {
    expect(webhookWants('["*"]', 'InvoiceSettled')).toBe(true);
    expect(webhookWants('["InvoiceExpired"]', 'InvoiceSettled')).toBe(false);
    expect(webhookWants('nope', 'InvoiceSettled')).toBe(false);
    expect(checkWebhookUrl('https://shop.example.com/hook')).toBeUndefined();
    for (const bad of ['http://shop.example.com', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://u:p@a.com', 'https://intranet/x']) {
      expect(checkWebhookUrl(bad)).toBeDefined();
    }
  });

  it('REV-40: trailing dots do not hide local names', () => {
    for (const bad of [
      'https://localhost./x', 'https://localhost../x', 'https://foo.localhost./x', 'https://x.local./x',
      'https://x.internal./x', 'https://x.local/x', 'https://x.internal/x', 'https://a.localhost/x', 'https://host.lan/x',
      'https://nas.home.arpa./x', 'https://example./x', 'https://./x',
    ]) {
      expect(checkWebhookUrl(bad), bad).toBeDefined();
    }
    expect(checkWebhookUrl('https://shop.example.com./hook')).toBeUndefined();
  });

  it('REV-40: IP literals in every encoding are refused', () => {
    for (const bad of [
      'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://0x7f.1/', 'https://127.1/',
      'https://10.0.0.1/', 'https://172.16.0.1/', 'https://192.168.1.1/', 'https://169.254.169.254/', 'https://0.0.0.0/', 'https://8.8.8.8/',
      'https://8.8.8.8./', 'https://[::1]/', 'https://[::]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:7f00:1]/',
      'https://[fe80::1]/', 'https://[fc00::1]/', 'https://[2001:db8::1]/', 'https://[0:0:0:0:0:ffff:a00:1]/', 'https://0300.0250.0.1/',
      'https://3232235777/', 'https://4294967295/', 'https://1.2.3.0x4/',
    ]) {
      expect(checkWebhookUrl(bad), bad).toBeDefined();
    }
  });

  it('REV-40: scheme, userinfo and ports', () => {
    expect(checkWebhookUrl('https://shop.example.com:443/hook')).toBeUndefined();
    expect(checkWebhookUrl('http://shop.example.com/')).toBeDefined();
    expect(checkWebhookUrl('ftp://shop.example.com/')).toBeDefined();
    expect(checkWebhookUrl('https://user@shop.example.com/')).toBeDefined();
    expect(checkWebhookUrl('https://:pw@shop.example.com/')).toBeDefined();
    expect(checkWebhookUrl('https://shop.example.com:22/')).toMatch(/port/);
    expect(checkWebhookUrl('https://shop.example.com:8443/')).toMatch(/port/);
    expect(checkWebhookUrl('https://shop.example.com:8443/', { allowedPorts: [8443] })).toBeUndefined();
    expect(checkWebhookUrl('https://shop.example.com:9000/', { allowedPorts: [8443] })).toMatch(/port/);
    expect(checkWebhookUrl('')).toBeDefined();
    expect(checkWebhookUrl(`https://shop.example.com/${'a'.repeat(3000)}`)).toBeDefined();
    expect(checkWebhookUrl(undefined as unknown as string)).toBeDefined();
  });

  it('WEBHOOK_ALLOWED_PORTS parsing ignores junk and 443', () => {
    expect(parseAllowedPorts(undefined)).toEqual([]);
    expect(parseAllowedPorts('8443, 9443,abc,0,70000,443, -1')).toEqual([8443, 9443]);
  });
});

describe('store events (ADR 0011)', () => {
  it('a store event body has the envelope, the store id and its fields, and no invoice', async () => {
    const { storeEventBody, STORE_EVENT_TYPES } = await import('../src/webhooks');
    const body = JSON.parse(storeEventBody({ deliveryId: 'd', webhookId: 'w', type: 'StoreWalletChangeApproved', timestamp: 1, storeId: 's1', data: { requestId: 'r', effectiveAt: 2 } }));
    expect(body).toEqual({ deliveryId: 'd', webhookId: 'w', originalDeliveryId: 'd', isRedelivery: false, type: 'StoreWalletChangeApproved', timestamp: 1, storeId: 's1', requestId: 'r', effectiveAt: 2 });
    expect(STORE_EVENT_TYPES).toContain('StoreWalletChangeApplied');
    expect(webhookWants('["*"]', 'StoreWalletChangeApplied')).toBe(true);
  });
});
