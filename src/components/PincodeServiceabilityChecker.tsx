import React, { useEffect, useState } from 'react';
import {
  MapPin,
  CheckCircle2,
  XCircle,
  Truck,
  CreditCard,
  Banknote,
  Loader2,
  AlertTriangle,
  Store,
} from 'lucide-react';
import { api } from '../services/api';

export interface SellerShipmentCheck {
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

export interface DelhiveryServiceabilityData {
  ok: boolean;
  pincode: string;
  serviceable: boolean;
  prepaid_available: boolean;
  cod_available: boolean;
  pickup_available: boolean;
  city: string | null;
  state_code: string | null;
  remarks: string;
  environment?: string;
  checkedAt?: string;
  error?: string;
  errorType?: string;
  destination_serviceable?: boolean;
  all_warehouses_pickup_available?: boolean;
  seller_shipments?: SellerShipmentCheck[];
}

interface PincodeServiceabilityCheckerProps {
  title?: string;
  initialPincode?: string;
  autoCheckOnValidInitial?: boolean;
  sellerIds?: string[];
  productIds?: string[];
  items?: Array<{ productId?: string; sellerId?: string }>;
  compact?: boolean;
  extraNotes?: string;
  onResultChange?: (result: DelhiveryServiceabilityData | null) => void;
}

const VALID_PIN_REGEX = /^[1-9][0-9]{5}$/;

export const PincodeServiceabilityChecker: React.FC<PincodeServiceabilityCheckerProps> = ({
  title = 'Check Delivery & COD Serviceability',
  initialPincode = '',
  autoCheckOnValidInitial = false,
  sellerIds,
  productIds,
  items,
  compact = false,
  extraNotes,
  onResultChange,
}) => {
  const [pincode, setPincode] = useState(initialPincode.replace(/\D/g, '').slice(0, 6));
  const [loading, setLoading] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [result, setResult] = useState<DelhiveryServiceabilityData | null>(null);

  const runCheck = async (targetPin: string) => {
    const cleanPin = targetPin.replace(/\D/g, '').trim();
    if (!VALID_PIN_REGEX.test(cleanPin)) {
      const msg = 'Enter a valid 6-digit Indian PIN code (e.g. 452001).';
      setValidationError(msg);
      setResult(null);
      onResultChange?.(null);
      return;
    }

    setValidationError(null);
    setLoading(true);
    try {
      const hasMultiVendorScope =
        (items && items.length > 0) ||
        (sellerIds && sellerIds.length > 0) ||
        (productIds && productIds.length > 0);

      const res: DelhiveryServiceabilityData = hasMultiVendorScope
        ? await api.shipping.checkMultiVendor({
            pincode: cleanPin,
            sellerIds,
            productIds,
            items,
          })
        : await api.shipping.checkServiceability(cleanPin);

      setResult(res);
      onResultChange?.(res);
    } catch (err: any) {
      const fallbackErr: DelhiveryServiceabilityData = {
        ok: false,
        pincode: cleanPin,
        serviceable: false,
        prepaid_available: false,
        cod_available: false,
        pickup_available: false,
        city: null,
        state_code: null,
        remarks: '',
        error: err?.message || 'Unable to verify PIN code serviceability right now.',
      };
      setResult(fallbackErr);
      onResultChange?.(fallbackErr);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const clean = initialPincode.replace(/\D/g, '').slice(0, 6);
    if (clean && clean !== pincode) {
      setPincode(clean);
    }
    if (autoCheckOnValidInitial && VALID_PIN_REGEX.test(clean)) {
      void runCheck(clean);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPincode, autoCheckOnValidInitial, items?.length, sellerIds?.join(','), productIds?.join(',')]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runCheck(pincode);
  };

  return (
    <div
      className={`${
        compact ? 'p-3 rounded-xl' : 'p-4 rounded-2xl'
      } bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200 dark:border-zinc-800 space-y-2.5`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
          <MapPin className="w-3.5 h-3.5 text-rose-600 shrink-0" />
          <span>{title}</span>
        </div>
        <span className="text-[10px] font-medium text-zinc-500 dark:text-zinc-400">
          Delhivery B2C
        </span>
      </div>

      <form onSubmit={handleSubmit} className="flex gap-2">
        <input
          type="text"
          inputMode="numeric"
          maxLength={6}
          aria-label="Enter 6-digit Indian PIN code"
          placeholder="Enter PIN (e.g. 452001)"
          value={pincode}
          onChange={e => {
            const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
            setPincode(digits);
            if (validationError) setValidationError(null);
          }}
          className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg text-zinc-900 dark:text-white focus:outline-none focus:border-zinc-900 dark:focus:border-zinc-400"
        />
        <button
          type="submit"
          disabled={loading}
          className="px-4 py-2 bg-zinc-900 text-white dark:bg-white dark:text-zinc-900 text-xs font-semibold rounded-lg hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5 shrink-0"
        >
          {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{loading ? 'Checking...' : 'Check'}</span>
        </button>
      </form>

      {loading && (
        <div className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 font-medium">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600" />
          <span>Checking PIN code...</span>
        </div>
      )}

      {validationError && !loading && (
        <p className="text-xs text-rose-600 dark:text-rose-400 flex items-center gap-1.5 font-medium">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{validationError}</span>
        </p>
      )}

      {result && !loading && (
        <div className="space-y-2 pt-1 text-xs">
          {!result.ok || result.error ? (
            <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-300 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <XCircle className="w-3.5 h-3.5 shrink-0" />
                <span>Delivery unavailable</span>
              </div>
              <p className="text-[11px] leading-snug">{result.error || 'Serviceability check could not be completed.'}</p>
            </div>
          ) : result.serviceable ? (
            <div className="p-2.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-900/40 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Delivery available
                    {result.city ? ` · ${result.city}${result.state_code ? `, ${result.state_code}` : ''}` : ''}
                  </span>
                </span>
                <span className="font-mono text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                  {result.pincode}
                </span>
              </div>

              <div className="flex flex-wrap gap-2 text-[11px]">
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-medium ${
                    result.prepaid_available
                      ? 'bg-white dark:bg-zinc-900 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                      : 'bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-500'
                  }`}
                >
                  <CreditCard className="w-3 h-3" />
                  <span>{result.prepaid_available ? 'Prepaid available' : 'Prepaid unavailable'}</span>
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-medium ${
                    result.cod_available
                      ? 'bg-white dark:bg-zinc-900 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                      : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  <Banknote className="w-3 h-3" />
                  <span>{result.cod_available ? 'COD available' : 'COD unavailable'}</span>
                </span>
              </div>

              {result.remarks && (
                <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{result.remarks}</p>
              )}
              {extraNotes && (
                <p className="flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300">
                  <Truck className="w-3 h-3 text-zinc-400 shrink-0" />
                  <span>{extraNotes}</span>
                </p>
              )}
            </div>
          ) : (
            <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-300 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>Delivery unavailable</span>
                </span>
                <span className="font-mono text-[11px]">{result.pincode}</span>
              </div>
              {result.destination_serviceable && result.all_warehouses_pickup_available === false ? (
                <p className="text-[11px] leading-snug">
                  {result.remarks || 'Destination PIN is serviceable, but seller warehouse pickup is unavailable.'}
                </p>
              ) : (
                <p className="text-[11px] leading-snug">
                  {result.remarks || `Delhivery B2C delivery is currently unavailable for PIN ${result.pincode}.`}
                </p>
              )}
            </div>
          )}

          {/* Multi-Vendor Seller Warehouse Breakdown */}
          {Array.isArray(result.seller_shipments) && result.seller_shipments.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block">
                Seller Warehouse Dispatch Verification ({result.seller_shipments.length})
              </span>
              <div className="space-y-1">
                {result.seller_shipments.map(sh => (
                  <div
                    key={`${sh.sellerId}-${sh.warehouseId}`}
                    className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 flex items-start justify-between gap-2 text-[11px]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-semibold text-zinc-800 dark:text-zinc-200 truncate">
                        <Store className="w-3 h-3 text-zinc-400 shrink-0" />
                        <span className="truncate">{sh.sellerName}</span>
                      </div>
                      <span className="text-[10px] text-zinc-500 block">
                        Origin: {sh.warehouseCity} ({sh.warehousePincode || 'Unconfigured'})
                      </span>
                      {sh.reason && (
                        <span className="text-[10px] text-rose-600 dark:text-rose-400 block mt-0.5">
                          {sh.reason}
                        </span>
                      )}
                    </div>
                    <span
                      className={`text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                        sh.shipment_serviceable
                          ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                          : sh.pickup_available
                          ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                          : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {sh.shipment_serviceable
                        ? 'Pickup & Delivery OK'
                        : sh.pickup_available
                        ? 'Pickup OK · Dest Blocked'
                        : 'Pickup Unavailable'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
