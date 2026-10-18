import { useState, useEffect } from "react";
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
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Loader2, AlertCircle, Check, ChevronsUpDown } from "lucide-react";

interface OperatorEntry {
  id: string;
  name: string | null;
  employeeId: string | null;
  role: string;
}

interface HandoverModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  onSuccess?: () => void;
}

function labelFor(person: OperatorEntry): string {
  return `${person.name ?? "Unnamed"}${person.employeeId ? ` (${person.employeeId})` : ""}`;
}

// Searchable, scrolling replacement for the plain Select these pickers used to be. The
// roster runs long enough that finding someone by eye — and scrolling a native menu —
// was the slow part of handing a changeover over.
function PersonPicker({
  id,
  label,
  placeholder,
  emptyLabel,
  people,
  value,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  placeholder: string;
  emptyLabel: string;
  people: OperatorEntry[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const selected = people.find((person) => person.id === value);

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? people.filter(
        (person) =>
          (person.name ?? "").toLowerCase().includes(needle) ||
          (person.employeeId ?? "").toLowerCase().includes(needle),
      )
    : people;

  const setOpenAndReset = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Popover open={open} onOpenChange={setOpenAndReset}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className="w-full justify-between font-normal"
          >
            <span className="truncate">{selected ? labelFor(selected) : placeholder}</span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-[--radix-popover-trigger-width] p-0">
          <div className="border-b p-2">
            <Input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name or ID..."
              className="h-8"
              disabled={disabled}
            />
          </div>
          {/* Bounded height so a long roster scrolls instead of running off-screen. */}
          <div className="max-h-56 overflow-y-auto py-1">
            {matches.length === 0 ? (
              <div className="px-3 py-2 text-sm text-muted-foreground">
                {needle ? "No match for that search" : emptyLabel}
              </div>
            ) : (
              matches.map((person) => (
                <button
                  key={person.id}
                  type="button"
                  onClick={() => {
                    onChange(person.id);
                    setOpenAndReset(false);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                >
                  <Check
                    className={cn(
                      "h-4 w-4 shrink-0",
                      value === person.id ? "opacity-100" : "opacity-0",
                    )}
                  />
                  <span className="truncate">{labelFor(person)}</span>
                </button>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function HandoverModal({
  open,
  onOpenChange,
  sessionId,
  onSuccess,
}: HandoverModalProps) {
  const [operators, setOperators] = useState<OperatorEntry[]>([]);
  const [supervisors, setSupervisors] = useState<OperatorEntry[]>([]);
  const [toOperatorId, setToOperatorId] = useState("");
  const [toSupervisorId, setToSupervisorId] = useState("");
  const [notes, setNotes] = useState("");
  // What THIS shift produced. Required, and kept as a string so an empty box stays empty rather
  // than becoming 0 the moment it is touched.
  const [productionQty, setProductionQty] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;

    const fetchOperators = async () => {
      setFetching(true);
      setError(null);
      try {
        const res = await fetch("/api/verification/handover/operators", {
          credentials: "include",
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => null);
          throw new Error(payload?.error ?? "Failed to load operators");
        }
        const data = await res.json();
        setOperators(data.operators ?? []);
        // The supervisor picker was permanently empty because this was never set — the
        // endpoint did not return supervisors either. Both were fixed together.
        setSupervisors(data.supervisors ?? []);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load operators");
        setOperators([]);
        setSupervisors([]);
      } finally {
        setFetching(false);
      }
    };

    fetchOperators();
  }, [open]);

  const handleCancel = () => {
    if (submitting) return;
    setToOperatorId("");
    setToSupervisorId("");
    setNotes("");
    setError(null);
    onOpenChange(false);
  };

  const handleSubmit = async () => {
    if (!toOperatorId) {
      setError("Please select an incoming operator");
      return;
    }
    if (!sessionId) {
      setError("Session ID is missing");
      return;
    }
    // Same rule the server enforces, said before the round-trip. Whole numbers only, and 0 is a
    // real answer (a shift that produced nothing) — but a BLANK is not, since a skipped question
    // and a genuine zero must not look alike in the report.
    const qty = productionQty.trim();
    if (!/^\d+$/.test(qty)) {
      setError("Enter the quantity this shift produced (a whole number — 0 if none).");
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/handover`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            toOperatorId,
            toSupervisorId: toSupervisorId || undefined,
            notes: notes.trim() || undefined,
            productionQty: Number(productionQty.trim()),
          }),
        },
      );

      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Failed to initiate handover");
      }

      handleCancel();
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Handover failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleCancel}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Shift Handover</DialogTitle>
          <DialogDescription>
            Transfer this session to another operator. They take over once they
            accept it from their dashboard — until then you stay the operator of
            record and this session keeps running.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {fetching ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              <PersonPicker
                id="handover-operator"
                label="Incoming Operator *"
                placeholder="Select operator"
                emptyLabel="No operators available"
                people={operators}
                value={toOperatorId}
                onChange={setToOperatorId}
                disabled={submitting}
              />

              <PersonPicker
                id="handover-supervisor"
                label="Supervisor (optional)"
                placeholder="Select supervisor"
                emptyLabel="No supervisors available"
                people={supervisors}
                value={toSupervisorId}
                onChange={setToSupervisorId}
                disabled={submitting}
              />

              <div className="space-y-2">
                <Label htmlFor="handover-production">Production this shift *</Label>
                <Input
                  id="handover-production"
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  value={productionQty}
                  onChange={(e) => setProductionQty(e.target.value)}
                  placeholder="e.g. 1200"
                  disabled={submitting}
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  What YOUR shift produced — not the running total. The next shift records its own
                  and the changeover total is the sum.
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="handover-notes">Notes</Label>
                <Input
                  id="handover-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional handover notes..."
                  disabled={submitting}
                />
              </div>
            </>
          )}

          {error && (
            <div className="flex items-start gap-2 p-3 rounded-sm bg-destructive/10 border border-destructive/30">
              <AlertCircle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
              <p className="text-sm text-destructive font-medium">{error}</p>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={handleCancel}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={submitting || !toOperatorId || !productionQty.trim() || fetching}
          >
            {submitting && (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            )}
            Initiate Handover
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
