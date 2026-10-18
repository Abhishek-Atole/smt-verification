import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getListSessionsQueryKey } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2 } from "lucide-react";

// Spec 4.5 — the accept form. Shared by the two places a handover can be accepted: the dashboard's
// pending list and the login popup (4.4). One implementation on purpose: two copies would drift,
// and the supervisor/QA rule is exactly the kind of thing that must not differ between them.
export interface PendingHandover {
  id: number;
  sessionId: number;
  fromOperatorName?: string | null;
  initiatedAt?: string;
  notes?: string | null;
  productionQty?: number | null;
  lineName?: string | null;
  panelName?: string | null;
  sessionStatus?: string | null;
}

interface HandoverAcceptDialogProps {
  /** The handover being accepted. `null` keeps the dialog closed. */
  handover: PendingHandover | null;
  onOpenChange: (open: boolean) => void;
  /** Fired after a successful accept, so the caller can drop it from its own list. */
  onAccepted?: (handover: PendingHandover) => void;
}

export function HandoverAcceptDialog({ handover, onOpenChange, onAccepted }: HandoverAcceptDialogProps) {
  const queryClient = useQueryClient();
  const [supervisorName, setSupervisorName] = useState("");
  const [qaName, setQaName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [names, setNames] = useState<{ supervisors: string[]; qa: string[] }>({
    supervisors: [],
    qa: [],
  });

  // Reset the form and load the picker lists whenever a different handover opens it.
  useEffect(() => {
    if (!handover) return;
    let active = true;
    setSupervisorName("");
    setQaName("");
    setError(null);
    void (async () => {
      try {
        const res = await fetch("/api/approvers", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as {
          supervisors?: { name: string }[];
          qa?: { name: string }[];
        };
        if (!active) return;
        setNames({
          supervisors: Array.isArray(data.supervisors) ? data.supervisors.map((s) => s.name) : [],
          qa: Array.isArray(data.qa) ? data.qa.map((q) => q.name) : [],
        });
      } catch {
        // Leave the lists empty. Accepting needs both, so the form cannot proceed — and it says
        // so rather than failing silently.
      }
    })();
    return () => {
      active = false;
    };
  }, [handover]);

  const accept = async () => {
    if (!handover) return;
    // Checked here as well as on the server: the client says it before the round-trip, the server
    // is the guarantee.
    if (!supervisorName || !qaName) {
      setError("Select both a supervisor and a QA — a changeover cannot be continued without them.");
      return;
    }
    setAccepting(true);
    setError(null);
    try {
      const res = await fetch(`/api/verification/handover/${handover.sessionId}/accept`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ supervisorName, qaName }),
      });
      if (!res.ok) {
        // Surfaced rather than swallowed. This used to fail silently, leaving the operator
        // clicking Accept with no idea whether anything had happened.
        const payload = await res.json().catch(() => null);
        setError(payload?.error ?? "Could not accept the handover.");
        return;
      }
      // Accepting grants session access, so the scoped session lists change.
      queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
      onAccepted?.(handover);
      onOpenChange(false);
    } catch {
      setError("Could not accept the handover.");
    } finally {
      setAccepting(false);
    }
  };

  return (
    <Dialog
      open={handover !== null}
      onOpenChange={(open) => {
        if (!open && !accepting) onOpenChange(false);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Continue this changeover</DialogTitle>
          <DialogDescription>
            {handover?.lineName ? `${handover.lineName} · ` : ""}
            Changeover #{handover?.sessionId}
            {handover?.panelName ? ` · ${handover.panelName}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-1 rounded-sm border border-border bg-muted/40 px-3 py-2 text-sm">
            <p>
              <span className="text-muted-foreground">Handed over by: </span>
              <span className="font-semibold text-foreground">
                {handover?.fromOperatorName ?? "Unknown"}
              </span>
            </p>
            {handover?.productionQty != null && (
              <p>
                <span className="text-muted-foreground">Production this shift: </span>
                <span className="font-semibold text-foreground">{handover.productionQty}</span>
              </p>
            )}
            {handover?.notes && <p className="italic text-muted-foreground">{handover.notes}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="accept-supervisor">Supervisor *</Label>
            <Select value={supervisorName} onValueChange={setSupervisorName}>
              <SelectTrigger id="accept-supervisor" disabled={accepting}>
                <SelectValue placeholder="Select supervisor" />
              </SelectTrigger>
              <SelectContent>
                {names.supervisors.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="accept-qa">QA *</Label>
            <Select value={qaName} onValueChange={setQaName}>
              <SelectTrigger id="accept-qa" disabled={accepting}>
                <SelectValue placeholder="Select QA" />
              </SelectTrigger>
              <SelectContent>
                {names.qa.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {(names.supervisors.length === 0 || names.qa.length === 0) && (
            <p className="text-xs text-muted-foreground">
              Supervisors and QA come from Manage Approvers — one of each is needed before a
              changeover can be continued.
            </p>
          )}

          {error && <p className="text-sm font-medium text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={accepting}>
            Cancel
          </Button>
          <Button onClick={() => void accept()} disabled={accepting || !supervisorName || !qaName} className="font-bold">
            {accepting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Continue changeover
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
