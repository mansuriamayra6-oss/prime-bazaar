import express from 'express';
import { requireAuth, requireRole } from './security.ts';
import {
  checkDelhiveryPincodeServiceability,
  checkMultiVendorDelhiveryServiceability,
  getAllSellerWarehousesSummary,
  getDelhiveryAdminStatus,
  isValidIndianPincode,
} from './delhiveryService.ts';

export function createShippingRouter() {
  const router = express.Router();

  // Public B2C Pincode Serviceability Endpoint (with optional multi-vendor warehouse checks)
  // GET /api/shipping/serviceability?pincode=452001[&sellerId=...][&sellerIds=a,b][&productId=...][&productIds=p1,p2]
  router.get('/shipping/serviceability', async (req, res) => {
    const rawPincode = String(req.query.pincode || req.query.filter_codes || '').trim();
    if (!isValidIndianPincode(rawPincode)) {
      const invalidRes = await checkDelhiveryPincodeServiceability(rawPincode, {
        context: 'destination',
      });
      return res.status(400).json({
        success: false,
        ...invalidRes,
      });
    }

    const sellerIdsParam = [
      ...(req.query.sellerId ? [String(req.query.sellerId)] : []),
      ...(req.query.sellerIds ? String(req.query.sellerIds).split(',') : []),
    ]
      .map((s) => s.trim())
      .filter(Boolean);

    const productIdsParam = [
      ...(req.query.productId ? [String(req.query.productId)] : []),
      ...(req.query.productIds ? String(req.query.productIds).split(',') : []),
    ]
      .map((s) => s.trim())
      .filter(Boolean);

    const bypassCache = req.query.fresh === '1' || req.query.fresh === 'true';

    if (sellerIdsParam.length > 0 || productIdsParam.length > 0) {
      const result = await checkMultiVendorDelhiveryServiceability({
        destinationPincode: rawPincode,
        sellerIds: sellerIdsParam,
        productIds: productIdsParam,
        bypassCache,
      });
      const status = result.ok ? 200 : result.httpStatus || 502;
      return res.status(status).json({
        success: result.ok,
        ...result,
      });
    }

    const result = await checkDelhiveryPincodeServiceability(rawPincode, {
      bypassCache,
      context: 'destination',
    });
    const status = result.ok ? 200 : result.httpStatus || 502;
    return res.status(status).json({
      success: result.ok,
      ...result,
    });
  });

  // Multi-Vendor Cart / Checkout Serviceability Endpoint
  // Checks customer destination PIN code + each seller's individual warehouse pickup PIN independently
  router.post('/shipping/serviceability/multi-vendor', async (req, res) => {
    const rawPincode = String(req.body?.pincode || '').trim();
    if (!isValidIndianPincode(rawPincode)) {
      const invalidRes = await checkDelhiveryPincodeServiceability(rawPincode, {
        context: 'destination',
      });
      return res.status(400).json({
        success: false,
        ...invalidRes,
      });
    }

    const sellerIds = Array.isArray(req.body?.sellerIds)
      ? req.body.sellerIds.map((s: any) => String(s || '').trim()).filter(Boolean)
      : [];
    const productIds = Array.isArray(req.body?.productIds)
      ? req.body.productIds.map((p: any) => String(p || '').trim()).filter(Boolean)
      : [];
    const items = Array.isArray(req.body?.items)
      ? req.body.items.map((it: any) => ({
          productId: it?.productId ? String(it.productId).trim() : undefined,
          sellerId: it?.sellerId ? String(it.sellerId).trim() : undefined,
        }))
      : [];

    const result = await checkMultiVendorDelhiveryServiceability({
      destinationPincode: rawPincode,
      sellerIds,
      productIds,
      items,
      bypassCache: Boolean(req.body?.fresh),
    });

    const status = result.ok ? 200 : result.httpStatus || 502;
    return res.status(status).json({
      success: result.ok,
      ...result,
    });
  });

  // Admin Delhivery Integration Status & Error Logs
  router.get('/admin/shipping/delhivery/status', requireAuth, requireRole('ADMIN', 'SUPER_ADMIN'), (_req, res) => {
    res.json({
      success: true,
      delhivery: getDelhiveryAdminStatus(),
      sellerWarehouses: getAllSellerWarehousesSummary(),
    });
  });

  // Admin Live Delhivery PIN Code Test Endpoint
  router.post(
    '/admin/shipping/delhivery/test',
    requireAuth,
    requireRole('ADMIN', 'SUPER_ADMIN'),
    async (req, res) => {
      const rawPincode = String(req.body?.pincode || '').trim();
      const checkWarehouses = Boolean(req.body?.checkSellerWarehouses);
      const sellerIds = Array.isArray(req.body?.sellerIds)
        ? req.body.sellerIds.map((s: any) => String(s || '').trim()).filter(Boolean)
        : checkWarehouses
        ? getAllSellerWarehousesSummary().map((w) => w.sellerId)
        : [];

      if (!isValidIndianPincode(rawPincode)) {
        const invalidRes = await checkDelhiveryPincodeServiceability(rawPincode, {
          context: 'admin_test',
          bypassCache: true,
        });
        return res.status(400).json({
          success: false,
          result: invalidRes,
          delhivery: getDelhiveryAdminStatus(),
        });
      }

      const result =
        sellerIds.length > 0
          ? await checkMultiVendorDelhiveryServiceability({
              destinationPincode: rawPincode,
              sellerIds,
              bypassCache: true,
            })
          : await checkDelhiveryPincodeServiceability(rawPincode, {
              bypassCache: true,
              context: 'admin_test',
            });

      const status = result.ok ? 200 : result.httpStatus || 502;
      return res.status(status).json({
        success: result.ok,
        result,
        delhivery: getDelhiveryAdminStatus(),
      });
    }
  );

  return router;
}
