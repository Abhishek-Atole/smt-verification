import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Loader2, AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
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

// QA side of the deviation workflow. A deviation is raised per feeder scan when a non-BOM
// component is used; it is recorded rather than blocking the operator, but the changeover
// CANNOT close until every deviation on it is decided. This is where that decision is made.
export default function Deviations() {
  const [deviations, setDeviations] = useState<PendingDeviation[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/deviations/pending", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load deviations");
      const data = (await res.json()) as { deviations?: PendingDeviation[] };
      setDeviations(Array.isArray(data.deviations) ? data.deviations : []);
      setError(null);
    } catch (err) {
      logger.warn("deviation queue load failed", err);
      setError("Could not load the deviation queue.");
    } finally {
      setLoading(false);
    }
  }, []);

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
        body: JSON.stringify({ remarks: (remarks[id] ?? "").trim() || undefined }),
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
