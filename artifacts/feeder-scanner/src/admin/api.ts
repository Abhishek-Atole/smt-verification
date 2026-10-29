// Typed fetch client for the admin backend.
// All admin requests are same-origin (Express serves the SPA and the API),
// so credentials: 'include' just attaches the smt_admin_token cookie that
// /api/admin/auth/login set on path=/api/admin.

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  // PRD §2.8 — every admin request carries X-Requested-With so the server
  // CSRF guard lets us through. The header is harmless on GETs but the
  // server only requires it on state-changing methods.
  const headers: Record<string, string> = { "X-Requested-With": "XMLHttpRequest" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(`/api${path}`, {
    method,
    credentials: "include",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const json = (await res.json()) as { error?: string; message?: string };
      // Some handlers send a machine code in `error` plus a human sentence in
      // `message` — always prefer the sentence; code-only shapes still fall through.
      detail = json.message ?? json.error ?? detail;
    } catch { /* ignore */ }
    throw new ApiError(res.status, detail);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ─── Auth ────────────────────────────────────────────────────────────────
// `mustChange` is true for the seeded admin until they set a new username +
// password on first login (hard-gated server-side).
export interface AdminMe { adminId: string; username: string; mustChange?: boolean; idleTimeoutSec?: number; }

// Read-only licence view. There is no raw key in the file-based design — keyId is a short
// reference fingerprint, and the device id is fetched from the public licence endpoint.
export interface AdminLicenceStatus {
  valid: boolean;
  clientName?: string;
  clientContact?: string;
  validFrom?: string;
  validUntil?: string;
  issuedAt?: string;
  keyId?: string;
  daysRemaining?: number;
  reason?: string;
  message?: string;
}

export const adminApi = {
  login: (username: string, password: string) =>
    call<AdminMe>("POST", "/admin/auth/login", { username, password }),
  logout: () =>
    call<{ success: true }>("POST", "/admin/auth/logout"),
  me: () =>
    call<AdminMe>("GET", "/admin/auth/me"),
  changeCredentials: (input: { newUsername: string; currentPassword: string; newPassword: string }) =>
    call<AdminMe>("POST", "/admin/auth/change-credentials", input),

  // ─── Licence (read-only) ───────────────────────────────────────────────
  licenceStatus: () =>
    call<AdminLicenceStatus>("GET", "/admin/licence/status"),

  // ─── Users ─────────────────────────────────────────────────────────────
  listUsers: () =>
    call<{ users: AdminUser[] }>("GET", "/admin/users"),
  createUser: (input: { name: string; employeeId: string; role: UserRole; password: string }) =>
    call<AdminUser>("POST", "/admin/users", input),
  updateUser: (id: string, patch: { name?: string; employeeId?: string; role?: UserRole; isActive?: boolean }) =>
    call<{ id: string }>("PATCH", `/admin/users/${id}`, patch),
  resetPassword: (id: string, password: string) =>
    call<{ id: string }>("POST", `/admin/users/${id}/reset-password`, { password }),
  deleteUser: (id: string) =>
    call<{ id: string }>("DELETE", `/admin/users/${id}`),

  // ─── Sessions / revocation (U17) ──────────────────────────────────────
  revokeUser: (userId: string) =>
    call<{ userId: string; revoked: true }>("DELETE", `/admin/sessions/${userId}`),

  // ─── Login activity ──────────────────────────────────────────────────
  loginEvents: (limit = 200) =>
    call<{ events: LoginEventRow[] }>("GET", `/admin/login-events?limit=${limit}`),

  // ─── Metrics (U16) ───────────────────────────────────────────────────
  metricsHistory: () =>
    call<{ samples: MetricSample[] }>("GET", "/admin/metrics/history"),
  metricsLatest: () =>
    call<{ sample: MetricSample | null }>("GET", "/admin/metrics/latest"),
  /** Real per-day rollups (logins, scans, exports, errors, storage) for the Performance page. */
  dailyMetrics: (days = 90) =>
    call<{ days: DailyMetric[] }>("GET", `/admin/metrics/daily?days=${days}`),

  // ─── DB size trend (U18) ─────────────────────────────────────────────
  dbSize: () =>
    call<DbSizeResponse>("GET", "/admin/db-size"),

  // ─── Audit chain integrity (U6) ─────────────────────────────────────
  auditIntegrity: () =>
    call<{
      total: number;
      chained?: number;
      okCount?: number;
      brokenAt: { id: number; createdAt: string } | null;
      mismatches?: { id: number; action: string; createdAt: string }[];
    }>("GET", "/admin/audit/integrity"),

  // ─── Audit log viewer ────────────────────────────────────────────────
  auditLogs: (limit = 200) =>
    call<{ logs: AuditLogRow[] }>("GET", `/admin/audit/logs?limit=${limit}`),

  // ─── Backups ─────────────────────────────────────────────────────────
  listBackups: () =>
    call<{ runs: BackupRunRow[] }>("GET", "/admin/backups"),
  runBackup: () =>
    call<BackupRunRow>("POST", "/admin/backups/run"),
  getBackupStorage: () =>
    call<BackupStorage>("GET", "/admin/backups/storage"),
  /** Stream a completed backup's .sql so it can be copied off the machine. */
  downloadBackup: async (id: string) => {
    const res = await fetch(`/api/admin/backups/${id}/file`, {
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const json = (await res.json()) as { error?: string; message?: string };
        detail = json.error ?? json.message ?? detail;
      } catch { /* ignore */ }
      throw new ApiError(res.status, detail);
    }
    const blob = await res.blob();
    let fileName = `backup-${id}.sql`;
    const cd = res.headers.get("content-disposition") ?? "";
    const m = /filename="?([^";]+)"?/.exec(cd);
    if (m) fileName = m[1];
    return { blob, fileName };
  },

  // ─── Access Control (Module 10) ──────────────────────────────────────
  listDevices: () =>
    call<{ devices: Device[] }>("GET", "/admin/devices"),
  createDevice: (input: { deviceType: DeviceType; deviceName: string; allowedIp: string; macAddress?: string; status?: DeviceStatus }) =>
    call<Device>("POST", "/admin/devices", input),
  updateDevice: (id: string, patch: { deviceType?: DeviceType; deviceName?: string; allowedIp?: string; macAddress?: string; status?: DeviceStatus }) =>
    call<Device>("PATCH", `/admin/devices/${id}`, patch),
  deleteDevice: (id: string) =>
    call<{ id: string }>("DELETE", `/admin/devices/${id}`),

  getSecuritySettings: () =>
    call<{ settings: SecuritySettings | null }>("GET", "/admin/security-settings"),
  updateSecuritySettings: (patch: { maintenanceMode?: boolean; failedAttemptThreshold?: number; sessionTimeoutEndDeviceSec?: number; sessionTimeoutStoreDeviceSec?: number; sessionTimeoutAdminDeviceSec?: number }) =>
    call<{ settings: SecuritySettings }>("PATCH", "/admin/security-settings", patch),

  activeSessions: () =>
    call<{ sessions: ActiveSession[] }>("GET", "/admin/active-sessions"),
  forceLogout: (userId: string) =>
    call<{ userId: string; revoked: boolean }>("POST", `/admin/active-sessions/${userId}/logout`),

  // Module 15b — report output destinations.
  getReportOutputSettings: () =>
    call<{
      settings: ReportOutputSettings | null;
      envArchiveRoot: string | null;
      suggestedArchiveRoot: string | null;
      lastBackup: BackupSummary | null;
    }>("GET", "/admin/report-output-settings"),
  updateReportOutputSettings: (patch: {
    archiveEnabled?: boolean;
    archiveRoot?: string | null;
    mirrorEnabled?: boolean;
    networkRoot?: string | null;
    failPolicy?: "allow" | "block";
    backupEnabled?: boolean;
    backupFolder?: string | null;
    backupSchedule?: string;
    backupRetentionDays?: number;
    backupIncludeArchiveIndex?: boolean;
  }) => call<{ settings: ReportOutputSettings }>("PATCH", "/admin/report-output-settings", patch),

  testReportOutputDestinations: (body: {
    archiveRoot?: string | null;
    networkRoot?: string | null;
    backupFolder?: string | null;
  }) => call<{ results: ReportOutputDestinationTest[] }>("POST", "/admin/report-output-settings/test", body),

  // Archive health + repair.
  getArchiveHealth: () => call<ArchiveHealth>("GET", "/admin/report-archive/health"),
  listIncompleteArchives: (limit = 50) =>
    call<{ records: IncompleteArchive[] }>("GET", `/admin/report-archive/incomplete?limit=${limit}`),
  retryArchive: (reportType: string, entityId: string) =>
    call<{ found: boolean; retried: boolean; error?: string }>("POST", "/admin/report-archive/retry", { reportType, entityId }),
  rearchiveMissing: (limit = 20) =>
    call<{
      matched: number; attempted: number; archived: number; failed: number; remaining: number;
      errors: Array<{ sessionId: number; error: string }>;
    }>("POST", "/admin/report-archive/rearchive", { limit }),

  // 200% QA verification — the splicing gate. Off auto-approves the splices instead of
  // skipping the step; the value is snapshotted per session, so flipping it never changes a
  // changeover already in the QA queue.
  getVerificationSettings: () =>
    call<{ settings: QaVerificationSettings }>("GET", "/admin/verification-settings"),
  updateVerificationSettings: (patch: Partial<QaVerificationSettings>) =>
    call<{ settings: QaVerificationSettings }>("PATCH", "/admin/verification-settings", patch),
};

/**
 * The two 200% QA gates, one per stage. They are independent — flipping one must not silently
 * rewrite the other, which is why the PATCH takes a Partial.
 *
 *   loadingQaRequired  — a completed load goes to QA (ON) or auto-confirms (OFF)
 *   splicingQaRequired — splicing queues for QA (ON) or is auto-approved at submission (OFF)
 *
 * Both default ON, so they only change when someone deliberately switches them off.
 */
export interface QaVerificationSettings {
  loadingQaRequired: boolean;
  splicingQaRequired: boolean;
}

export interface ReportOutputSettings {
  archiveEnabled: boolean;
  archiveRoot: string | null;
  mirrorEnabled: boolean;
  networkRoot: string | null;
  failPolicy: string;
  backupEnabled: boolean;
  backupFolder: string | null;
  backupSchedule: string;
  backupRetentionDays: number;
  backupIncludeArchiveIndex: boolean;
  updatedBy: string | null;
  updatedAt: string;
}

export interface BackupSummary {
  id: string;
  status: "running" | "success" | "failed";
  startedAt: string;
  finishedAt: string | null;
  sizeBytes: number | null;
  errorMessage: string | null;
}

export interface ArchiveDestinationHealth {
  field: "archiveRoot" | "networkRoot";
  path: string | null;
  ok: boolean;
  error?: string;
}

export interface ArchiveHealth {
  lastSuccessAt: string | null;
  incompleteCount: number;
  destinations: ArchiveDestinationHealth[];
}

export interface IncompleteArchive {
  id: string;
  reportType: string;
  entityId: string;
  fileName: string | null;
  primaryStatus: string;
  mirrorStatus: string;
  filePath: string | null;
  mirrorPath: string | null;
  lastError: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  updatedAt: string;
}

export interface ReportOutputDestinationTest {
  field: string;
  path: string;
  exists: boolean;
  writable: boolean;
  freeBytes: number | null;
  sameDiskAsDatabase: boolean | null;
  error?: string;
}

export type UserRole = "operator" | "qa" | "supervisor" | "admin" | "storekeeper";

export interface DailyMetric {
  date: string;
  loginAttempts: number;
  loginSuccesses: number;
  loginFailures: number;
  scanEvents: number;
  exportEvents: number;
  activeUsers: number;
  storageUsedBytes: number;
  errorCount: number;
  avgResponseMs?: number;
}

export interface AdminUser {
  id: string;
  name: string;
  role: UserRole;
  employeeId: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface LoginEventRow {
  id: string;
  userId: string | null;
  employeeId: string | null;
  ip: string | null;
  userAgent: string | null;
  result: "success" | "failure";
  failureReason: string | null;
  createdAt: string;
}

export interface MetricSample {
  ts: number;
  cpu: number;
  ramUsed: number;
  ramTotal: number;
  dbPoolTotal: number;
  dbPoolIdle: number;
  dbPoolWaiting: number;
}

export interface DbSizeResponse {
  samples: { date: string; sizeBytes: number; createdAt: string }[];
  maxBytes: number;
  alertOver80: boolean;
}

export interface BackupRunRow {
  id: string;
  scheduleId: string | null;
  triggeredBy: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "success" | "failed";
  filePath: string | null;
  sizeBytes: number | null;
  errorMessage: string | null;
}

/** GET /admin/backups/storage — backup-storage health + schedule for the UI. */
export interface BackupStorage {
  configured: boolean;
  dir: string | null;
  sameDisk: boolean;
  allowSameDisk: boolean;
  reason: string | null;
  enabled: boolean;
  retentionDays: number;
  scheduledHourLocal: number;
  scheduledMinute: number;
  nextScheduledAt: string | null;
}

export interface AuditLogRow {
  id: number;
  action: string;
  entityId: string | null;
  changedBy: string | null;
  description: string | null;
  createdAt: string;
}

// ─── Access Control (Module 10) ──────────────────────────────────────────
export type DeviceType = "end_device" | "admin_device" | "store_device" | "server";
export type DeviceStatus = "active" | "blocked" | "pending";

export interface Device {
  id: string;
  deviceType: DeviceType;
  deviceName: string;
  allowedIp: string;
  macAddress: string | null;
  status: DeviceStatus;
  createdBy: string | null;
  createdAt: string;
  lastModifiedBy: string | null;
  lastModifiedAt: string;
  /**
   * Module 10.2 — whether `allowedIp` passes the server's strict CIDR validator.
   * Computed server-side on GET /admin/devices so this badge and the save-time
   * rejection share one validator. Optional because older servers omit it;
   * `undefined` means "not reported", which must not render as invalid.
   */
  allowedIpValid?: boolean;
}

export interface SecuritySettings {
  id: boolean;
  maintenanceMode: boolean;
  failedAttemptThreshold: number;
  sessionTimeoutEndDeviceSec: number;
  sessionTimeoutStoreDeviceSec: number;
  sessionTimeoutAdminDeviceSec: number;
  updatedBy: string | null;
  updatedAt: string;
}

export interface ActiveSession {
  id: string;
  userId: string;
  userName: string;
  role: string;
  ip: string | null;
  userAgent: string | null;
  issuedAt: string;
  expiresAt: string;
  deviceType: string;
}
