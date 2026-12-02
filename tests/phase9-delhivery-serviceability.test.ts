import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import http from 'http';

process.env.PRIMEBAZAAR_TEST_MODE = '1';
process.env.ADMIN_ACCESS_PASS = process.env.ADMIN_ACCESS_PASS || 'AdminPhase9TestPass!9';

const ORIG_DLV_TOKEN = process.env.DELHIVERY_API_TOKEN;
const ORIG_DLV_ENV = process.env.DELHIVERY_ENVIRONMENT;
const TEST_DLV_TOKEN = 'dlv_test_secret_token_998877';

const { app } = await import('../server');
const { setDelhiveryFetchForTesting, resetDelhiveryTelemetryForTesting } = await import(
  '../src/server/delhiveryService'
);

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let customerToken = '';

async function requestJson(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: any;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  let bodyPayload: string | undefined;
  if (options.body !== undefined) {
    bodyPayload = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: bodyPayload,
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

beforeAll(async () => {
  process.env.DELHIVERY_API_TOKEN = TEST_DLV_TOKEN;
  process.env.DELHIVERY_ENVIRONMENT = 'production';

  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const admRes = await requestJson('/api/auth/admin/login', {
    method: 'POST',
    body: {
      email: 'ops-lead@primebazaar.in',
      password: process.env.ADMIN_ACCESS_PASS,
    },
  });
  expect(admRes.status).toBe(200);
  adminToken = admRes.data.token;

  const custRes = await requestJson('/api/auth/register', {
    method: 'POST',
    body: {
      name: 'Phase9 Shopper',
      email: `p9_shopper_${Date.now()}@example.com`,
      phone: '9876549910',
      password: 'ShopperPass123!',
    },
  });
  expect(custRes.status).toBe(201);
  customerToken = custRes.data.token;
});

beforeEach(() => {
  process.env.DELHIVERY_API_TOKEN = TEST_DLV_TOKEN;
  process.env.DELHIVERY_ENVIRONMENT = 'production';
  resetDelhiveryTelemetryForTesting();
  setDelhiveryFetchForTesting(null);
});

afterAll(async () => {
  setDelhiveryFetchForTesting(null);
  resetDelhiveryTelemetryForTesting();
  if (ORIG_DLV_TOKEN === undefined) delete process.env.DELHIVERY_API_TOKEN;
  else process.env.DELHIVERY_API_TOKEN = ORIG_DLV_TOKEN;
  if (ORIG_DLV_ENV === undefined) delete process.env.DELHIVERY_ENVIRONMENT;
  else process.env.DELHIVERY_ENVIRONMENT = ORIG_DLV_ENV;

  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('Phase 9: Delhivery B2C Pincode Serviceability & Multi-Vendor Warehouses', () => {
  test('validates 6-digit Indian PIN codes and rejects invalid inputs before calling Delhivery', async () => {
    let fetchCalls = 0;
    setDelhiveryFetchForTesting(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ delivery_codes: [] }), { status: 200 });
    });

    for (const invalidPin of ['123', '052001', '45200A', '']) {
      const res = await requestJson(`/api/shipping/serviceability?pincode=${encodeURIComponent(invalidPin)}`);
      expect(res.status).toBe(400);
      expect(res.data.serviceable).toBe(false);
      expect(res.data.errorType).toBe('INVALID_PINCODE');
    }
    expect(fetchCalls).toBe(0);
  });

  test('calls Delhivery production endpoint with Authorization Token and parses PIN 452001 & 110001', async () => {
    const capturedRequests: Array<{ url: string; auth: string | null }> = [];
    setDelhiveryFetchForTesting(async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      capturedRequests.push({ url: urlStr, auth: headers.get('Authorization') });

      const parsed = new URL(urlStr);
      const pin = parsed.searchParams.get('filter_codes');

      if (pin === '452001') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              {
                postal_code: {
                  pin: 452001,
                  city: 'Indore',
                  state_code: 'MP',
                  pre_paid: 'Y',
                  cash: 'Y',
                  pickup: 'Y',
                  remarks: '',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }

      if (pin === '110001') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              {
                postal_code: {
                  pin: 110001,
                  city: 'New Delhi',
                  state_code: 'DL',
                  pre_paid: 'Y',
                  cash: 'N',
                  pickup: 'Y',
                  remarks: 'Prepaid only zone',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ delivery_codes: [] }), { status: 200 });
    });

    // Test PIN 452001
    const indoreRes = await requestJson('/api/shipping/serviceability?pincode=452001');
    expect(indoreRes.status).toBe(200);
    expect(indoreRes.data.serviceable).toBe(true);
    expect(indoreRes.data.prepaid_available).toBe(true);
    expect(indoreRes.data.cod_available).toBe(true);
    expect(indoreRes.data.pickup_available).toBe(true);
    expect(indoreRes.data.city).toBe('Indore');
    expect(indoreRes.data.environment).toBe('production');

    // Test PIN 110001 (Prepaid Y, COD N)
    const delhiRes = await requestJson('/api/shipping/serviceability?pincode=110001');
    expect(delhiRes.status).toBe(200);
    expect(delhiRes.data.serviceable).toBe(true);
    expect(delhiRes.data.prepaid_available).toBe(true);
    expect(delhiRes.data.cod_available).toBe(false);
    expect(delhiRes.data.pickup_available).toBe(true);
    expect(delhiRes.data.city).toBe('New Delhi');
    expect(delhiRes.data.remarks).toBe('Prepaid only zone');

    expect(capturedRequests.length).toBe(2);
    expect(capturedRequests[0].url).toBe('https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=452001');
    expect(capturedRequests[0].auth).toBe(`Token ${TEST_DLV_TOKEN}`);
    expect(capturedRequests[1].url).toBe('https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=110001');
  });

  test('never reports serviceability on empty delivery_codes, NSZ remarks, auth failure, API error, or timeout, and never leaks token', async () => {
    // 1. Empty delivery_codes
    setDelhiveryFetchForTesting(async () => new Response(JSON.stringify({ delivery_codes: [] }), { status: 200 }));
    const emptyRes = await requestJson('/api/shipping/serviceability?pincode=799999');
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.data.serviceable).toBe(false);
    expect(emptyRes.data.prepaid_available).toBe(false);
    expect(emptyRes.data.cod_available).toBe(false);

    // 2. Blocking remark NSZ
    setDelhiveryFetchForTesting(
      async () =>
        new Response(
          JSON.stringify({
            delivery_codes: [
              {
                postal_code: {
                  pin: 799998,
                  city: 'Remote',
                  pre_paid: 'Y',
                  cash: 'Y',
                  pickup: 'Y',
                  remarks: 'NSZ embargo',
                },
              },
            ],
          }),
          { status: 200 }
        )
    );
    const nszRes = await requestJson('/api/shipping/serviceability?pincode=799998');
    expect(nszRes.data.serviceable).toBe(false);

    // 3. Auth failure 401
    setDelhiveryFetchForTesting(
      async () =>
        new Response(JSON.stringify({ detail: `Invalid token ${TEST_DLV_TOKEN}` }), {
          status: 401,
        })
    );
    const authFailRes = await requestJson('/api/shipping/serviceability?pincode=452001');
    expect(authFailRes.status).toBe(502);
    expect(authFailRes.data.serviceable).toBe(false);
    expect(authFailRes.data.errorType).toBe('AUTH_FAILED');
    expect(JSON.stringify(authFailRes.data)).not.toContain(TEST_DLV_TOKEN);

    // 4. Timeout via AbortController
    setDelhiveryFetchForTesting(async (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }, 35);
    const timeoutRes = await requestJson('/api/shipping/serviceability?pincode=452001&fresh=1');
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.data.serviceable).toBe(false);
    expect(timeoutRes.data.errorType).toBe('TIMEOUT');
  });

  test('checks destination PIN and independently verifies each seller warehouse pickup PIN in multi-vendor orders', async () => {
    setDelhiveryFetchForTesting(async (input) => {
      const pin = new URL(typeof input === 'string' ? input : input.toString()).searchParams.get('filter_codes');
      // Customer destination 452001 is serviceable for prepaid & COD
      if (pin === '452001') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              { postal_code: { pin: 452001, city: 'Indore', pre_paid: 'Y', cash: 'Y', pickup: 'Y', remarks: '' } },
            ],
          }),
          { status: 200 }
        );
      }
      // Seller 1 warehouse (Varanasi 221001) supports pickup
      if (pin === '221001') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              { postal_code: { pin: 221001, city: 'Varanasi', pre_paid: 'Y', cash: 'Y', pickup: 'Y', remarks: '' } },
            ],
          }),
          { status: 200 }
        );
      }
      // Seller 2 warehouse (Tirupur 641601) has pickup UNAVAILABLE ('N')
      if (pin === '641601') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              {
                postal_code: {
                  pin: 641601,
                  city: 'Tirupur',
                  pre_paid: 'Y',
                  cash: 'N',
                  pickup: 'N',
                  remarks: 'Reverse/forward pickup paused',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ delivery_codes: [] }), { status: 200 });
    });

    const mvRes = await requestJson('/api/shipping/serviceability/multi-vendor', {
      method: 'POST',
      body: {
        pincode: '452001',
        sellerIds: ['seller-1', 'seller-2'],
      },
    });

    expect(mvRes.status).toBe(200);
    expect(mvRes.data.destination_serviceable).toBe(true);
    expect(mvRes.data.all_warehouses_pickup_available).toBe(false);
    // Must NOT report overall serviceability when one seller warehouse lacks pickup availability
    expect(mvRes.data.serviceable).toBe(false);
    expect(mvRes.data.seller_shipments.length).toBe(2);

    const s1 = mvRes.data.seller_shipments.find((s: any) => s.sellerId === 'seller-1');
    const s2 = mvRes.data.seller_shipments.find((s: any) => s.sellerId === 'seller-2');
    expect(s1.pickup_available).toBe(true);
    expect(s1.shipment_serviceable).toBe(true);
    expect(s2.pickup_available).toBe(false);
    expect(s2.shipment_serviceable).toBe(false);
  });

  test('enforces Admin RBAC on Delhivery status/test endpoints, updates telemetry, and hides API token', async () => {
    const custDenied = await requestJson('/api/admin/shipping/delhivery/status', {
      token: customerToken,
    });
    expect(custDenied.status).toBe(403);

    setDelhiveryFetchForTesting(async (input) => {
      const pin = new URL(typeof input === 'string' ? input : input.toString()).searchParams.get('filter_codes');
      if (pin === '452001') {
        return new Response(
          JSON.stringify({
            delivery_codes: [
              { postal_code: { pin: 452001, city: 'Indore', pre_paid: 'Y', cash: 'Y', pickup: 'Y', remarks: '' } },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          delivery_codes: [
            { postal_code: { pin: Number(pin), city: 'Hub City', pre_paid: 'Y', cash: 'Y', pickup: 'Y', remarks: '' } },
          ],
        }),
        { status: 200 }
      );
    });

    const testRes = await requestJson('/api/admin/shipping/delhivery/test', {
      method: 'POST',
      token: adminToken,
      body: { pincode: '452001', checkSellerWarehouses: true },
    });

    expect(testRes.status).toBe(200);
    expect(testRes.data.result.serviceable).toBe(true);
    expect(testRes.data.delhivery.connectionStatus).toBe('CONNECTED');
    expect(testRes.data.delhivery.isProduction).toBe(true);
    expect(typeof testRes.data.delhivery.lastSuccessfulTestAt).toBe('string');
    expect(testRes.data.delhivery.lastSuccessfulPincode).toBe('452001');
    expect(JSON.stringify(testRes.data)).not.toContain(TEST_DLV_TOKEN);

    const statusRes = await requestJson('/api/admin/shipping/delhivery/status', {
      token: adminToken,
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.delhivery.connectionStatus).toBe('CONNECTED');
    expect(Array.isArray(statusRes.data.sellerWarehouses)).toBe(true);
    expect(statusRes.data.sellerWarehouses.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(statusRes.data)).not.toContain(TEST_DLV_TOKEN);

    const healthRes = await requestJson('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.data.delhiveryConfigured).toBe(true);
    expect(healthRes.data.delhiveryEnv).toBe('production');
  });
});
