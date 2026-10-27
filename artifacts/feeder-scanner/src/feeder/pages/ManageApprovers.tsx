import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Plus, Trash2, Info } from "lucide-react";
import { logger } from "@/lib/logger";

type Category = "supervisor" | "qa" | "line";

interface Approver {
  id: number;
  name: string;
}

interface ApproversResponse {
  supervisors: Approver[];
  qa: Approver[];
  lines: Approver[];
}

// Manage the Supervisor / QA name rosters that the New Changeover form offers.
// Role-gated (qa/supervisor/admin) at the route level. Names are stored server
// side; add/delete go through /api/approvers and re-fetch the lists.
export default function ManageApprovers() {
  const { toast } = useToast();
  const [supervisors, setSupervisors] = useState<Approver[]>([]);
  const [qa, setQa] = useState<Approver[]>([]);
  const [lines, setLines] = useState<Approver[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/approvers", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load approvers (${res.status})`);
      const data = (await res.json()) as ApproversResponse;
      setSupervisors(Array.isArray(data.supervisors) ? data.supervisors : []);
      setQa(Array.isArray(data.qa) ? data.qa : []);
      setLines(Array.isArray(data.lines) ? data.lines : []);
    } catch (error) {
      logger.error({ error }, "Failed to load approvers");
      toast({ title: "Error", description: "Failed to load approvers", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Manage Approvers</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Lines, supervisors, QA and machines offered across the app
        </p>
      </header>

      {/* Note */}
      <p className="flex items-start gap-3 rounded-lg bg-accent px-4 py-3 text-[13px] leading-relaxed text-accent-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
        <span>Names added here appear in the Line, Supervisor, QA and Machine dropdowns of a new changeover.</span>
      </p>

      {/* Roster cards */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <ApproverSection title="Supervisors" category="supervisor" names={supervisors} onChanged={load} />
        <ApproverSection title="QA" category="qa" names={qa} onChanged={load} />
        <ApproverSection title="Lines" category="line" names={lines} onChanged={load} />
        <MachineSection />
      </div>

      {/* Full width: which machines each line runs. Lines and machines are managed
          separately above; this is the relationship between them, and it is what makes
          line selection filter the machine list during a changeover. */}
      <LineMachineSection />
      <BomLineMachineSection />
    </div>
  );
}

interface LineWithMachines {
  id: number;
  name: string;
  machines: { id: number; value: string }[];
}

// Assign machines to a line. A machine belongs to exactly ONE line, so picking a machine
// that currently sits on another line MOVES it here — the API re-points the row rather than
// duplicating it. Lines with no machines fall back to the full machine list during
// changeover, so leaving a line unconfigured keeps it usable rather than blocking it.
function LineMachineSection() {
  const { toast } = useToast();
  const [lines, setLines] = useState<LineWithMachines[]>([]);
  const [allMachines, setAllMachines] = useState<{ id: number; value: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyLine, setBusyLine] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const [linesRes, mastersRes] = await Promise.all([
        fetch("/api/lines", { credentials: "include" }),
        fetch("/api/masters", { credentials: "include" }),
      ]);
      if (linesRes.ok) {
        const data = (await linesRes.json()) as { lines?: LineWithMachines[] };
        setLines(Array.isArray(data.lines) ? data.lines : []);
      }
      if (mastersRes.ok) {
        const data = (await mastersRes.json()) as { machines?: { id: number; value: string }[] };
        setAllMachines(Array.isArray(data.machines) ? data.machines : []);
      }
    } catch (err) {
      logger.warn("line/machine load failed", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const assign = async (lineId: number, machineIds: number[]) => {
    setBusyLine(lineId);
    try {
      const res = await fetch(`/api/lines/${lineId}/machines`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ machineIds }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Failed to update the line");
      }
      await load();
    } catch (err) {
      toast({
        title: "Update failed",
        description: err instanceof Error ? err.message : "Failed to update the line",
        variant: "destructive",
      });
    } finally {
      setBusyLine(null);
    }
  };

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-label="Line to machine assignment">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Line → Machine</h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Which machines each line runs. Selecting a line on New Changeover then offers only its machines, so one from
          another line cannot be picked by mistake.
        </p>
      </div>
      {loading ? (
        <div className="flex justify-center py-6">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No lines yet — add them above, then assign their machines here.
        </p>
      ) : (
        <div className="space-y-3">
          {lines.map((line) => {
            const onThisLine = new Set(line.machines.map((m) => m.id));
            const assignable = allMachines.filter((m) => !onThisLine.has(m.id));
            return (
              <div
                key={line.id}
                className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-[#F8FAFC] px-3.5 py-3 sm:grid-cols-[160px_minmax(0,1fr)_220px] sm:items-center dark:bg-muted/30"
              >
                <div className="font-semibold text-foreground">{line.name}</div>

                <div className="flex min-h-8 flex-wrap items-center gap-2">
                  {line.machines.length === 0 ? (
                    <span className="text-xs italic text-muted-foreground">
                      no machines — all machines offered
                    </span>
                  ) : (
                    line.machines.map((m) => (
                      <span
                        key={m.id}
                        className="inline-flex h-7 items-center gap-0.5 rounded-full bg-accent pl-2.5 pr-0.5 font-mono text-xs text-accent-foreground"
                      >
                        {m.value}
                        <button
                          type="button"
                          aria-label={`Remove ${m.value} from ${line.name}`}
                          className="grid size-6 place-items-center rounded-full hover:bg-black/10"
                          disabled={busyLine === line.id}
                          onClick={() =>
                            assign(
                              line.id,
                              line.machines.filter((x) => x.id !== m.id).map((x) => x.id),
                            )
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                  {busyLine === line.id && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                </div>

                <select
                  className="h-9 w-full rounded-lg border border-input bg-card px-2 text-xs sm:w-auto sm:justify-self-end"
                  value=""
                  disabled={busyLine === line.id || assignable.length === 0}
                  onChange={(e) => {
                    const id = Number(e.target.value);
                    if (Number.isInteger(id) && id > 0) {
                      void assign(line.id, [...line.machines.map((m) => m.id), id]);
                    }
                  }}
                >
                  <option value="">
                    {assignable.length === 0 ? "all assigned" : "+ Add machine…"}
                  </option>
                  {assignable.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.value}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ApproverSection({
  title,
  category,
  names,
  onChanged,
}: {
  title: string;
  category: Category;
  names: Approver[];
  onChanged: () => Promise<void>;
}) {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);

  const add = useCallback(async () => {
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    try {
      const res = await fetch("/api/approvers", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ category, name }),
      });
      if (!res.ok) throw new Error(`Failed to add (${res.status})`);
      toast({ title: "Added", description: `${name} added to ${title}` });
      setNewName("");
      await onChanged();
    } catch (error) {
      logger.error({ error }, "Failed to add approver");
      toast({ title: "Error", description: "Failed to add name", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }, [newName, category, title, onChanged, toast]);

  const remove = useCallback(
    async (approver: Approver) => {
      setBusy(true);
      try {
        const res = await fetch(`/api/approvers/${approver.id}`, {
          method: "DELETE",
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!res.ok) throw new Error(`Failed to delete (${res.status})`);
        toast({ title: "Removed", description: `${approver.name} removed from ${title}` });
        await onChanged();
      } catch (error) {
        logger.error({ error }, "Failed to remove approver");
        toast({ title: "Error", description: "Failed to remove name", variant: "destructive" });
      } finally {
        setBusy(false);
      }
    },
    [title, onChanged, toast],
  );

  return (
    <section
      className="space-y-4 rounded-xl border border-border bg-card p-5"
      aria-label={`${title} names`}
    >
      <h2 className="text-lg font-semibold text-foreground">{title}</h2>
      <form
        className="flex gap-2"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder={`Add ${title.toLowerCase()} name`}
          className="h-11 flex-1"
          disabled={busy}
        />
        <Button type="submit" size="sm" className="h-11 px-3" disabled={busy || !newName.trim()}>
          <Plus className="h-4 w-4" />
          Add
        </Button>
      </form>

      {names.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">No names yet. Add one above.</p>
      ) : (
        <ul className="divide-y divide-border">
          {names.map((approver) => (
            <li key={approver.id} className="flex min-h-12 items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">{approver.name}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                onClick={() => void remove(approver)}
                disabled={busy}
                aria-label={`Remove ${approver.name}`}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Machines live in the shared QA master list (master_lists, category "machine")
// behind /api/masters — NOT /api/approvers — so they stay a single source of truth
// with the QA In-house Rejection screen. Same role gate (qa/supervisor/admin) and
// same add/remove UX as ApproverSection; self-loads its own list.
function MachineSection() {
  const { toast } = useToast();
  const [machines, setMachines] = useState<{ id: number; value: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [newValue, setNewValue] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/masters", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load machines (${res.status})`);
      const data = (await res.json()) as { machines?: { id: number; value: string }[] };
      setMachines(Array.isArray(data.machines) ? data.machines : []);
    } catch (error) {
      logger.error({ error }, "Failed to load machines");
      toast({ title: "Error", description: "Failed to load machines", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const add = useCallback(async () => {
    const value = newValue.trim();
    if (!value) return;
    setBusy(true);
    try {
      const res = await fetch("/api/masters", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ category: "machine", value }),
      });
      if (!res.ok) throw new Error(`Failed to add (${res.status})`);
      toast({ title: "Added", description: `${value} added to Machines` });
      setNewValue("");
      await load();
    } catch (error) {
      logger.error({ error }, "Failed to add machine");
      toast({ title: "Error", description: "Failed to add machine", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }, [newValue, load, toast]);

  const remove = useCallback(
    async (machine: { id: number; value: string }) => {
      setBusy(true);
      try {
        const res = await fetch(`/api/masters/${machine.id}`, {
          method: "DELETE",
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!res.ok) throw new Error(`Failed to delete (${res.status})`);
        toast({ title: "Removed", description: `${machine.value} removed from Machines` });
        await load();
      } catch (error) {
        logger.error({ error }, "Failed to remove machine");
        toast({ title: "Error", description: "Failed to remove machine", variant: "destructive" });
      } finally {
        setBusy(false);
      }
    },
    [load, toast],
  );

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-label="Machines">
      <h2 className="text-lg font-semibold text-foreground">Machines</h2>
      <form
        className="flex gap-2"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Input
          value={newValue}
          onChange={(e) => setNewValue(e.target.value)}
          placeholder="Add machine name"
          className="h-11 flex-1"
          disabled={busy || loading}
        />
        <Button type="submit" size="sm" className="h-11 px-3" disabled={busy || loading || !newValue.trim()}>
          <Plus className="h-4 w-4" />
          Add
        </Button>
      </form>

      {loading ? (
        <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
      ) : machines.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">No machines yet. Add one above.</p>
      ) : (
        <ul className="divide-y divide-border">
          {machines.map((machine) => (
            <li key={machine.id} className="flex min-h-12 items-center justify-between gap-3">
              <span className="font-mono text-[13px] text-foreground">{machine.value}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                onClick={() => void remove(machine)}
                disabled={busy}
                aria-label={`Remove ${machine.value}`}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}


interface BomAssignmentRow {
  id: number;
  name: string;
  lineId: number | null;
  machineId: number | null;
}

// Tag an EXISTING BOM with the line and machine it runs on.
//
// Creation can tag a BOM, but the client already holds BOMs from before that existed and
// they could never be tagged — which left the changeover's line/machine filter with almost
// nothing to filter. This is that missing half.
//
// Writes go to PATCH /api/bom/:id/assignment, which is deliberately role-guarded rather
// than step-up: the line and machine are planning data, not BOM content, and the same
// class of change already writes role-only on the line roster and on session creation.
function BomLineMachineSection() {
  const { toast } = useToast();
  const [boms, setBoms] = useState<BomAssignmentRow[]>([]);
  const [lines, setLines] = useState<{ id: number; name: string; machines: { id: number; value: string }[] }[]>([]);
  const [draft, setDraft] = useState<Record<number, { lineId: string; machineId: string }>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAssigned, setShowAssigned] = useState(false);

  const load = useCallback(async () => {
    try {
      const [bomRes, lineRes] = await Promise.all([
        fetch("/api/bom", { credentials: "include" }),
        fetch("/api/lines", { credentials: "include" }),
      ]);
      if (bomRes.ok) {
        const data = (await bomRes.json()) as BomAssignmentRow[];
        setBoms(Array.isArray(data) ? data : []);
      }
      if (lineRes.ok) {
        const data = (await lineRes.json()) as { lines?: typeof lines };
        setLines(Array.isArray(data.lines) ? data.lines : []);
      }
    } catch (err) {
      logger.warn("BOM assignment load failed", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const assign = async (bomId: number) => {
    const d = draft[bomId] ?? { lineId: "", machineId: "" };
    if (!d.lineId) {
      toast({ title: "Pick a line first", variant: "destructive" });
      return;
    }
    setBusyId(bomId);
    try {
      const res = await fetch(`/api/bom/${bomId}/assignment`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({
          lineId: Number(d.lineId),
          machineId: d.machineId ? Number(d.machineId) : null,
        }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Failed to assign");
      }
      setDraft((prev) => {
        const next = { ...prev };
        delete next[bomId];
        return next;
      });
      await load();
    } catch (err) {
      toast({
        title: "Could not assign",
        description: err instanceof Error ? err.message : "Failed to assign",
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  };

  const pending = boms.filter((b) => b.lineId == null);
  const assigned = boms.filter((b) => b.lineId != null);
  const shown = showAssigned ? boms : pending;
  const lineName = (id: number | null) => lines.find((l) => l.id === id)?.name ?? `#${id}`;
  const machineName = (id: number | null) =>
    id == null ? "—" : lines.flatMap((l) => l.machines).find((m) => m.id === id)?.value ?? `#${id}`;

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-label="BOM line and machine assignment">
      <div>
        <h2 className="text-lg font-semibold text-foreground">BOM → Line &amp; Machine</h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Assign the line and machine each BOM runs on. Untagged BOMs still work — the changeover falls back to picking
          the line and machine by hand — but only an assigned BOM appears in the filtered selection.
        </p>
      </div>
      {loading ? (
        <div className="flex justify-center py-6">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {pending.length} pending · {assigned.length} assigned
            </span>
            <Button variant="outline" size="sm" onClick={() => setShowAssigned((v) => !v)}>
              {showAssigned ? "Show pending only" : "Show all"}
            </Button>
          </div>

          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">Every BOM is assigned.</p>
          ) : (
            <div className="space-y-3">
              {shown.map((bom) => {
                const d = draft[bom.id] ?? { lineId: "", machineId: "" };
                const machinesForLine = lines.find((l) => String(l.id) === d.lineId)?.machines ?? [];
                return (
                  <div
                    key={bom.id}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-[#F8FAFC] px-3.5 py-3 dark:bg-muted/30"
                  >
                    <div className="min-w-[10rem] flex-1 basis-[min-content]">
                      <div className="text-sm font-semibold text-foreground">{bom.name}</div>
                      {bom.lineId != null && (
                        <div className="text-xs text-muted-foreground">
                          {lineName(bom.lineId)} · {machineName(bom.machineId)}
                        </div>
                      )}
                    </div>
                    <select
                      className="h-9 rounded-lg border border-input bg-card px-2 text-xs"
                      value={d.lineId}
                      disabled={busyId === bom.id}
                      aria-label={`Line for ${bom.name}`}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [bom.id]: { lineId: e.target.value, machineId: "" } }))}
                    >
                      <option value="">— pick line —</option>
                      {lines.map((l) => (
                        <option key={l.id} value={l.id}>{l.name}</option>
                      ))}
                    </select>
                    <select
                      className="h-9 rounded-lg border border-input bg-card px-2 text-xs"
                      value={d.machineId}
                      disabled={busyId === bom.id || !d.lineId || machinesForLine.length === 0}
                      aria-label={`Machine for ${bom.name}`}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [bom.id]: { lineId: d.lineId, machineId: e.target.value } }))}
                    >
                      <option value="">
                        {!d.lineId ? "pick line first" : machinesForLine.length === 0 ? "no machines" : "— machine —"}
                      </option>
                      {machinesForLine.map((m) => (
                        <option key={m.id} value={m.id}>{m.value}</option>
                      ))}
                    </select>
                    <Button size="sm" disabled={busyId === bom.id || !d.lineId} onClick={() => void assign(bom.id)}>
                      {busyId === bom.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Assign"}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
