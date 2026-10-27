
import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useListBoms, useCreateSession, type CreateSessionRequest } from "@workspace/api-client-react";
import { useAuth } from "@/context/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { format } from "date-fns";
import { ChevronDown, Loader2, Search, Play } from "lucide-react";
import { appConfig } from "@/lib/appConfig";
import { bomMatchesLine } from "@/utils/bomLineFilter";

const COMPANY_NAME = "UCAL ELECTRONICS PVT.LTD.";

// Compute the current shift + the date the shift STARTED.
// Morning 06:30–15:00 · Afternoon 15:00–23:30 · Night 23:30–06:30.
// A Night scan between 00:00–06:30 belongs to the PREVIOUS calendar day.
function computeShift(now: Date): { shiftName: string; shiftDate: string } {
  const mins = now.getHours() * 60 + now.getMinutes();
  if (mins >= 390 && mins < 900) return { shiftName: "Morning", shiftDate: format(now, "yyyy-MM-dd") };
  if (mins >= 900 && mins < 1410) return { shiftName: "Afternoon", shiftDate: format(now, "yyyy-MM-dd") };
  const dateObj = new Date(now);
  if (mins < 390) dateObj.setDate(dateObj.getDate() - 1);
  return {
    shiftName: "Night",
    shiftDate: format(dateObj, "yyyy-MM-dd"),
  };
}

function NameSelect({
  id,
  label,
  names,
  value,
  onChange,
  required,
  disabled,
}: {
  id?: string;
  label: string;
  names: string[];
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  // Locked when something else decides the value — the Line picker when the selected BOM
  // already carries a line, so the two cannot disagree.
  disabled?: boolean;
}) {
  const isOther = value === "__other__" || (value && !names.includes(value));
  const selectVal = isOther ? "__other__" : value;

  return (
    <div className="space-y-0">
      <Label htmlFor={id} className="text-[13px] font-medium text-foreground/80">
        {label}
        {required ? <span className="text-destructive"> *</span> : null}
      </Label>
      <Select
        value={selectVal}
        onValueChange={(v) => onChange(v)}
        required={required}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="mt-1.5 h-11">
          <SelectValue placeholder={`Select ${label.toLowerCase()}...`} />
        </SelectTrigger>
        <SelectContent>
          {names.map((n) => (
            <SelectItem key={n} value={n}>{n}</SelectItem>
          ))}
          <SelectItem value="__other__">Other (enter manually)</SelectItem>
        </SelectContent>
      </Select>
      {isOther && (
        <Input
          autoFocus
          required={required}
          disabled={disabled}
          placeholder={`Enter ${label.toLowerCase()} name`}
          value={value === "__other__" ? "" : value}
          onChange={(e) => onChange(e.target.value)}
          className="mt-1.5"
        />
      )}
    </div>
  );
}

export default function SessionNew() {
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const { data: boms, isLoading: bomsLoading } = useListBoms();
  const createSession = useCreateSession();

  const [bomId, setBomId] = useState("");
  const [bomSearch, setBomSearch] = useState("");
  const [bomPickerOpen, setBomPickerOpen] = useState(false);
  const [freeScanMode, setFreeScanMode] = useState(false);
  // Free Scan has no BOM to derive the PCB/panel name from, so the supervisor
  // types it in manually. Feeds `panelName` on submit.
  const [freeScanPcbName, setFreeScanPcbName] = useState("");
  const [supervisorName, setSupervisorName] = useState("");
  const [qaName, setQaName] = useState("");
  const [machineName, setMachineName] = useState("");
  const [supervisorNames, setSupervisorNames] = useState<string[]>([]);
  const [qaNames, setQaNames] = useState<string[]>([]);
  const [lineNames, setLineNames] = useState<string[]>([]);
  const [machineNames, setMachineNames] = useState<string[]>([]);
  const [linesWithMachines, setLinesWithMachines] = useState<
    { id: number; name: string; machines: { id: number; value: string }[] }[]
  >([]);
  const [lineName, setLineName] = useState("");
  // Narrow the machine list to the selected line's machines. A KNOWN line with an empty roster
  // now offers nothing: the API refuses a machine that is not on the line's roster, so falling
  // back to every machine only produced a rejection at submit. A line we cannot resolve at all
  // — /api/lines failed to load — still falls back, so a transient failure cannot leave the
  // operator staring at an empty picker with no way forward.
  const machineNamesForLine = useMemo(() => {
    const line = linesWithMachines.find((l) => l.name === lineName);
    if (!line) return machineNames;
    return line.machines.map((m) => m.value);
  }, [lineName, linesWithMachines, machineNames]);

  const [bomVerificationSkipped, setBomVerificationSkipped] = useState(false);
  const [verificationMode, setVerificationMode] = useState<"AUTO" | "AUTO_LEGACY">("AUTO");
  // A 409 from POST /sessions means another changeover is still in progress and
  // only this one may run; surfaced as a persistent banner (not just an alert).
  const [blockingNotice, setBlockingNotice] = useState<string | null>(null);

  const operatorName = user?.name ?? "";
  // Free Scan Mode bypasses all BOM validation, so only supervisors may enable it.
  // Operators must run against a selected BOM. (The route only admits
  // supervisor/operator, so no qa branch is reachable here.)
  const canFreeScan = user?.role === "supervisor";
  // Trial (skip-BOM, data-collection) sessions are supervisor-only, same as Free Scan.
  const canStartTrial = user?.role === "supervisor";
  const defaultLogoUrl = appConfig.logoUrl ?? "";
  const { shiftName, shiftDate } = useMemo(() => computeShift(new Date()), []);

  // Approver rosters are managed at runtime (Manage Approvers screen) and read
  // from the API here. NameSelect still offers "Other" for one-off names.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/approvers", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as {
          supervisors?: { name: string }[];
          qa?: { name: string }[];
          lines?: { name: string }[];
        };
        if (!active) return;
        setSupervisorNames(Array.isArray(data.supervisors) ? data.supervisors.map((s) => s.name) : []);
        setQaNames(Array.isArray(data.qa) ? data.qa.map((q) => q.name) : []);
        setLineNames(Array.isArray(data.lines) ? data.lines.map((l) => l.name) : []);
      } catch {
        // Leave lists empty on failure; "Other" still allows manual entry.
      }
    })();
    // Machine names come from the shared QA master list (/api/masters) — the same
    // list managed on Manage Approvers and the QA In-house Rejection screen.
    void (async () => {
      try {
        const res = await fetch("/api/masters", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as { machines?: { value: string }[] };
        if (!active) return;
        setMachineNames(Array.isArray(data.machines) ? data.machines.map((m) => m.value) : []);
      } catch {
        // Leave empty on failure; scan + "Other" still allow entry.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Which machines belong to which line (/api/lines). Line is the primary filter: picking a
  // line narrows the machine list to that line's machines, so a machine configured on
  // another line cannot be picked by mistake. The API enforces the same chain on submit —
  // this is the convenience, that is the guarantee.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/lines", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as {
          lines?: { id: number; name: string; machines: { id: number; value: string }[] }[];
        };
        if (!active) return;
        setLinesWithMachines(Array.isArray(data.lines) ? data.lines : []);
      } catch {
        // Leave empty: the machine list then falls back to every machine, which is the
        // behaviour before this feature existed.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const bomsArray = (Array.isArray(boms) ? boms : []).filter(
    (bom: any) => (bom.status ?? "active") === "active",
  );
  const selectedBom = bomsArray.find((bom) => bom.id.toString() === bomId);

  // The line picked in step 1, resolved to its id. Step 3 filters the BOM list by it.
  const selectedLineId = linesWithMachines.find((l) => l.name === lineName)?.id ?? null;

  // Step 3 offers the BOMs assigned to this line, plus any BOM that was never assigned a line
  // — every BOM predating assignment — so a line whose BOMs are not tagged yet stays usable.
  // Generated types do not carry lineId yet, hence the cast.
  const bomsForLine = bomsArray.filter((bom) =>
    bomMatchesLine(bom as { lineId?: number | null }, selectedLineId),
  );

  // Step 3 depends on both earlier picks — the list is filtered by the line, and the machine
  // is what the changeover records. Gating the picker here makes the 1 → 2 → 3 order the
  // screen enforces rather than a convention the operator has to remember.
  const bomPickerLocked = !lineName || !machineName;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setBlockingNotice(null);
    if (!freeScanMode && !bomId) return alert("Please select a BOM or enable Free Scan Mode");
    if (freeScanMode && !freeScanPcbName.trim()) return alert("Please enter the PCB name");
    const resolvedSupervisor = supervisorName === "__other__" ? "" : supervisorName;
    const resolvedQa = qaName === "__other__" ? "" : qaName;
    const resolvedMachine = machineName === "__other__" ? "" : machineName;
    if (!operatorName) return alert("Operator not identified — please sign in again");
    if (!lineName) return alert("Please select the line number");
    if (!resolvedSupervisor) return alert("Please select the supervisor");
    if (!resolvedQa) return alert("Please select the QA");
    if (!resolvedMachine) return alert("Please select or scan the machine");

    createSession.mutate({
      data: {
        bomId: freeScanMode ? 0 : Number(bomId),
        companyName: COMPANY_NAME,
        customerName: selectedBom?.customer || undefined,
        panelName: freeScanMode
          ? freeScanPcbName.trim()
          : selectedBom?.product || selectedBom?.name || "FREE SCAN",
        pcbName: freeScanMode ? freeScanPcbName.trim() : undefined,
        supervisorName: resolvedSupervisor,
        operatorName,
        qaName: resolvedQa,
        shiftName,
        shiftDate,
        machineName: resolvedMachine,
        lineName,
        // Optional; the API rejects a program that is not one of the chosen machine's.
        logoUrl: defaultLogoUrl,
        verificationMode,
        bomVerificationSkipped,
      },
    }, {
      onSuccess: (session) => setLocation(`/session/${session.id}`),
      onError: (err: unknown) => {
        // Surface server-side gates (single-active-changeover 409, Module 1
        // approval requirements) to the operator instead of failing silently.
        const data = (err as { data?: { error?: string; blockingSession?: unknown } })?.data;
        const message = (err as { message?: string })?.message;
        // A 409 that names the blocking changeover gets a persistent inline
        // banner; other failures keep the plain alert.
        if (data?.blockingSession) {
          setBlockingNotice(data.error ?? "Another changeover is already in progress.");
          return;
        }
        alert(data?.error ?? message ?? "Failed to start changeover");
      },
    });
  };

  if (bomsLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const normalizedBomSearch = bomSearch.trim().toLowerCase();
  const showBomSearchResults = normalizedBomSearch.length >= 1;
  const filteredBoms = showBomSearchResults
    ? bomsForLine.filter((bom) => {
        const name = (bom.name || "").toLowerCase();
        const description = (bom.description || "").toLowerCase();
        return name.includes(normalizedBomSearch) || description.includes(normalizedBomSearch);
      })
    : bomsForLine;

  const canStart =
    !createSession.isPending &&
    (freeScanMode || Boolean(bomId)) &&
    (!freeScanMode || Boolean(freeScanPcbName.trim())) &&
    Boolean(operatorName) &&
    Boolean(lineName) &&
    Boolean(supervisorName) && supervisorName !== "__other__" &&
    Boolean(qaName) && qaName !== "__other__" &&
    Boolean(machineName) && machineName !== "__other__";

  return (
    <div className="mx-auto w-full max-w-[860px] space-y-5 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">New Changeover</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Set up a verification session</p>
      </header>

      <form onSubmit={handleSubmit} autoComplete="off" className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="p-5 sm:p-6">
          {/* Step 1: Line & machine — the line is the primary filter, the machine follows it */}
          <section className="space-y-4" aria-labelledby="ns-step-1">
            <h2 id="ns-step-1" className="flex items-center gap-3 text-sm font-semibold uppercase tracking-[0.08em] text-foreground">
              <span className="grid size-7 place-items-center rounded-full bg-primary text-[13px] text-primary-foreground">1</span>
              Line &amp; machine
            </h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <NameSelect
                id="ns-line"
                label="Line Number"
                names={lineNames}
                value={lineName}
                // Changing the line invalidates everything picked under the old one: the machine
                // list re-narrows to the new line and the BOM list to the new line's BOMs, so a
                // machine, program or BOM from the previous line would otherwise survive as a
                // selection that is no longer offered anywhere on screen.
                onChange={(v) => {
                  setLineName(v);
                  setMachineName("");
                  setBomId("");
                }}
                required
              />
              <NameSelect
                id="ns-machine"
                label="Machine"
                names={machineNamesForLine}
                value={machineName}
                onChange={setMachineName}
                required
              />
            </div>
            {/* A line with a known-but-empty roster now has no machines to offer — the API
                refuses any machine not on the roster, so this is a dead end until the roster
                is set up, and it should say so rather than show a blank dropdown. */}
            {lineName && linesWithMachines.some((l) => l.name === lineName) && machineNamesForLine.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No machines are configured on {lineName}. Add them under Manage Approvers before running a
                changeover on this line.
              </p>
            )}
          </section>

          {/* Step 2: BOM */}
          <section className="mt-6 space-y-4 border-t border-border pt-6" aria-labelledby="ns-step-2">
            <h2 id="ns-step-2" className="flex items-center gap-3 text-sm font-semibold uppercase tracking-[0.08em] text-foreground">
              <span className="grid size-7 place-items-center rounded-full bg-primary text-[13px] text-primary-foreground">2</span>
              BOM
            </h2>
            {canFreeScan && (
              // Free Scan Mode bypasses all BOM validation, so only supervisors may enable it.
              <label
                htmlFor="ns-free-scan"
                className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:border-ring"
              >
                <Checkbox
                  id="ns-free-scan"
                  className="mt-0.5"
                  checked={freeScanMode}
                  onCheckedChange={(checked) => {
                    setFreeScanMode(checked === true);
                    if (checked === true) {
                      setBomId("");
                    } else {
                      setFreeScanPcbName("");
                    }
                  }}
                />
                <span>
                  <span className="block text-sm font-medium text-foreground">Free scan mode</span>
                  <span className="block text-xs text-muted-foreground">Scan without BOM validation</span>
                </span>
              </label>
            )}
            {!freeScanMode && (
              <Popover
                open={bomPickerOpen}
                onOpenChange={(open) => { setBomPickerOpen(open); if (!open) setBomSearch(""); }}
              >
                <div>
                  <Label htmlFor="ns-bom" className="text-[13px] font-medium text-foreground/80">
                    BOM
                  </Label>
                  <PopoverTrigger asChild>
                    <Button
                      id="ns-bom"
                      type="button"
                      variant="outline"
                      disabled={bomPickerLocked}
                      className="mt-1.5 h-11 w-full justify-between px-3 font-normal"
                      aria-expanded={bomPickerOpen}
                    >
                      <span className="truncate">
                        {bomPickerLocked
                          ? "Select a line and machine first..."
                          : selectedBom
                            ? `${selectedBom.name} (${selectedBom.itemCount} items)`
                            : "Select a BOM..."}
                      </span>
                      <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                </div>
                <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
                  <div className="border-b px-3 py-2">
                    <div className="flex items-center gap-2 rounded-sm border border-input bg-background px-3 py-2">
                      <Search className="h-4 w-4 shrink-0 opacity-50" />
                      <Input
                        value={bomSearch}
                        onChange={(e) => setBomSearch(e.target.value)}
                        placeholder="Type to search BOMs..."
                        className="h-auto border-0 bg-transparent p-0 shadow-none focus-visible:ring-0"
                        autoComplete="off"
                      />
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {showBomSearchResults
                        ? `${filteredBoms.length} BOM${filteredBoms.length === 1 ? "" : "s"} found`
                        : "Start typing to see BOMs..."}
                    </p>
                  </div>
                  <ScrollArea className="h-72 w-full">
                    <div className="p-1">
                      {filteredBoms.length === 0 ? (
                        <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                          {showBomSearchResults
                            ? "No BOMs match your search."
                            : "No BOMs for this line — assign one under Manage Approvers."}
                        </div>
                      ) : (
                        filteredBoms.map((bom) => (
                          <button
                            key={bom.id}
                            type="button"
                            onClick={() => { setBomId(bom.id.toString()); setBomPickerOpen(false); setBomSearch(""); }}
                            className={`flex w-full items-center justify-between rounded-sm px-3 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground ${bomId === bom.id.toString() ? "bg-accent text-accent-foreground" : ""}`}
                          >
                            <span className="truncate">{bom.name}</span>
                            <span className="ml-3 shrink-0 text-xs text-muted-foreground">{bom.itemCount} items</span>
                          </button>
                        ))
                      )}
                    </div>
                  </ScrollArea>
                </PopoverContent>
              </Popover>
            )}
            {freeScanMode && (
              <div className="space-y-3">
                <div className="rounded-lg bg-[#FFF4E5] px-3.5 py-3 text-[13px] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B]">
                  <p className="font-semibold">Free Scan Mode Active</p>
                  <p>You can scan any feeder numbers and spools without BOM validation.</p>
                </div>
                <div>
                  <Label htmlFor="free-scan-pcb" className="text-[13px] font-medium text-foreground/80">
                    PCB Name<span className="text-destructive"> *</span>
                  </Label>
                  <Input
                    id="free-scan-pcb"
                    value={freeScanPcbName}
                    onChange={(e) => setFreeScanPcbName(e.target.value)}
                    placeholder="Enter PCB / panel name"
                    className="mt-1.5 h-11"
                    autoComplete="off"
                  />
                </div>
              </div>
            )}
            {/* Trial Session: skip BOM verification for data collection. Supervisor-only;
                no approval step — the supervisor starting it is the authority. */}
            {canStartTrial && (
              <label
                htmlFor="ns-trial"
                className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:border-ring"
              >
                <Checkbox
                  id="ns-trial"
                  className="mt-0.5"
                  checked={bomVerificationSkipped}
                  onCheckedChange={(checked) => setBomVerificationSkipped(checked === true)}
                />
                <span>
                  <span className="block text-sm font-medium text-foreground">Trial session — skip BOM</span>
                  <span className="block text-xs text-muted-foreground">Data collection · supervisor only</span>
                </span>
              </label>
            )}

            {/* Verification mode: AUTO (scan feeder→MPN→auto-submit) or AUTO_LEGACY
                (feeders pre-loaded in BOM order — operator scans MPN + lot only). */}
            <div>
              <Label className="text-[13px] font-medium text-foreground/80">Verification mode</Label>
              <Select value={verificationMode} onValueChange={(v) => setVerificationMode(v as typeof verificationMode)}>
                <SelectTrigger className="mt-1.5 h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="AUTO">Auto (scan feeder, then MPN — auto-submit)</SelectItem>
                  <SelectItem value="AUTO_LEGACY">Auto Legacy (serial feeders — scan MPN + lot only)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </section>

          {/* Step 3: Supervisor & approvers */}
          <section className="mt-6 space-y-4 border-t border-border pt-6" aria-labelledby="ns-step-3">
            <h2 id="ns-step-3" className="flex items-center gap-3 text-sm font-semibold uppercase tracking-[0.08em] text-foreground">
              <span className="grid size-7 place-items-center rounded-full bg-primary text-[13px] text-primary-foreground">3</span>
              Supervisor &amp; approvers
            </h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <NameSelect id="ns-sup" label="Supervisor" names={supervisorNames} value={supervisorName} onChange={setSupervisorName} required />
              <NameSelect id="ns-qa" label="QA" names={qaNames} value={qaName} onChange={setQaName} required />
            </div>

            {/* Auto operator, shift and date */}
            <div
              className="flex flex-wrap gap-x-8 gap-y-2 rounded-lg border border-border bg-[#F8FAFC] px-4 py-3.5 text-[13px] dark:bg-muted/30"
              aria-label="Session details"
            >
              <span>
                <span className="mr-1.5 text-muted-foreground">Operator</span>
                <span className="font-semibold text-foreground">{operatorName || "—"}</span>
              </span>
              <span>
                <span className="mr-1.5 text-muted-foreground">Shift (auto)</span>
                <span className="font-semibold text-foreground">{shiftName}</span>
              </span>
              <span>
                <span className="mr-1.5 text-muted-foreground">Date</span>
                <span className="font-mono font-semibold text-foreground">{shiftDate}</span>
              </span>
            </div>
          </section>

          {/* Single-active-changeover notice */}
          {blockingNotice && (
            <div
              role="alert"
              className="mt-6 rounded-lg border border-destructive/60 bg-destructive/5 px-4 py-3 text-sm text-destructive"
            >
              <p className="font-semibold">Cannot start — another changeover is running.</p>
              <div className="mt-1">{blockingNotice}</div>
            </div>
          )}
        </div>

        {/* Submit */}
        <div className="flex justify-end border-t border-border bg-[#F8FAFC] px-5 py-4 sm:px-6 dark:bg-muted/30">
          <Button
            type="submit"
            disabled={!canStart}
            className="w-full sm:w-auto"
            data-testid="btn-start-run"
          >
            {createSession.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="h-4 w-4" />}
            Start changeover
          </Button>
        </div>
      </form>
    </div>
  );
}
