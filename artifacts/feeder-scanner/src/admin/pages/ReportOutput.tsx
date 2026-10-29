import { useCallback, useEffect, useState } from "react";
import {
  adminApi,
  ApiError,
  type ArchiveHealth,
  type BackupSummary,
  type IncompleteArchive,
  type ReportOutputDestinationTest,
  type ReportOutputSettings,
} from "../api";

// Module 15b — where report files go. Server-side only: every report is written
// by the API host when it is submitted, so no client folder, picker or policy
// reaches this page. The mirror is a second root (usually a mounted NAS) that is
// retried in the background when it is offline.

const card: React.CSSProperties = {
  background: "#111827", border: "1px solid #1e2a3a", borderRadius: 10,
  padding: "1.25rem", marginBottom: "1.5rem",
};
const h2: React.CSSProperties = {
  fontSize: 13, color: "#94a3b8", fontWeight: 600, margin: "0 0 0.25rem",
  textTransform: "uppercase", letterSpacing: "0.06em",
};
const hint: React.CSSProperties = { fontSize: 11, color: "#64748b", margin: "0 0 1rem", lineHeight: 1.6 };
const label: React.CSSProperties = { fontSize: 12, color: "#cbd5e1", display: "block", marginBottom: 6 };
const input: React.CSSProperties = {
  width: "100%", padding: "0.5rem 0.6rem", background: "#0d1224",
  border: "1px solid #1e2a3a", borderRadius: 6, color: "#e2e8f0",
  fontSize: 12, fontFamily: "inherit", boxSizing: "border-box",
};
const btn: React.CSSProperties = {
  padding: "0.45rem 0.9rem", background: "#00d4ff14", border: "1px solid #00d4ff55",
  borderRadius: 6, color: "#00d4ff", fontSize: 12, cursor: "pointer", fontFamily: "inherit",
};
const btnMuted: React.CSSProperties = { ...btn, background: "transparent", border: "1px solid #1e2a3a", color: "#94a3b8" };
const row: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, marginBottom: "0.75rem" };

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "unknown free space";
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB free` : `${(bytes / 1024 ** 2).toFixed(0)} MB free`;
}

function formatSize(bytes: number | null): string {
  if (bytes === null) return "unknown size";
  const mb = bytes / 1024 ** 2;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

function formatWhen(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "—";
}

export default function ReportOutput() {
  const [settings, setSettings] = useState<ReportOutputSettings | null>(null);
  const [envRoot, setEnvRoot] = useState<string | null>(null);
  const [suggestedRoot, setSuggestedRoot] = useState<string | null>(null);
  const [archiveRootDraft, setArchiveRootDraft] = useState("");
  const [networkRootDraft, setNetworkRootDraft] = useState("");
  const [testResults, setTestResults] = useState<ReportOutputDestinationTest[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [health, setHealth] = useState<ArchiveHealth | null>(null);
  const [incomplete, setIncomplete] = useState<IncompleteArchive[]>([]);
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthMsg, setHealthMsg] = useState("");
  const [lastBackup, setLastBackup] = useState<BackupSummary | null>(null);
  const [backupFolderDraft, setBackupFolderDraft] = useState("");
  const [backupScheduleDraft, setBackupScheduleDraft] = useState("02:00");
  const [backupRetentionDraft, setBackupRetentionDraft] = useState(30);
  const [backupTest, setBackupTest] = useState<ReportOutputDestinationTest | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const loadHealth = useCallback(async () => {
    try {
      const [nextHealth, nextIncomplete] = await Promise.all([
        adminApi.getArchiveHealth(),
        adminApi.listIncompleteArchives(20),
      ]);
      setHealth(nextHealth);
      setIncomplete(nextIncomplete.records);
    } catch {
      // The settings card is still usable when the health query fails.
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await adminApi.getReportOutputSettings();
      setSettings(res.settings);
      setEnvRoot(res.envArchiveRoot);
      setSuggestedRoot(res.suggestedArchiveRoot ?? null);
      setLastBackup(res.lastBackup);
      setArchiveRootDraft(res.settings?.archiveRoot ?? res.suggestedArchiveRoot ?? "");
      setNetworkRootDraft(res.settings?.networkRoot ?? "");
      setBackupFolderDraft(res.settings?.backupFolder ?? "");
      setBackupScheduleDraft(res.settings?.backupSchedule ?? "02:00");
      setBackupRetentionDraft(res.settings?.backupRetentionDays ?? 30);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Failed to load settings");
    }
    await loadHealth();
    setLoading(false);
  }, [loadHealth]);

  useEffect(() => { void load(); }, [load]);

  async function patch(body: Parameters<typeof adminApi.updateReportOutputSettings>[0]) {
    setErr(""); setMsg("");
    try {
      const res = await adminApi.updateReportOutputSettings(body);
      setSettings(res.settings);
      setMsg("Saved.");
      void loadHealth();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Save failed");
    }
  }

  async function testDestinations() {
    setErr(""); setMsg(""); setTesting(true); setTestResults(null);
    try {
      const res = await adminApi.testReportOutputDestinations({
        archiveRoot: archiveRootDraft.trim() || null,
        networkRoot: settings?.mirrorEnabled ? networkRootDraft.trim() || null : null,
      });
      setTestResults(res.results);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Test failed");
    }
    setTesting(false);
  }

  async function testBackupFolder() {
    setErr(""); setBackupTest(null);
    try {
      const res = await adminApi.testReportOutputDestinations({ backupFolder: backupFolderDraft.trim() || null });
      setBackupTest(res.results.find((entry) => entry.field === "backupFolder") ?? null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Folder test failed");
    }
  }

  async function saveBackupSettings() {
    await patch({
      backupFolder: backupFolderDraft.trim() || null,
      backupSchedule: backupScheduleDraft,
      backupRetentionDays: backupRetentionDraft,
    });
  }

  async function backupNow() {
    setErr(""); setMsg("");
    try {
      setLastBackup(await adminApi.runBackup());
      setMsg("Backup started — it finishes in the background.");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Backup failed to start");
    }
  }

  async function retryOne(record: IncompleteArchive) {
    setHealthMsg("");
    try {
      const result = await adminApi.retryArchive(record.reportType, record.entityId);
      setHealthMsg(
        result.retried
          ? `Retried ${record.reportType} ${record.entityId}.`
          : `Retry failed: ${result.error ?? "this report cannot be rebuilt automatically"}`,
      );
    } catch (e) {
      setHealthMsg(e instanceof ApiError ? e.message : "Retry failed");
    }
    await loadHealth();
  }

  async function rearchiveMissing() {
    setHealthBusy(true);
    setHealthMsg("");
    try {
      const result = await adminApi.rearchiveMissing(20);
      setHealthMsg(
        `Matched ${result.matched}; attempted ${result.attempted}, archived ${result.archived}, failed ${result.failed}, remaining ${result.remaining}.`,
      );
    } catch (e) {
      setHealthMsg(e instanceof ApiError ? e.message : "Re-archive failed");
    }
    setHealthBusy(false);
    await loadHealth();
  }

  if (loading) {
    return <div style={{ color: "#64748b", fontSize: 13 }}>Loading…</div>;
  }

  return (
    <div>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: "0 0 0.35rem", color: "#e2e8f0" }}>
        Report Output
      </h1>
      <p style={{ ...hint, marginBottom: "1.5rem" }}>
        Server-side archive of every report, written automatically when a report is submitted.
      </p>

      {err && <div style={{ ...card, borderColor: "#7f1d1d", color: "#fca5a5", fontSize: 12 }}>{err}</div>}
      {msg && <div style={{ ...card, borderColor: "#14532d", color: "#86efac", fontSize: 12 }}>{msg}</div>}

      <div style={card}>
        <h2 style={h2}>Server Archive</h2>
        <p style={hint}>
          Every report is written on the API host as it is submitted — the same bytes the operator
          downloads, plus a CSV and a SHA-256 checksum. Nothing depends on a browser or a download.
        </p>

        <label style={{ ...row, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={settings?.archiveEnabled ?? false}
            onChange={(e) => void patch({ archiveEnabled: e.target.checked })}
          />
          <span style={{ fontSize: 12, color: "#cbd5e1" }}>Archive every report on the server</span>
        </label>

        <div style={{ marginTop: "0.5rem" }}>
          <label style={label}>Primary archive root (absolute path on the API host)</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              style={input}
              value={archiveRootDraft}
              placeholder={suggestedRoot ?? "/var/lib/smtverification/reports"}
              onChange={(e) => setArchiveRootDraft(e.target.value)}
            />
            {suggestedRoot && archiveRootDraft.trim() !== suggestedRoot && (
              <button style={btnMuted} onClick={() => setArchiveRootDraft(suggestedRoot)} title="Use the default folder inside the app directory on this host">
                Use suggested
              </button>
            )}
            <button style={btn} onClick={() => void patch({ archiveRoot: archiveRootDraft })}>Save</button>
          </div>
          <p style={{ ...hint, marginTop: 6, marginBottom: 0 }}>
            Files land in <code style={{ color: "#00d4ff" }}>&lt;root&gt;/year/month/day/&lt;report type&gt;/</code> —
            session reports <em>and</em> every export (BOM, FPY, OEE, …). Prefer a second disk or a NAS mount:
            an archive on the database's own disk dies with it.
            {envRoot && (
              <> Currently also set in the environment as <code style={{ color: "#94a3b8" }}>{envRoot}</code> —
              the value above wins.</>
            )}
          </p>
        </div>

        <div style={{ marginTop: "1.25rem", paddingTop: "1rem", borderTop: "1px solid #1e2a3a" }}>
          <label style={{ ...row, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={settings?.mirrorEnabled ?? false}
              onChange={(e) => void patch({ mirrorEnabled: e.target.checked })}
            />
            <span style={{ fontSize: 12, color: "#cbd5e1" }}>Mirror to a network folder</span>
          </label>

          <label style={label}>Network archive root (mounted share, absolute path)</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              style={input}
              value={networkRootDraft}
              placeholder="/mnt/nas/ucal-reports"
              disabled={!settings?.mirrorEnabled}
              onChange={(e) => setNetworkRootDraft(e.target.value)}
            />
            <button
              style={btn}
              disabled={!settings?.mirrorEnabled}
              onClick={() => void patch({ networkRoot: networkRootDraft })}
            >
              Save
            </button>
          </div>
          <p style={{ ...hint, marginTop: 6, marginBottom: 0 }}>
            The share is written when the report is submitted. If it is offline the primary copy still
            succeeds and the mirror is retried automatically.
          </p>
          {settings?.mirrorEnabled && !settings?.networkRoot && (
            <p style={{ ...hint, marginTop: 8, marginBottom: 0, color: "#fbbf24" }}>
              Mirroring is on but no network folder is set — reports are going only to the primary
              root. Enter a mounted-share path above and press Save.
            </p>
          )}
        </div>

        <div style={{ marginTop: "1.25rem" }}>
          <label style={label}>If a copy cannot be written</label>
          <select
            style={{ ...input, width: "auto" }}
            value={settings?.failPolicy ?? "allow"}
            onChange={(e) => void patch({ failPolicy: e.target.value as "allow" | "block" })}
          >
            <option value="allow">Allow the submit, retry in the background and alert</option>
            <option value="block">Block the submit if either copy fails</option>
          </select>
        </div>

        <div style={{ marginTop: "1.25rem", display: "flex", alignItems: "center", gap: 10 }}>
          <button style={btnMuted} onClick={() => void testDestinations()} disabled={testing}>
            {testing ? "Testing…" : "Test destinations"}
          </button>
          <span style={{ ...hint, margin: 0 }}>Writes and deletes one small file in each root.</span>
        </div>

        {testResults && (
          <div style={{ marginTop: "0.75rem", display: "grid", gap: 6 }}>
            {testResults.map((result) => (
              <div
                key={result.field}
                style={{
                  fontSize: 11, padding: "0.5rem 0.6rem", borderRadius: 6,
                  border: `1px solid ${result.writable ? "#14532d" : "#7f1d1d"}`,
                  color: result.writable ? "#86efac" : "#fca5a5",
                  background: "#0d1224",
                }}
              >
                <strong>{result.writable ? "Writable" : "Not writable"}</strong> — {result.path}
                <span style={{ color: "#64748b" }}>
                  {" "}· {formatBytes(result.freeBytes)}
                  {result.sameDiskAsDatabase && " · same disk as the database"}
                  {result.error ? ` · ${result.error}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}

        {settings?.updatedAt && (
          <p style={{ ...hint, marginTop: "1rem", marginBottom: 0 }}>
            Last changed {new Date(settings.updatedAt).toLocaleString()}
            {settings.updatedBy ? ` by ${settings.updatedBy}` : ""}.
          </p>
        )}
      </div>

      <div style={card}>
        <h2 style={h2}>Archive Health</h2>
        <p style={hint}>
          Every submitted report is filed on the primary root and, when enabled, the network mirror.
          A missing copy is retried automatically after 1, 5, 15 and 60 minutes.
        </p>

        <div style={{ display: "grid", gap: 6, fontSize: 12, color: "#cbd5e1", marginBottom: "1rem" }}>
          <div>Last successful archive: {formatWhen(health?.lastSuccessAt ?? null)}</div>
          <div>Incomplete records: {health?.incompleteCount ?? 0}</div>
          {(health?.destinations ?? []).map((destination) => {
            // Mirror on but no folder saved yet is a setup gap, not a failure —
            // it must read as guidance (amber), not as a red not-writable alarm.
            const unconfigured = !destination.ok && !destination.path && destination.error === "not configured";
            return (
              <div key={destination.field} style={{ color: destination.ok ? "#86efac" : unconfigured ? "#fbbf24" : "#fca5a5" }}>
                {destination.field === "networkRoot" ? "Network mirror" : "Primary root"} —{" "}
                {destination.ok ? "writable" : unconfigured
                  ? "turned on, but no folder is set yet — enter a folder above and press Save"
                  : `not writable${destination.error ? ` (${destination.error})` : ""}`}
                {destination.path ? ` · ${destination.path}` : ""}
              </div>
            );
          })}
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button style={btnMuted} onClick={() => void loadHealth()}>Refresh</button>
          <button style={btn} onClick={() => void rearchiveMissing()} disabled={healthBusy}>
            {healthBusy ? "Re-archiving…" : "Re-archive missing reports"}
          </button>
          <span style={{ ...hint, margin: 0 }}>Rebuilds up to 20 session reports per click.</span>
        </div>
        {healthMsg && <p style={{ ...hint, marginTop: 8, marginBottom: 0 }}>{healthMsg}</p>}

        {incomplete.length > 0 && (
          <div style={{ marginTop: "1rem", borderTop: "1px solid #1e2a3a", paddingTop: "0.75rem", display: "grid", gap: 6 }}>
            {incomplete.map((record) => (
              <div
                key={record.id}
                style={{
                  display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between",
                  fontSize: 11, background: "#0d1224", border: "1px solid #7f1d1d",
                  borderRadius: 6, padding: "0.5rem 0.6rem",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: "#fca5a5", fontWeight: 600 }}>
                    {record.reportType} · {record.entityId}
                  </div>
                  <div style={{ color: "#64748b" }}>
                    primary {record.primaryStatus} · mirror {record.mirrorStatus} · attempts {record.attempts} ·
                    next {formatWhen(record.nextAttemptAt)}
                  </div>
                  {record.lastError && (
                    <div style={{ color: "#94a3b8", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {record.lastError}
                    </div>
                  )}
                </div>
                <button style={btnMuted} onClick={() => void retryOne(record)}>Retry</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={card}>
        <h2 style={h2}>Database Backup</h2>
        <p style={hint}>
          A nightly <code>pg_dump</code> of the whole database to a folder on another disk or a mounted
          share. Credentials come from the server environment; they are never stored or shown here.
        </p>

        <label style={{ ...row, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={settings?.backupEnabled ?? false}
            onChange={(e) => void patch({ backupEnabled: e.target.checked })}
          />
          <span style={{ fontSize: 12, color: "#cbd5e1" }}>Run the database backup on schedule</span>
        </label>

        <label style={label}>Backup folder (absolute path on the API host, ideally another disk)</label>
        <div style={{ display: "flex", gap: 8 }}>
          <input
            style={input}
            value={backupFolderDraft}
            placeholder="/mnt/backup/ucal"
            onChange={(e) => setBackupFolderDraft(e.target.value)}
          />
          <button style={btnMuted} onClick={() => void testBackupFolder()}>Test folder</button>
        </div>
        {backupTest && (
          <p style={{ ...hint, marginTop: 6, marginBottom: 0, color: backupTest.writable ? "#86efac" : "#fca5a5" }}>
            {backupTest.writable
              ? `Writable — ${formatBytes(backupTest.freeBytes)}`
              : `Not writable${backupTest.error ? `: ${backupTest.error}` : ""}`}
            {backupTest.sameDiskAsDatabase ? " · same disk as the database" : ""}
          </p>
        )}

        <div style={{ display: "flex", gap: 12, marginTop: "1rem", flexWrap: "wrap" }}>
          <div>
            <label style={label}>Daily at (server local time)</label>
            <input
              type="time"
              style={{ ...input, width: "auto" }}
              value={backupScheduleDraft}
              onChange={(e) => setBackupScheduleDraft(e.target.value)}
            />
          </div>
          <div>
            <label style={label}>Keep (days)</label>
            <input
              type="number"
              min={1}
              max={3650}
              style={{ ...input, width: 120 }}
              value={backupRetentionDraft}
              onChange={(e) => setBackupRetentionDraft(Number(e.target.value))}
            />
          </div>
        </div>

        <label style={{ ...row, marginTop: "0.75rem", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={settings?.backupIncludeArchiveIndex ?? false}
            onChange={(e) => void patch({ backupIncludeArchiveIndex: e.target.checked })}
          />
          <span style={{ fontSize: 12, color: "#cbd5e1" }}>
            Include the report archive index (CSV of paths and checksums)
          </span>
        </label>

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: "0.5rem", flexWrap: "wrap" }}>
          <button style={btn} onClick={() => void saveBackupSettings()}>Save backup settings</button>
          <button style={btnMuted} onClick={() => void backupNow()}>Backup now</button>
        </div>

        <p style={{ ...hint, marginTop: "1rem", marginBottom: 0 }}>
          Last backup:{" "}
          {lastBackup
            ? `${lastBackup.status} · ${formatWhen(lastBackup.finishedAt ?? lastBackup.startedAt)}${
                lastBackup.sizeBytes !== null ? ` · ${formatSize(lastBackup.sizeBytes)}` : ""
              }`
            : "none yet"}
          {lastBackup?.errorMessage ? ` · ${lastBackup.errorMessage}` : ""}
        </p>
      </div>
    </div>
  );
}
