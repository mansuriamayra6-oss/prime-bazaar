import crypto from 'crypto';
import { INITIAL_PRODUCTS } from '../data/mockData.ts';
import { dbProducts, dbSellers } from './v1Router.ts';
import { listWarehouses } from './warehouseAndShipping.ts';
import { sellerPickupAddresses } from './paymentFinanceEngine.ts';
import { getOffersForProduct } from './marketplaceExpansionService.ts';

// =============================================================================
// DELHIVERY B2C PINCODE SERVICEABILITY & MULTI-VENDOR WAREHOUSE ENGINE
// =============================================================================

export const DELHIVERY_PRODUCTION_API_URL = 'https://track.delhivery.com/c/api/pin-codes/json/';
export const DELHIVERY_STAGING_API_URL = 'https://staging-express.delhivery.com/c/api/pin-codes/json/';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_ERROR_LOGS = 100;

export type DelhiveryEnvironment = 'production' | 'staging';
export type DelhiveryConnectionStatus =
  | 'CONNECTED'
  | 'READY'
  | 'AUTH_ERROR'
  | 'DEGRADED'
  | 'UNCONFIGURED';

export type DelhiveryErrorType =
  | 'INVALID_PINCODE'
  | 'AUTH_NOT_CONFIGURED'
  | 'AUTH_FAILED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'API_ERROR'
  | 'EMPTY_RESULT';

export interface DelhiveryErrorLogRecord {
  id: string;
  timestamp: string;
  pincode: string;
  context: 'destination' | 'seller_warehouse' | 'admin_test';
  sellerId?: string;
  errorType: DelhiveryErrorType;
  httpStatus?: number;
  message: string;
}

export interface DelhiveryPincodeCheckResult {
  ok: boolean;
  pincode: string;
  serviceable: boolean;
  prepaid_available: boolean;
  cod_available: boolean;
  pickup_available: boolean;
  city: string | null;
  state_code: string | null;
  remarks: string;
  environment: DelhiveryEnvironment;
  checkedAt: string;
  cached?: boolean;
  error?: string;
  errorType?: DelhiveryErrorType;
  httpStatus?: number;
}

export interface ResolvedSellerWarehouseLocation {
  sellerId: string;
  sellerName: string;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  city: string;
  state: string;
  pincode: string;
}

export interface SellerWarehouseShipmentServiceability {
  sellerId: string;
  sellerName: string;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  warehouseCity: string;
  warehouseState: string;
  warehousePincode: string;
  productIds: string[];
  pickup_available: boolean;
  pickup_city: string | null;
  pickup_remarks: string;
  destination_serviceable: boolean;
  shipment_serviceable: boolean;
  prepaid_available: boolean;
  cod_available: boolean;
  reason: string | null;
  error: string | null;
}

export interface MultiVendorServiceabilityResult extends DelhiveryPincodeCheckResult {
  destination_serviceable: boolean;
  all_warehouses_pickup_available: boolean;
  seller_shipments: SellerWarehouseShipmentServiceability[];
}

export type DelhiveryFetchFn = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

let fetchOverrideForTest: DelhiveryFetchFn | null = null;
let timeoutOverrideMs: number | null = null;

interface DelhiveryCacheEntry {
  result: DelhiveryPincodeCheckResult;
  expiresAt: number;
}

const pincodeCache = new Map<string, DelhiveryCacheEntry>();
const delhiveryErrorLogs: DelhiveryErrorLogRecord[] = [];

const telemetryState: {
  connectionStatus: DelhiveryConnectionStatus | null;
  lastSuccessfulTestAt: string | null;
  lastSuccessfulPincode: string | null;
  lastCheckedAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  totalChecks: number;
  successfulChecks: number;
  failedChecks: number;
} = {
  connectionStatus: null,
  lastSuccessfulTestAt: null,
  lastSuccessfulPincode: null,
  lastCheckedAt: null,
  lastErrorAt: null,
  lastErrorMessage: null,
  totalChecks: 0,
  successfulChecks: 0,
  failedChecks: 0,
};

export function setDelhiveryFetchForTesting(fn: DelhiveryFetchFn | null, customTimeoutMs?: number | null) {
  fetchOverrideForTest = fn;
  timeoutOverrideMs = typeof customTimeoutMs === 'number' && customTimeoutMs > 0 ? customTimeoutMs : null;
  pincodeCache.clear();
}

export function resetDelhiveryTelemetryForTesting() {
  pincodeCache.clear();
  delhiveryErrorLogs.length = 0;
  telemetryState.connectionStatus = null;
  telemetryState.lastSuccessfulTestAt = null;
  telemetryState.lastSuccessfulPincode = null;
  telemetryState.lastCheckedAt = null;
  telemetryState.lastErrorAt = null;
  telemetryState.lastErrorMessage = null;
  telemetryState.totalChecks = 0;
  telemetryState.successfulChecks = 0;
  telemetryState.failedChecks = 0;
}

export function normalizeDelhiveryToken(rawValue: string | undefined): string {
  let token = String(rawValue || '').trim();
  // Strip accidental surrounding quotes from env secret entry
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    token = token.slice(1, -1).trim();
  }
  // Strip accidental "Token " or "Bearer " prefix if user pasted full header value
  token = token.replace(/^(?:token|bearer)\s+/i, '').trim();
  return token;
}

export function getDelhiveryConfig() {
  const token = normalizeDelhiveryToken(process.env.DELHIVERY_API_TOKEN);
  const rawEnv = (process.env.DELHIVERY_ENVIRONMENT || 'production').trim().toLowerCase();
  const environment: DelhiveryEnvironment =
    rawEnv === 'staging' || rawEnv === 'sandbox' ? 'staging' : 'production';
  const apiUrl = environment === 'staging' ? DELHIVERY_STAGING_API_URL : DELHIVERY_PRODUCTION_API_URL;
  return {
    token,
    configured: Boolean(token),
    environment,
    apiUrl,
  };
}

export function isValidIndianPincode(pincode: string): boolean {
  const clean = String(pincode || '').trim();
  return /^[1-9][0-9]{5}$/.test(clean);
}

function sanitizeErrorMessage(rawMessage: string, token: string): string {
  let msg = String(rawMessage || 'Delhivery API error').trim();
  if (token && msg.includes(token)) {
    msg = msg.split(token).join('[REDACTED]');
  }
  return msg.slice(0, 280);
}

function recordDelhiveryError(entry: Omit<DelhiveryErrorLogRecord, 'id' | 'timestamp'>) {
  const record: DelhiveryErrorLogRecord = {
    id: `dlv_err_${crypto.randomBytes(5).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  delhiveryErrorLogs.unshift(record);
  if (delhiveryErrorLogs.length > MAX_ERROR_LOGS) {
    delhiveryErrorLogs.length = MAX_ERROR_LOGS;
  }
  telemetryState.lastErrorAt = record.timestamp;
  telemetryState.lastErrorMessage = record.message;
  return record;
}

function parseDelhiveryFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  const s = String(value ?? '').trim().toUpperCase();
  return s === 'Y' || s === 'YES' || s === 'TRUE' || s === '1';
}

function hasBlockingRemark(remarks: string): boolean {
  const upper = remarks.toUpperCase();
  return /\b(NSZ|NON[\s-]*SERVICEABLE|UNSERVICEABLE|EMBARGO|BLACKLISTED|SUSPENDED)\b/.test(upper);
}

export async function checkDelhiveryPincodeServiceability(
  rawPincode: string,
  options: {
    bypassCache?: boolean;
    context?: 'destination' | 'seller_warehouse' | 'admin_test';
    sellerId?: string;
  } = {}
): Promise<DelhiveryPincodeCheckResult> {
  const pincode = String(rawPincode || '').trim();
  const context = options.context || 'destination';
  const cfg = getDelhiveryConfig();
  const checkedAt = new Date().toISOString();

  if (!isValidIndianPincode(pincode)) {
    const errMsg = 'Invalid Indian PIN code. Please provide a valid 6-digit PIN code (e.g. 452001).';
    telemetryState.totalChecks += 1;
    telemetryState.failedChecks += 1;
    telemetryState.lastCheckedAt = checkedAt;
    recordDelhiveryError({
      pincode: pincode.slice(0, 12) || '(empty)',
      context,
      sellerId: options.sellerId,
      errorType: 'INVALID_PINCODE',
      httpStatus: 400,
      message: errMsg,
    });
    return {
      ok: false,
      pincode,
      serviceable: false,
      prepaid_available: false,
      cod_available: false,
      pickup_available: false,
      city: null,
      state_code: null,
      remarks: '',
      environment: cfg.environment,
      checkedAt,
      error: errMsg,
      errorType: 'INVALID_PINCODE',
      httpStatus: 400,
    };
  }

  if (!cfg.configured) {
    const errMsg = 'Delhivery API token is not configured on the server.';
    telemetryState.totalChecks += 1;
    telemetryState.failedChecks += 1;
    telemetryState.lastCheckedAt = checkedAt;
    telemetryState.connectionStatus = 'UNCONFIGURED';
    recordDelhiveryError({
      pincode,
      context,
      sellerId: options.sellerId,
      errorType: 'AUTH_NOT_CONFIGURED',
      httpStatus: 503,
      message: errMsg,
    });
    return {
      ok: false,
      pincode,
      serviceable: false,
      prepaid_available: false,
      cod_available: false,
      pickup_available: false,
      city: null,
      state_code: null,
      remarks: '',
      environment: cfg.environment,
      checkedAt,
      error: errMsg,
      errorType: 'AUTH_NOT_CONFIGURED',
      httpStatus: 503,
    };
  }

  const cacheKey = `${cfg.environment}:${pincode}`;
  if (!options.bypassCache) {
    const cached = pincodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ...cached.result,
        cached: true,
      };
    }
  }

  const timeoutMs = timeoutOverrideMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const activeFetch = fetchOverrideForTest || fetch;

  telemetryState.totalChecks += 1;
  telemetryState.lastCheckedAt = checkedAt;

  try {
    const targetUrl = new URL(cfg.apiUrl);
    targetUrl.searchParams.set('filter_codes', pincode);

    const resp = await activeFetch(targetUrl.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Token ${cfg.token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    const rawText = await resp.text();
    let payload: any = null;
    try {
      payload = rawText ? JSON.parse(rawText) : null;
    } catch {
      payload = null;
    }

    if (resp.status === 401 || resp.status === 403) {
      const apiDetail = sanitizeErrorMessage(
        payload?.detail || payload?.message || payload?.error || `Authentication failed (HTTP ${resp.status})`,
        cfg.token
      );
      telemetryState.failedChecks += 1;
      telemetryState.connectionStatus = 'AUTH_ERROR';
      recordDelhiveryError({
        pincode,
        context,
        sellerId: options.sellerId,
        errorType: 'AUTH_FAILED',
        httpStatus: resp.status,
        message: `Delhivery authentication error: ${apiDetail}`,
      });
      return {
        ok: false,
        pincode,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: '',
        environment: cfg.environment,
        checkedAt,
        error: 'Delhivery API authentication failed. Please verify DELHIVERY_API_TOKEN.',
        errorType: 'AUTH_FAILED',
        httpStatus: 502,
      };
    }

    if (!resp.ok || !payload || typeof payload !== 'object') {
      const detail = sanitizeErrorMessage(
        payload?.error || payload?.message || payload?.detail || `Delhivery returned HTTP ${resp.status}`,
        cfg.token
      );
      telemetryState.failedChecks += 1;
      telemetryState.connectionStatus = 'DEGRADED';
      recordDelhiveryError({
        pincode,
        context,
        sellerId: options.sellerId,
        errorType: 'API_ERROR',
        httpStatus: resp.status || 502,
        message: detail,
      });
      return {
        ok: false,
        pincode,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: '',
        environment: cfg.environment,
        checkedAt,
        error: `Delhivery serviceability check failed (${resp.status || 'invalid response'}).`,
        errorType: 'API_ERROR',
        httpStatus: 502,
      };
    }

    if (payload.error || payload.Error) {
      const apiErr = sanitizeErrorMessage(String(payload.error || payload.Error), cfg.token);
      const isAuthErr = /token|auth|unauthorized|credential/i.test(apiErr);
      telemetryState.failedChecks += 1;
      telemetryState.connectionStatus = isAuthErr ? 'AUTH_ERROR' : 'DEGRADED';
      recordDelhiveryError({
        pincode,
        context,
        sellerId: options.sellerId,
        errorType: isAuthErr ? 'AUTH_FAILED' : 'API_ERROR',
        httpStatus: 502,
        message: apiErr,
      });
      return {
        ok: false,
        pincode,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: '',
        environment: cfg.environment,
        checkedAt,
        error: apiErr,
        errorType: isAuthErr ? 'AUTH_FAILED' : 'API_ERROR',
        httpStatus: 502,
      };
    }

    const deliveryCodes = Array.isArray(payload.delivery_codes) ? payload.delivery_codes : [];
    if (deliveryCodes.length === 0) {
      // Empty result from Delhivery: API responded cleanly, PIN is NOT serviceable
      telemetryState.successfulChecks += 1;
      telemetryState.connectionStatus = 'CONNECTED';
      telemetryState.lastSuccessfulTestAt = checkedAt;
      if (context !== 'seller_warehouse' || !telemetryState.lastSuccessfulPincode) {
        telemetryState.lastSuccessfulPincode = pincode;
      }

      const emptyResult: DelhiveryPincodeCheckResult = {
        ok: true,
        pincode,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: 'PIN code not serviceable by Delhivery',
        environment: cfg.environment,
        checkedAt,
      };
      pincodeCache.set(cacheKey, { result: emptyResult, expiresAt: Date.now() + CACHE_TTL_MS });
      return emptyResult;
    }

    // Prefer exact PIN match inside delivery_codes
    const matchedEntry =
      deliveryCodes.find((entry: any) => {
        const pc = entry?.postal_code || entry;
        return String(pc?.pin || '').trim() === pincode;
      }) || deliveryCodes[0];

    const postal = matchedEntry?.postal_code || matchedEntry;
    if (!postal || typeof postal !== 'object') {
      telemetryState.failedChecks += 1;
      telemetryState.connectionStatus = 'DEGRADED';
      recordDelhiveryError({
        pincode,
        context,
        sellerId: options.sellerId,
        errorType: 'EMPTY_RESULT',
        httpStatus: 200,
        message: 'Delhivery returned an empty postal_code record.',
      });
      return {
        ok: true,
        pincode,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: 'PIN code not serviceable by Delhivery',
        environment: cfg.environment,
        checkedAt,
      };
    }

    const parsedPin = String(postal.pin || pincode).trim();
    const city = postal.city ? String(postal.city).trim() : null;
    const stateCode = postal.state_code ? String(postal.state_code).trim() : null;
    const remarks = postal.remarks ? String(postal.remarks).trim() : '';
    const rawPrepaid = parseDelhiveryFlag(postal.pre_paid);
    const rawCod = parseDelhiveryFlag(postal.cash);
    const rawPickup = parseDelhiveryFlag(postal.pickup);
    const blocked = hasBlockingRemark(remarks);

    const prepaid_available = !blocked && rawPrepaid;
    const cod_available = !blocked && rawCod;
    const pickup_available = !blocked && rawPickup;
    const serviceable = !blocked && (prepaid_available || cod_available);

    telemetryState.successfulChecks += 1;
    telemetryState.connectionStatus = 'CONNECTED';
    telemetryState.lastSuccessfulTestAt = checkedAt;
    if (context !== 'seller_warehouse' || !telemetryState.lastSuccessfulPincode) {
      telemetryState.lastSuccessfulPincode = parsedPin || pincode;
    }

    const result: DelhiveryPincodeCheckResult = {
      ok: true,
      pincode: parsedPin || pincode,
      serviceable,
      prepaid_available,
      cod_available,
      pickup_available,
      city,
      state_code: stateCode,
      remarks,
      environment: cfg.environment,
      checkedAt,
    };
    pincodeCache.set(cacheKey, { result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
    const errorType: DelhiveryErrorType = isAbort ? 'TIMEOUT' : 'NETWORK_ERROR';
    const message = isAbort
      ? 'Delhivery API request timed out after 10 seconds.'
      : sanitizeErrorMessage(err?.message || 'Network error while contacting Delhivery API.', cfg.token);

    telemetryState.failedChecks += 1;
    telemetryState.connectionStatus = 'DEGRADED';
    recordDelhiveryError({
      pincode,
      context,
      sellerId: options.sellerId,
      errorType,
      httpStatus: isAbort ? 504 : 502,
      message,
    });

    return {
      ok: false,
      pincode,
      serviceable: false,
      prepaid_available: false,
      cod_available: false,
      pickup_available: false,
      city: null,
      state_code: null,
      remarks: '',
      environment: cfg.environment,
      checkedAt,
      error: message,
      errorType,
      httpStatus: isAbort ? 504 : 502,
    };
  } finally {
    clearTimeout(timer);
  }
}

// =============================================================================
// MULTI-VENDOR SELLER WAREHOUSE LOCATION RESOLUTION & SERVICEABILITY
// =============================================================================

export function resolveSellerWarehouseLocation(sellerId: string): ResolvedSellerWarehouseLocation {
  const seller = dbSellers.get(sellerId);
  const sellerName = seller?.businessName || seller?.sellerName || `Seller ${sellerId}`;

  // 1. Check active seller pickup addresses (most explicit vendor dispatch address)
  const pickupList = (sellerPickupAddresses.get(sellerId) || []).filter((p) => p.isActive);
  const defaultPickup = pickupList.find((p) => p.isDefault) || pickupList[0];

  // 2. Check registered seller warehouse records
  const sellerWarehouses = listWarehouses(sellerId).filter((w) => w.isActive);
  const primaryWh = sellerWarehouses[0];

  // Prefer warehouse record if seller created/updated one, or pickup address from onboarding
  const warehousePincode = String(
    defaultPickup?.pincode || primaryWh?.pincode || seller?.pickupAddress?.pinCode || ''
  ).trim();
  const city = String(
    defaultPickup?.city || primaryWh?.city || seller?.pickupAddress?.city || ''
  ).trim();
  const state = String(
    defaultPickup?.state || primaryWh?.state || seller?.pickupAddress?.state || ''
  ).trim();

  return {
    sellerId,
    sellerName,
    warehouseId: primaryWh?.id || defaultPickup?.id || `wh-${sellerId}`,
    warehouseCode: primaryWh?.code || `WH-${sellerId.toUpperCase()}`,
    warehouseName: primaryWh?.name || defaultPickup?.label || `${sellerName} Fulfillment Hub`,
    city: city || 'Unknown',
    state: state || 'India',
    pincode: warehousePincode,
  };
}

export function getAllSellerWarehousesSummary(): ResolvedSellerWarehouseLocation[] {
  const seenSellers = new Set<string>();
  const list: ResolvedSellerWarehouseLocation[] = [];

  for (const seller of dbSellers.values()) {
    seenSellers.add(seller.id);
    list.push(resolveSellerWarehouseLocation(seller.id));
  }
  for (const wh of listWarehouses()) {
    if (wh.sellerId && !seenSellers.has(wh.sellerId)) {
      seenSellers.add(wh.sellerId);
      list.push(resolveSellerWarehouseLocation(wh.sellerId));
    }
  }
  return list;
}

function resolveSellerIdForProduct(productId: string): string | null {
  const dbp = dbProducts.get(productId);
  if (dbp?.sellerId) return dbp.sellerId;

  const initProd = INITIAL_PRODUCTS.find((p) => p.id === productId);
  if (initProd?.sellerId) return initProd.sellerId;

  const offers = getOffersForProduct(productId);
  if (Array.isArray(offers) && offers.length > 0) {
    const defaultOffer = offers.find((o) => o.isDefault) || offers[0];
    if (defaultOffer?.sellerId) return defaultOffer.sellerId;
  }

  return null;
}

export async function checkMultiVendorDelhiveryServiceability(params: {
  destinationPincode: string;
  sellerIds?: string[];
  productIds?: string[];
  items?: Array<{ productId?: string; sellerId?: string }>;
  bypassCache?: boolean;
}): Promise<MultiVendorServiceabilityResult> {
  // 1. Check customer destination PIN code first
  const destResult = await checkDelhiveryPincodeServiceability(params.destinationPincode, {
    bypassCache: params.bypassCache,
    context: 'destination',
  });

  // Group requested products under each distinct seller shipment
  const sellerProductMap = new Map<string, Set<string>>();

  const addSeller = (sid: string | null | undefined, pid?: string) => {
    const cleanSid = String(sid || '').trim();
    if (!cleanSid) return;
    if (!sellerProductMap.has(cleanSid)) {
      sellerProductMap.set(cleanSid, new Set<string>());
    }
    if (pid) {
      sellerProductMap.get(cleanSid)!.add(pid);
    }
  };

  for (const sid of params.sellerIds || []) {
    addSeller(sid);
  }
  for (const pid of params.productIds || []) {
    const cleanPid = String(pid || '').trim();
    if (!cleanPid) continue;
    const sid = resolveSellerIdForProduct(cleanPid);
    if (sid) addSeller(sid, cleanPid);
  }
  for (const item of params.items || []) {
    const pid = item.productId ? String(item.productId).trim() : undefined;
    const sid = item.sellerId ? String(item.sellerId).trim() : pid ? resolveSellerIdForProduct(pid) : null;
    if (sid) addSeller(sid, pid);
  }

  // If destination check failed or returned an API error, do NOT fabricate serviceability
  if (!destResult.ok) {
    const failedShipments: SellerWarehouseShipmentServiceability[] = Array.from(
      sellerProductMap.entries()
    ).map(([sellerId, prodSet]) => {
      const wh = resolveSellerWarehouseLocation(sellerId);
      return {
        sellerId: wh.sellerId,
        sellerName: wh.sellerName,
        warehouseId: wh.warehouseId,
        warehouseCode: wh.warehouseCode,
        warehouseName: wh.warehouseName,
        warehouseCity: wh.city,
        warehouseState: wh.state,
        warehousePincode: wh.pincode,
        productIds: Array.from(prodSet),
        pickup_available: false,
        pickup_city: null,
        pickup_remarks: '',
        destination_serviceable: false,
        shipment_serviceable: false,
        prepaid_available: false,
        cod_available: false,
        reason: destResult.error || 'Destination PIN code check failed.',
        error: destResult.error || null,
      };
    });

    return {
      ...destResult,
      destination_serviceable: false,
      all_warehouses_pickup_available: false,
      seller_shipments: failedShipments,
    };
  }

  // 2. Independently verify pickup availability at EACH seller's warehouse PIN code
  // Never assume destination serviceability confirms pickup availability at any seller warehouse.
  const sellerEntries = Array.from(sellerProductMap.entries());
  const sellerShipments = await Promise.all(
    sellerEntries.map(async ([sellerId, prodSet]): Promise<SellerWarehouseShipmentServiceability> => {
      const wh = resolveSellerWarehouseLocation(sellerId);
      const productIds = Array.from(prodSet);

      if (!isValidIndianPincode(wh.pincode)) {
        const msg = `Seller warehouse pickup PIN code is missing or invalid for ${wh.sellerName}.`;
        recordDelhiveryError({
          pincode: wh.pincode || '(missing)',
          context: 'seller_warehouse',
          sellerId: wh.sellerId,
          errorType: 'INVALID_PINCODE',
          httpStatus: 400,
          message: msg,
        });
        return {
          sellerId: wh.sellerId,
          sellerName: wh.sellerName,
          warehouseId: wh.warehouseId,
          warehouseCode: wh.warehouseCode,
          warehouseName: wh.warehouseName,
          warehouseCity: wh.city,
          warehouseState: wh.state,
          warehousePincode: wh.pincode,
          productIds,
          pickup_available: false,
          pickup_city: null,
          pickup_remarks: '',
          destination_serviceable: destResult.serviceable,
          shipment_serviceable: false,
          prepaid_available: false,
          cod_available: false,
          reason: msg,
          error: msg,
        };
      }

      const pickupRes = await checkDelhiveryPincodeServiceability(wh.pincode, {
        bypassCache: params.bypassCache,
        context: 'seller_warehouse',
        sellerId: wh.sellerId,
      });

      const pickupAvailable = Boolean(pickupRes.ok && pickupRes.pickup_available);
      const shipmentServiceable = Boolean(destResult.serviceable && pickupAvailable);

      let reason: string | null = null;
      if (!pickupRes.ok) {
        reason = pickupRes.error || `Could not verify pickup at seller warehouse ${wh.pincode}.`;
      } else if (!pickupAvailable) {
        reason = `Delhivery pickup unavailable at seller warehouse PIN ${wh.pincode} (${wh.city}).`;
      } else if (!destResult.serviceable) {
        reason = `Customer destination PIN ${destResult.pincode} is not serviceable.`;
      }

      return {
        sellerId: wh.sellerId,
        sellerName: wh.sellerName,
        warehouseId: wh.warehouseId,
        warehouseCode: wh.warehouseCode,
        warehouseName: wh.warehouseName,
        warehouseCity: wh.city,
        warehouseState: wh.state,
        warehousePincode: wh.pincode,
        productIds,
        pickup_available: pickupAvailable,
        pickup_city: pickupRes.city,
        pickup_remarks: pickupRes.remarks,
        destination_serviceable: destResult.serviceable,
        shipment_serviceable: shipmentServiceable,
        prepaid_available: shipmentServiceable && destResult.prepaid_available,
        cod_available: shipmentServiceable && destResult.cod_available,
        reason,
        error: pickupRes.error || null,
      };
    })
  );

  const hasSellers = sellerShipments.length > 0;
  const allWarehousesPickupAvailable = !hasSellers || sellerShipments.every((s) => s.pickup_available);
  const anySellerErrored = sellerShipments.some((s) => Boolean(s.error));
  const combinedServiceable = destResult.serviceable && allWarehousesPickupAvailable;
  const combinedPrepaid = combinedServiceable && destResult.prepaid_available;
  const combinedCod = combinedServiceable && destResult.cod_available;

  let combinedRemarks = destResult.remarks;
  if (hasSellers && destResult.serviceable && !allWarehousesPickupAvailable) {
    const blockedWarehouses = sellerShipments
      .filter((s) => !s.pickup_available)
      .map((s) => `${s.sellerName} (${s.warehousePincode || 'unconfigured'})`)
      .join(', ');
    combinedRemarks = `Destination ${destResult.pincode} is deliverable, but Delhivery pickup is unavailable at: ${blockedWarehouses}.`;
  }

  return {
    ...destResult,
    ok: destResult.ok && !anySellerErrored,
    serviceable: combinedServiceable,
    prepaid_available: combinedPrepaid,
    cod_available: combinedCod,
    pickup_available: hasSellers ? allWarehousesPickupAvailable : destResult.pickup_available,
    remarks: combinedRemarks,
    destination_serviceable: destResult.serviceable,
    all_warehouses_pickup_available: allWarehousesPickupAvailable,
    seller_shipments: sellerShipments,
  };
}

export function getDelhiveryAdminStatus() {
  const cfg = getDelhiveryConfig();
  let connectionStatus: DelhiveryConnectionStatus;
  if (!cfg.configured) {
    connectionStatus = 'UNCONFIGURED';
  } else if (telemetryState.connectionStatus) {
    connectionStatus = telemetryState.connectionStatus;
  } else {
    connectionStatus = 'READY';
  }

  return {
    provider: 'DELHIVERY_B2C',
    connectionStatus,
    environment: cfg.environment,
    isProduction: cfg.environment === 'production',
    apiEndpoint: cfg.apiUrl,
    tokenConfigured: cfg.configured,
    lastSuccessfulTestAt: telemetryState.lastSuccessfulTestAt,
    lastSuccessfulPincode: telemetryState.lastSuccessfulPincode,
    lastCheckedAt: telemetryState.lastCheckedAt,
    lastErrorAt: telemetryState.lastErrorAt,
    lastErrorMessage: telemetryState.lastErrorMessage,
    totalChecks: telemetryState.totalChecks,
    successfulChecks: telemetryState.successfulChecks,
    failedChecks: telemetryState.failedChecks,
    errorLogs: delhiveryErrorLogs.slice(0, 50),
  };
}
