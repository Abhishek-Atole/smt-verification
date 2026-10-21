import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Stable server-machine fingerprint used to bind a licence to one deployment.
 *
 * Four independent sources, hashed together:
 *   - hostname                       (renaming the server is an intentional re-bind)
 *   - platform + arch                (an OS/hardware swap is an intentional re-bind)
 *   - the lowest non-virtual MAC     (hardware-bound; sorted so interface enumeration order
 *                                     cannot change the answer between boots)
 *   - /etc/machine-id                (generated at OS install; survives reboots, normally changes
 *                                     on a fresh install. A raw disk/VM clone may preserve it, so
 *                                     it is an additional binding, not a clone-proof guarantee.)
 *
 * Loopback and virtual interfaces are skipped: Docker bridges, VPN tunnels and VM adapters come
 * and go, and a licence that expires because `docker0` appeared is a support call, not a security
 * control. The fingerprint is a binding, not a secret — it is shown to the operator for renewal.
 *
 * The MAC comes from sysfs rather than `os.networkInterfaces()`: the latter only reports an
 * interface while it has an address, so an unplugged cable or a down link changed the fingerprint
 * (and broke the licence). sysfs names every physical interface regardless of link state. Only
 * permanent addresses count — Wi-Fi randomisation (`addr_assign_type` != 0) must not re-bind the
 * licence every time the laptop reconnects. Falls back to the interface list where sysfs is
 * unavailable (non-Linux / containers) or has no physical permanent address.
 */
const VIRTUAL_INTERFACE = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg)/i;
const MACHINE_ID_PATHS = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
const SYSFS_NET = "/sys/class/net";

function isValidMac(mac: string): boolean {
  const lower = mac.toLowerCase();
  return (
    /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(lower) &&
    lower !== "00:00:00:00:00:00" &&
    lower !== "ff:ff:ff:ff:ff:ff"
  );
}

function readMachineId(): string {
  for (const path of MACHINE_ID_PATHS) {
    try {
      const id = readFileSync(path, "utf-8").trim();
      if (id) return id;
    } catch {
      // try the next path
    }
  }
  return "no-machine-id";
}

/** Permanent MACs of physically-backed interfaces, read from sysfs (link state irrelevant). */
function readPermanentMacs(): string[] {
  let names: string[];
  try {
    names = readdirSync(SYSFS_NET);
  } catch {
    return []; // not Linux, or /sys is not mounted
  }

  const macs: string[] = [];
  for (const name of names) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    const dir = path.join(SYSFS_NET, name);
    // Bridges, bonds, veth and tunnels have no backing device.
    if (!existsSync(path.join(dir, "device"))) continue;

    try {
      const assigned = readFileSync(path.join(dir, "addr_assign_type"), "utf-8").trim();
      // 0 = permanently assigned by the vendor. 1/2/3 = random or locally set.
      if (assigned && assigned !== "0") continue;
    } catch {
      // Older kernels do not expose it; the device link is the physical proof available.
    }

    try {
      const mac = readFileSync(path.join(dir, "address"), "utf-8").trim().toLowerCase();
      if (isValidMac(mac)) macs.push(mac);
    } catch {
      // unreadable — try the next interface
    }
  }
  return macs;
}

function readNetworkInterfaceMacs(): string[] {
  const macs: string[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!addrs || VIRTUAL_INTERFACE.test(name)) continue;
    for (const addr of addrs) {
      if (addr.internal) continue;
      if (!addr.mac || !isValidMac(addr.mac)) continue;
      macs.push(addr.mac.toLowerCase());
    }
  }
  return macs;
}

export function computeDeviceFingerprint(): string {
  const hostname = os.hostname();
  const platform = `${os.platform()}-${os.arch()}`;

  const permanent = readPermanentMacs();
  const macs = (permanent.length > 0 ? permanent : readNetworkInterfaceMacs()).sort();
  const primaryMac = [...new Set(macs)][0] ?? "unknown";

  const raw = `${hostname}|${platform}|${primaryMac}|${readMachineId()}`;
  return createHash("sha256").update(raw).digest("hex");
}

/** Display-safe preview for UI; the full id is what a renewal request needs. */
export function getDeviceFingerprintPreview(fingerprint = computeDeviceFingerprint()): string {
  return `${fingerprint.slice(0, 16)}…`;
}
