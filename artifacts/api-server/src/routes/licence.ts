import { Router, type IRouter } from "express";
import { verifyLicence } from "../lib/licence/verify";
import { computeDeviceFingerprint } from "../lib/licence/device-id";

/**
 * The only licence routes reachable while the app is locked.
 *
 * `device-id` is what the error page and the admin "Copy device ID" button read to request a
 * renewal. `status` is the deliberately small public view the expiry banner uses (validity and
 * days remaining only); the full details — client, key id — live behind admin auth in the admin
 * router. Neither route returns any part of the `.lic` file, and there is no raw key to return.
 */
const router: IRouter = Router();

router.get("/device-id", (_req, res) => {
  res.json({ fingerprint: computeDeviceFingerprint() });
});

router.get("/status", (_req, res) => {
  const result = verifyLicence();
  if (result.valid) {
    res.json({
      valid: true,
      daysRemaining: result.daysRemaining,
      validUntil: result.payload.validUntil,
    });
    return;
  }
  res.json({ valid: false, reason: result.reason, message: result.message });
});

export default router;
