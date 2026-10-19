import { createHash } from "node:crypto";
import os from "node:os";

/**
 * Stable server-machine fingerprint used to bind a licence to one deployment.
 *
 * Three independent sources, hashed together:
 *   - hostname                       (renaming the server is an intentional re-bind)
 *   - platform + arch                (an OS/hardware swap is an intentional re-bind)
 *   - the lowest non-virtual MAC     (hardware-bound; sorted so interface enumeration order
 *                                     cannot change the answer between boots)
 *
 * Loopback and virtual interfaces are skipped: Docker bridges, VPN tunnels and VM adapters come
 * and go, and a licence that expires because `docker0` appeared is a support call, not a security
 * control. The fingerprint is a binding, not a secret — it is shown to the operator for renewal.
 */
const VIRTUAL_INTERFACE = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg)/i;

export function computeDeviceFingerprint(): string {
  const hostname = os.hostname();
  const platform = `${os.platform()}-${os.arch()}`;

  const macs: string[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!addrs || VIRTUAL_INTERFACE.test(name)) continue;
    for (const addr of addrs) {
      if (addr.internal) continue;
      if (!addr.mac || addr.mac === "00:00:00:00:00:00") continue;
      macs.push(addr.mac.toLowerCase());
    }
  }
  macs.sort();

  const raw = `${hostname}|${platform}|${macs[0] ?? "unknown"}`;
  return createHash("sha256").update(raw).digest("hex");
}

/** Display-safe preview for UI; the full id is what a renewal request needs. */
export function getDeviceFingerprintPreview(fingerprint = computeDeviceFingerprint()): string {
  return `${fingerprint.slice(0, 16)}…`;
}
