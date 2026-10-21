import { useEffect, useState } from "react";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, AlertCircle } from "lucide-react";

// The reasons a substitution actually happens on the floor. Picking one is faster than typing
// and gives the report a consistent phrase; "Other" stays for anything the list does not cover.
// The chosen label is stored in the existing `reason` column, so this needs no schema change.
const REASON_OPTIONS = [
  "Make change",
  "Component change",
  "Approved alternate",
  "Shortage / stock-out",
  "Other",
] as const;
const OTHER_REASON = "Other";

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
  // The chosen reason, and — when it is "Other" — the free text that stands in for it. Kept
  // apart so switching back to a listed reason does not lose what was typed.
  const [reasonChoice, setReasonChoice] = useState("");
  const [reasonOther, setReasonOther] = useState("");
  const [remarks, setRemarks] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The scanned context — which feeder, what the BOM wants, what was scanned — is captured
  // ONCE, when the form opens, and the form reads from this snapshot rather than from the
  // props. Those props come from the parent, which keeps re-rendering while a scan is in
  // flight; reading them live let the scan input write into the form while the operator was
  // typing, so their text was overwritten as they wrote it. A snapshot cannot be written to
  // from outside, which closes that whole class rather than this one instance of it.
  const [draft, setDraft] = useState({ feederNumber, standardComponent, deviationComponent });

  useEffect(() => {
    if (!open) return;
    setDraft({ feederNumber, standardComponent, deviationComponent });
    setReasonChoice("");
    setReasonOther("");
    setRemarks("");
    setReferenceNumber("");
    setError(null);
    // Deliberately keyed on `open` alone: re-running on the draft props would reintroduce the
    // overwrite. Re-opening the form re-captures; re-rendering while it is open must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = (next: boolean) => {
    if (submitting) return;
    if (!next) {
        setRemarks("");
      setReferenceNumber("");
      setError(null);
    }
    onOpenChange(next);
  };

  // The listed reason, or what the operator typed under "Other".
  const resolvedReason = reasonChoice === OTHER_REASON ? reasonOther.trim() : reasonChoice;

  const submit = async () => {
    if (!draft.deviationComponent.trim()) {
      setError("Enter the component being used instead — it is what the deviation records.");
      return;
    }
    if (!resolvedReason) {
      setError(
        reasonChoice === OTHER_REASON
          ? "Describe the reason — it is what QA approves against."
          : "Pick a reason — it is what QA approves against.",
      );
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
          feederNumber: draft.feederNumber,
          deviationComponent: draft.deviationComponent.trim(),
          reason: resolvedReason,
          standardComponent: draft.standardComponent || undefined,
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
      <div className="text-[0.6875rem] font-bold uppercase tracking-wide text-muted-foreground">{label}</div>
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
            {row("Feeder", draft.feederNumber)}
            {row("BOM requires", draft.standardComponent)}
          </div>
          {/* Editable, unlike the two above: the feeder and the BOM part are what was scanned,
              but the substitute is not always a scan. Opened from a feeder that has not
              mismatched yet this was blank and read-only, so the form could not be submitted at
              all — the server refuses a deviation with no component, correctly. */}
          <div className="space-y-1">
            <Label htmlFor="deviation-component">Using instead *</Label>
            <Input
              id="deviation-component"
              value={draft.deviationComponent}
              onChange={(e) => setDraft((prev) => ({ ...prev, deviationComponent: e.target.value }))}
              placeholder="The component actually being used"
              disabled={submitting}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="deviation-reason">Reason *</Label>
            <Select value={reasonChoice} onValueChange={setReasonChoice} disabled={submitting}>
              <SelectTrigger id="deviation-reason" className="bg-background rounded-sm">
                <SelectValue placeholder="Pick a reason..." />
              </SelectTrigger>
              <SelectContent>
                {REASON_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {/* "Other" is the only one that needs typing, so it is the only one that asks. */}
            {reasonChoice === OTHER_REASON && (
              <Input
                id="deviation-reason-other"
                value={reasonOther}
                onChange={(e) => setReasonOther(e.target.value)}
                placeholder="Describe the reason"
                disabled={submitting}
                autoFocus
              />
            )}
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
          <Button
            onClick={() => void submit()}
            disabled={submitting || !resolvedReason || !draft.deviationComponent.trim()}
          >
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Send to QA
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
