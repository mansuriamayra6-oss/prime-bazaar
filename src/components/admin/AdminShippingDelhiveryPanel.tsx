import React, { useEffect, useState } from 'react';
import {
  Truck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  RefreshCw,
  Search,
  Server,
  Clock,
  Store,
  ShieldCheck,
  Loader2,
} from 'lucide-react';
import { api } from '../../services/api';

interface DelhiveryErrorLog {
  id: string;
  timestamp: string;
  pincode: string;
  context: 'destination' | 'seller_warehouse' | 'admin_test';
  sellerId?: string;
  errorType: string;
  httpStatus?: number;
  message: string;
}

interface DelhiveryAdminStatus {
  provider: string;
  connectionStatus: 'CONNECTED' | 'READY' | 'AUTH_ERROR' | 'DEGRADED' | 'UNCONFIGURED';
  environment: 'production' | 'staging';
  isProduction: boolean;
  apiEndpoint: string;
  tokenConfigured: boolean;
  lastSuccessfulTestAt: string | null;
  lastSuccessfulPincode: string | null;
  lastCheckedAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  totalChecks: number;
  successfulChecks: number;
  failedChecks: number;
  errorLogs: DelhiveryErrorLog[];
}

interface SellerWarehouseItem {
  sellerId: string;
  sellerName: string;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  city: string;
  state: string;
  pincode: string;
}

interface AdminShippingDelhiveryPanelProps {
  notify: (msg: string) => void;
}

const statusBadgeStyles: Record<string, string> = {
  CONNECTED: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
  READY: 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
  AUTH_ERROR: 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800',
  DEGRADED: 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800',
  UNCONFIGURED: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-zinc-300 dark:border-zinc-700',
};

export const AdminShippingDelhiveryPanel: React.FC<AdminShippingDelhiveryPanelProps> = ({ notify }) => {
  const [statusData, setStatusData] = useState<DelhiveryAdminStatus | null>(null);
  const [warehouses, setWarehouses] = useState<SellerWarehouseItem[]>([]);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [testPincode, setTestPincode] = useState('452001');
  const [includeWarehouses, setIncludeWarehouses] = useState(true);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<any>(null);

  const loadStatus = async () => {
    setLoadingStatus(true);
    setAuthError(null);
    try {
      const res = await api.adminOps.getDelhiveryStatus();
      setStatusData(res.delhivery || null);
      setWarehouses(Array.isArray(res.sellerWarehouses) ? res.sellerWarehouses : []);
    } catch (err: any) {
      setAuthError(err?.message || 'Sign in as Admin to inspect Delhivery B2C shipping telemetry.');
    } finally {
      setLoadingStatus(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    try {
      const res = await api.adminOps.testDelhiveryPincode({
        pincode: testPincode.trim(),
        checkSellerWarehouses: includeWarehouses,
      });
      setTestResult(res.result || null);
      if (res.delhivery) {
        setStatusData(res.delhivery);
      }
      if (res.result?.ok) {
        notify(`Delhivery test completed for PIN ${res.result.pincode}`);
      } else {
        notify(res.result?.error || 'Delhivery PIN test failed');
      }
    } catch (err: any) {
      notify(err?.message || 'Unable to run Delhivery PIN test.');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-6 mt-6">
      {/* Header Bar */}
      <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
            <Truck className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-bold text-zinc-900 dark:text-white font-display">
              Delhivery B2C Shipping &amp; Serviceability Integration
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Live destination PIN verification, prepaid/COD eligibility, and per-seller warehouse pickup checks
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={loadStatus}
          disabled={loadingStatus}
          className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
          <span>Refresh Telemetry</span>
        </button>
      </div>

      {authError && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{authError}</span>
        </div>
      )}

      {statusData && (
        <>
          {/* Connection Status, Environment & Last Test Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
            <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <span className="text-[11px] font-semibold uppercase text-zinc-500 block">
                Connection Status
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-bold ${
                  statusBadgeStyles[statusData.connectionStatus] || statusBadgeStyles.UNCONFIGURED
                }`}
              >
                {statusData.connectionStatus === 'CONNECTED' || statusData.connectionStatus === 'READY' ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <XCircle className="w-3.5 h-3.5" />
                )}
                <span>{statusData.connectionStatus}</span>
              </span>
              <span className="block text-[11px] text-zinc-500">
                API Token: {statusData.tokenConfigured ? 'Configured on Server' : 'Missing'}
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <span className="text-[11px] font-semibold uppercase text-zinc-500 flex items-center gap-1">
                <Server className="w-3.5 h-3.5 text-indigo-500" />
                <span>Environment</span>
              </span>
              <span className="text-sm font-bold text-zinc-900 dark:text-white block uppercase">
                {statusData.isProduction ? 'Production Environment' : 'Staging Environment'}
              </span>
              <span className="block text-[10px] font-mono text-zinc-500 truncate" title={statusData.apiEndpoint}>
                {statusData.apiEndpoint}
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <span className="text-[11px] font-semibold uppercase text-zinc-500 flex items-center gap-1">
                <Clock className="w-3.5 h-3.5 text-emerald-500" />
                <span>Last Successful API Test</span>
              </span>
              <span className="text-xs font-bold text-zinc-900 dark:text-white block">
                {statusData.lastSuccessfulTestAt
                  ? new Date(statusData.lastSuccessfulTestAt).toLocaleString('en-IN')
                  : 'No successful test recorded yet'}
              </span>
              <span className="block text-[11px] text-zinc-500 font-mono">
                {statusData.lastSuccessfulPincode
                  ? `Verified PIN: ${statusData.lastSuccessfulPincode}`
                  : 'Run test below with PIN 452001'}
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <span className="text-[11px] font-semibold uppercase text-zinc-500 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-zinc-400" />
                <span>API Check Volume</span>
              </span>
              <span className="text-xl font-bold font-mono text-zinc-900 dark:text-white block">
                {statusData.totalChecks}
              </span>
              <span className="block text-[11px] text-zinc-500">
                {statusData.successfulChecks} passed · {statusData.failedChecks} failed
              </span>
            </div>
          </div>

          {/* Live PIN Code Testing Field */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-bold text-zinc-900 dark:text-white font-display">
                  PIN Code Testing Console
                </h4>
                <p className="text-xs text-zinc-500">
                  Test live Delhivery B2C serviceability response (bypassing cache) for any 6-digit Indian PIN code
                </p>
              </div>
              <div className="flex gap-1.5">
                {['452001', '110001', '400050'].map(pin => (
                  <button
                    key={pin}
                    type="button"
                    onClick={() => setTestPincode(pin)}
                    className="px-2 py-1 rounded-md bg-zinc-100 dark:bg-zinc-800 text-[11px] font-mono font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                  >
                    {pin}
                  </button>
                ))}
              </div>
            </div>

            <form onSubmit={handleRunTest} className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  maxLength={6}
                  placeholder="Enter 6-digit PIN code (e.g. 452001)"
                  value={testPincode}
                  onChange={e => setTestPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-xs font-mono"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeWarehouses}
                  onChange={e => setIncludeWarehouses(e.target.checked)}
                  className="accent-rose-600 rounded w-4 h-4"
                />
                <span>Verify all seller warehouse pickup PINs</span>
              </label>

              <button
                type="submit"
                disabled={testing}
                className="px-4 py-2 rounded-xl bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 text-xs font-semibold hover:bg-zinc-800 dark:hover:bg-zinc-200 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{testing ? 'Testing Delhivery API...' : 'Run PIN Code Test'}</span>
              </button>
            </form>

            {testResult && (
              <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200 dark:border-zinc-700 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {testResult.serviceable ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    ) : (
                      <XCircle className="w-4 h-4 text-rose-600" />
                    )}
                    <span className="font-bold text-zinc-900 dark:text-white">
                      PIN {testResult.pincode} · {testResult.serviceable ? 'Serviceable' : 'Unavailable'}
                    </span>
                    {testResult.city && (
                      <span className="text-zinc-500">
                        ({testResult.city}
                        {testResult.state_code ? `, ${testResult.state_code}` : ''})
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-mono text-zinc-500">
                    Env: {testResult.environment}
                  </span>
                </div>

                {testResult.error ? (
                  <p className="text-rose-600 dark:text-rose-400 font-medium">{testResult.error}</p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                    <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700">
                      <span className="text-zinc-400 block">Serviceable</span>
                      <strong className={testResult.serviceable ? 'text-emerald-600' : 'text-rose-600'}>
                        {String(Boolean(testResult.serviceable))}
                      </strong>
                    </div>
                    <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700">
                      <span className="text-zinc-400 block">Prepaid Available</span>
                      <strong className={testResult.prepaid_available ? 'text-emerald-600' : 'text-zinc-500'}>
                        {String(Boolean(testResult.prepaid_available))}
                      </strong>
                    </div>
                    <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700">
                      <span className="text-zinc-400 block">COD Available</span>
                      <strong className={testResult.cod_available ? 'text-emerald-600' : 'text-amber-600'}>
                        {String(Boolean(testResult.cod_available))}
                      </strong>
                    </div>
                    <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700">
                      <span className="text-zinc-400 block">Pickup Available</span>
                      <strong className={testResult.pickup_available ? 'text-emerald-600' : 'text-rose-600'}>
                        {String(Boolean(testResult.pickup_available))}
                      </strong>
                    </div>
                  </div>
                )}

                {testResult.remarks && (
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-300">
                    <strong>Remarks:</strong> {testResult.remarks}
                  </p>
                )}

                {Array.isArray(testResult.seller_shipments) && testResult.seller_shipments.length > 0 && (
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-700 space-y-1.5">
                    <span className="text-[10px] font-bold uppercase text-zinc-500 block">
                      Seller Warehouse Pickup Checks
                    </span>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {testResult.seller_shipments.map((sh: any) => (
                        <div
                          key={`${sh.sellerId}-${sh.warehouseId}`}
                          className="p-2.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 flex items-center justify-between gap-2 text-[11px]"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold text-zinc-900 dark:text-white block truncate">
                              {sh.sellerName}
                            </span>
                            <span className="text-zinc-500 font-mono text-[10px]">
                              {sh.warehouseCity} ({sh.warehousePincode})
                            </span>
                            {sh.reason && <span className="block text-[10px] text-rose-600">{sh.reason}</span>}
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded font-semibold shrink-0 ${
                              sh.pickup_available
                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                                : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {sh.pickup_available ? 'Pickup Ready' : 'Pickup Blocked'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Seller Pickup Warehouse Locations */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-5 space-y-3">
            <h4 className="text-sm font-bold text-zinc-900 dark:text-white font-display flex items-center gap-2">
              <Store className="w-4 h-4 text-indigo-500" />
              <span>Multi-Vendor Seller Warehouse Locations ({warehouses.length})</span>
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              {warehouses.map(wh => (
                <div
                  key={`${wh.sellerId}-${wh.warehouseId}`}
                  className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/40 border border-zinc-200 dark:border-zinc-800 space-y-1"
                >
                  <span className="font-bold text-zinc-900 dark:text-white block truncate">{wh.sellerName}</span>
                  <span className="text-[11px] text-zinc-500 block truncate">{wh.warehouseName}</span>
                  <div className="flex items-center justify-between pt-1 text-[11px] font-mono">
                    <span className="text-zinc-600 dark:text-zinc-300">
                      {wh.city}, {wh.state}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 font-bold">
                      {wh.pincode || 'No PIN'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Delhivery API Error Logs */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-zinc-900 dark:text-white font-display">
                Delhivery API Error Logs ({statusData.errorLogs.length})
              </h4>
              {statusData.lastErrorAt && (
                <span className="text-[11px] text-zinc-500">
                  Last error: {new Date(statusData.lastErrorAt).toLocaleString('en-IN')}
                </span>
              )}
            </div>

            {statusData.errorLogs.length === 0 ? (
              <p className="text-xs text-zinc-500 py-4 text-center">
                No Delhivery API or serviceability errors recorded.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[10px] uppercase text-zinc-500">
                      <th className="py-2 pr-3">Time</th>
                      <th className="py-2 pr-3">PIN</th>
                      <th className="py-2 pr-3">Context</th>
                      <th className="py-2 pr-3">Error Type</th>
                      <th className="py-2 pr-3">HTTP</th>
                      <th className="py-2">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                    {statusData.errorLogs.map(log => (
                      <tr key={log.id} className="align-top">
                        <td className="py-2 pr-3 whitespace-nowrap text-[11px] text-zinc-500 font-mono">
                          {new Date(log.timestamp).toLocaleTimeString('en-IN')}
                        </td>
                        <td className="py-2 pr-3 font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                          {log.pincode}
                        </td>
                        <td className="py-2 pr-3 text-[11px] text-zinc-500">{log.context}</td>
                        <td className="py-2 pr-3">
                          <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-mono text-[10px] font-semibold">
                            {log.errorType}
                          </span>
                        </td>
                        <td className="py-2 pr-3 font-mono text-[11px] text-zinc-500">
                          {log.httpStatus || '—'}
                        </td>
                        <td className="py-2 text-zinc-700 dark:text-zinc-300">{log.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
