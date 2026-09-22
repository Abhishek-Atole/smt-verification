import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Loader2, AlertTriangle, CheckCircle2, XCircle, Paperclip, Trash2 } from "lucide-react";
import { logger } from "@/lib/logger";

interface PendingDeviation {
  id: string;
  sessionId: number;
  feederNumber: string;
  standardComponent: string | null;
  deviationComponent: string;
  reason: string;
  remarks: string | null;
  referenceNumber: string | null;
  raisedByName: string | null;
  raisedAt: string;
  panelName: string | null;
  lineName: string | null;
  machineName: string | null;
}

// The deviation paperwork — the signed sheet, scanned or photographed. Stored by the API (in the
// database, not a directory), listed here as metadata and fetched by id when opened.
interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string | null;
  uploadedAt: string;
}

// QA side of the deviation workflow. A deviation is raised per feeder scan when a non-BOM
// component is used; it is recorded rather than blocking the operator, but the changeover
// CANNOT close until every deviation on it is decided. This is where that decision is made.
export default function Deviations() {
  const [deviations, setDeviations] = useState<PendingDeviation[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  // QA's write-up of the deviation — the record, as opposed to `remarks`, which is the note that
  // rides along with the verdict.
  const [details, setDetails] = useState<Record<string, string>>({});
  // Whether this deviation is printed in the changeover report. True unless QA says otherwise, so
  // an untouched card reports the deviation rather than silently dropping it.
  const [inReport, setInReport] = useState<Record<string, boolean>>({});
  const [attachments, setAttachments] = useState<Record<string, Attachment[]>>({});
  const [error, setError] = useState<string | null>(null);

  const loadAttachments = useCallback(async (ids: string[]) => {
    const entries = await Promise.all(
      ids.map(async (id) => {
        try {
          const res = await fetch(`/api/deviations/${id}/attachments`, { credentials: "include" });
          const data = res.ok ? ((await res.json()) as { attachments?: Attachment[] }) : null;
          return [id, data?.attachments ?? []] as const;
        } catch (err) {
          logger.warn("deviation attachments load failed", err);
          return [id, [] as Attachment[]] as const;
        }
      }),
    );
    setAttachments(Object.fromEntries(entries));
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/deviations/pending", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load deviations");
      const data = (await res.json()) as { deviations?: PendingDeviation[] };
      const list = Array.isArray(data.deviations) ? data.deviations : [];
      setDeviations(list);
      setError(null);
      await loadAttachments(list.map((d) => d.id));
    } catch (err) {
      logger.warn("deviation queue load failed", err);
      setError("Could not load the deviation queue.");
    } finally {
      setLoading(false);
    }
  }, [loadAttachments]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (id: string, decision: "approve" | "reject") => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/${decision}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        // The write-up and the report toggle go with the verdict: QA writes them once, at the
        // moment they are deciding, and a separate save would be one more thing to forget.
        body: JSON.stringify({
          remarks: (remarks[id] ?? "").trim() || undefined,
          qaDetail: (details[id] ?? "").trim() || undefined,
          includeInReport: inReport[id] ?? true,
        }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? `Failed to ${decision} the deviation`);
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${decision} the deviation`);
    } finally {
      setBusyId(null);
    }
  };

  // The upload is the file itself as the request body — a photo blows past the JSON body limit,
  // and base64 would inflate it by a third on top of that. The API re-encodes images to WebP.
  const upload = async (id: string, file: File) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/attachments`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-Filename": file.name,
          "X-Requested-With": "XMLHttpRequest",
        },
        body: file,
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Could not attach the file");
      }
      await loadAttachments([id]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not attach the file");
    } finally {
      setBusyId(null);
    }
  };

  const removeAttachment = async (id: string, attachmentId: string) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/attachments/${attachmentId}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) throw new Error("Could not remove the file");
      await loadAttachments([id]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the file");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="w-full space-y-4 px-4 py-4 md:px-6">
      <div className="border-b border-border pb-3">
        <h1 className="text-xl font-mono font-bold tracking-tight">Deviation Approvals</h1>
        <p className="text-sm text-muted-foreground">
          Non-BOM components in use. A changeover cannot be closed while one of its
          deviations is awaiting a decision.
        </p>
      </div>

      {error && (
        <div className="rounded-sm border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : deviations.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Nothing awaiting approval.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {deviations.map((d) => (
            <Card key={d.id} className="border-amber-400/60">
              <CardHeader className="pb-2">
                <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  Changeover #{d.sessionId}
                  <Badge variant="outline" className="font-mono">
                    feeder {d.feederNumber}
                  </Badge>
                  {d.panelName && <span className="text-sm font-normal text-muted-foreground">{d.panelName}</span>}
                  {d.lineName && <span className="text-sm font-normal text-muted-foreground">· {d.lineName}</span>}
                  {d.machineName && <span className="text-sm font-normal text-muted-foreground">· {d.machineName}</span>}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-sm border border-border bg-muted/40 px-3 py-2">
                    <div className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
                      BOM requires
                    </div>
                    <div className="font-mono text-sm break-all">{d.standardComponent || "—"}</div>
                  </div>
                  <div className="rounded-sm border border-amber-400 bg-amber-50 px-3 py-2 dark:bg-amber-950/30">
                    <div className="text-[11px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                      Using instead
                    </div>
                    <div className="font-mono text-sm break-all">{d.deviationComponent}</div>
                  </div>
                </div>

                <div className="text-sm">
                  <span className="font-bold">Reason:</span> {d.reason}
                  {d.remarks && (
                    <div className="mt-1 text-muted-foreground">
                      <span className="font-bold">Remarks:</span> {d.remarks}
                    </div>
                  )}
                  <div className="mt-1 text-xs text-muted-foreground">
                    Raised by {d.raisedByName ?? "unknown"}
                    {d.referenceNumber ? ` · ref ${d.referenceNumber}` : ""}
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`remarks-${d.id}`} className="text-xs">
                    QA remarks (optional — kept with the record either way)
                  </Label>
                  <Input
                    id={`remarks-${d.id}`}
                    value={remarks[d.id] ?? ""}
                    onChange={(e) => setRemarks((prev) => ({ ...prev, [d.id]: e.target.value }))}
                    placeholder="Why this was accepted or refused"
                    disabled={busyId === d.id}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`detail-${d.id}`} className="text-xs">
                    QA detail — the nature of the deviation and what actually changed
                  </Label>
                  <Textarea
                    id={`detail-${d.id}`}
                    value={details[d.id] ?? ""}
                    onChange={(e) => setDetails((prev) => ({ ...prev, [d.id]: e.target.value }))}
                    placeholder="Optional. Printed in the changeover report, and kept on the record."
                    rows={2}
                    disabled={busyId === d.id}
                  />
                </div>

                {/* The signed deviation sheet. Attach before deciding — once the changeover is
                    signed off this queue no longer shows it. */}
                <div className="space-y-1">
                  <Label className="text-xs">Signed copy (optional — photo or scan, up to 8 MB)</Label>
                  {attachments[d.id]?.map((file) => (
                    <div key={file.id} className="flex items-center gap-2 text-xs">
                      <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                      <a
                        href={`/api/deviations/${d.id}/attachments/${file.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="truncate font-mono underline"
                      >
                        {file.filename}
                      </a>
                      <span className="shrink-0 text-muted-foreground">
                        {Math.max(1, Math.round(file.sizeBytes / 1024))} KB
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1 text-destructive"
                        title="Remove this file"
                        disabled={busyId === d.id}
                        onClick={() => void removeAttachment(d.id, file.id)}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  ))}
                  <Input
                    type="file"
                    accept="image/*,application/pdf"
                    className="h-9 text-xs"
                    disabled={busyId === d.id}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      // Cleared so picking the same file again still fires a change event.
                      e.target.value = "";
                      if (file) void upload(d.id, file);
                    }}
                  />
                </div>

                <label className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={inReport[d.id] ?? true}
                    onCheckedChange={(checked) => setInReport((prev) => ({ ...prev, [d.id]: checked === true }))}
                    disabled={busyId === d.id}
                  />
                  Print this deviation in the changeover report
                </label>

                <div className="flex flex-wrap gap-2">
                  <Button
                    onClick={() => void decide(d.id, "approve")}
                    disabled={busyId === d.id}
                    className="font-bold"
                  >
                    {busyId === d.id ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="mr-2 h-4 w-4" />
                    )}
                    Approve
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => void decide(d.id, "reject")}
                    disabled={busyId === d.id}
                    className="font-bold"
                  >
                    <XCircle className="mr-2 h-4 w-4" />
                    Reject
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
