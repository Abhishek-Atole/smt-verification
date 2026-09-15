import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Loader2, AlertCircle } from "lucide-react";

interface DeviationModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: number;
  /** The feeder being worked when the mismatch happened. */
  feederNumber: string;
  /** What the BOM expects for that feeder. */
  standardComponent: string;
  /** What was actually scanned — the proposed substitution. */
  deviationComponent: string;
  onSuccess?: () => void;
}

// Raise a deviation for a component that is not the BOM's, instead of only rejecting the
// scan. The operator is stood at the feeder looking at the part in their hand, so this is
// the one moment the reason is worth capturing. The changeover stays blocked from closing
// until QA approves (enforced server-side).
export function DeviationModal({
  open,
  onOpenChange,
  sessionId,
  feederNumber,
  standardComponent,
  deviationComponent,
  onSuccess,
}: DeviationModalProps) {
  const [reason, setReason] = useState("");
  const [remarks, setRemarks] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = (next: boolean) => {
    if (submitting) return;
    if (!next) {
      setReason("");
      setRemarks("");
      setReferenceNumber("");
      setError(null);
    }
    onOpenChange(next);
  };

  const submit = async () => {
    if (!reason.trim()) {
      setError("A reason is required — it is what QA approves against.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/deviations`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({
          feederNumber,
          deviationComponent,
          reason: reason.trim(),
          standardComponent: standardComponent || undefined,
          remarks: remarks.trim() || undefined,
          referenceNumber: referenceNumber.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Failed to raise the deviation");
      }
      close(false);
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to raise the deviation");
    } finally {
      setSubmitting(false);
    }
  };

  const row = (label: string, value: string) => (
    <div className="rounded-sm border border-border bg-muted/40 px-3 py-2">
      <div className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="font-mono text-sm break-all">{value || "—"}</div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Raise a Deviation</DialogTitle>
          <DialogDescription>
            Record a non-BOM component for this feeder. It is sent to QA for approval, and
            the changeover cannot be closed until they decide.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {row("Feeder", feederNumber)}
            {row("BOM requires", standardComponent)}
          </div>
          {row("Using instead", deviationComponent)}

          <div className="space-y-1">
            <Label htmlFor="deviation-reason">Reason *</Label>
            <Input
              id="deviation-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Approved alternate component"
              disabled={submitting}
              autoFocus
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="deviation-remarks">Remarks</Label>
            <Textarea
              id="deviation-remarks"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Optional details / justification"
              disabled={submitting}
              rows={2}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="deviation-reference">Deviation reference no.</Label>
            <Input
              id="deviation-reference"
              value={referenceNumber}
              onChange={(e) => setReferenceNumber(e.target.value)}
              placeholder="Optional — the shop's own paperwork number"
              disabled={submitting}
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-sm border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={submitting || !reason.trim()}>
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Send to QA
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
