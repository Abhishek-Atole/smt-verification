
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
import { format } from "date-fns";
import { ChevronDown, Loader2, Search, Upload } from "lucide-react";
import { appConfig } from "@/lib/appConfig";
import { bomMatchesLine } from "@/utils/bomLineFilter";
import { AppLogo } from "@/components/AppLogo";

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
  label,
  names,
  value,
  onChange,
  required,
  disabled,
}: {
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
    <div className="space-y-2">
      <Label>{label}{required ? " *" : ""}</Label>
      <Select
        value={selectVal}
        onValueChange={(v) => onChange(v)}
        required={required}
        disabled={disabled}
      >
        <SelectTrigger className="bg-background rounded-sm">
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
          className="bg-background rounded-sm"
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
    <div className="w-full space-y-4 sm:space-y-6 lg:space-y-8 px-4 sm:px-6 lg:px-8 py-4 sm:py-6 lg:py-8">
      {/* Header */}
      <div className="border-b border-border pb-3 sm:pb-4 flex items-center gap-2 sm:gap-3 lg:gap-4">
        <AppLogo className="h-10 sm:h-12 lg:h-14" />
        <div>
          <h1 className="text-xl sm:text-2xl lg:text-3xl font-mono font-bold tracking-tight text-foreground">NEW CHANGEOVER</h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1 font-mono">
            Operator: <span className="text-foreground font-bold">{operatorName || "—"}</span>
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="mx-auto max-w-3xl bg-card p-4 sm:p-6 lg:p-8 border border-border rounded-sm space-y-6 sm:space-y-8 font-mono">
                {/* Step 1: Line — the primary filter; machine and BOM follow it */}
        <div className="space-y-4">
          <h2 className="text-base sm:text-lg font-bold text-primary border-b border-border pb-2 tracking-wide">1 · LINE</h2>
          <NameSelect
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
        </div>

{/* Step 2: Machine — picked from the selected line's machines (/api/lines) */}
        <div className="space-y-3">
          <h2 className="text-base sm:text-lg font-bold text-primary border-b border-border pb-2 tracking-wide">2 · MACHINE</h2>
          <NameSelect
            label="Machine"
            names={machineNamesForLine}
            value={machineName}
            onChange={setMachineName}
            required
          />
          {/* A line with a known-but-empty roster now has no machines to offer — the API
              refuses any machine not on the roster, so this is a dead end until the roster
              is set up, and it should say so rather than show a blank dropdown. */}
          {lineName && linesWithMachines.some((l) => l.name === lineName) && machineNamesForLine.length === 0 && (
            <p className="text-xs text-muted-foreground -mt-1">
              No machines are configured on {lineName}. Add them under Manage Approvers before running a
              changeover on this line.
            </p>
          )}

        </div>

        {/* Step 3: BOM */}
        <div className="space-y-3">
          <h2 className="text-base sm:text-lg font-bold text-primary border-b border-border pb-2 tracking-wide">3 · SELECT BOM</h2>
          {canFreeScan && (
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="free-scan"
                checked={freeScanMode}
                onChange={(e) => { setFreeScanMode(e.target.checked); if (e.target.checked) { setBomId(""); } else { setFreeScanPcbName(""); } }}
                className="w-4 h-4 rounded cursor-pointer"
              />
              <Label htmlFor="free-scan" className="text-sm font-medium cursor-pointer flex items-center gap-2">
                Free Scan Mode
                <span className="text-xs text-muted-foreground font-normal">(scan without BOM validation)</span>
              </Label>
            </div>
          )}
          {!freeScanMode && (
            <Popover
              open={bomPickerOpen}
              onOpenChange={(open) => { setBomPickerOpen(open); if (!open) setBomSearch(""); }}
            >
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  disabled={bomPickerLocked}
                  className="flex w-full items-center justify-between whitespace-nowrap border px-3 py-2 shadow-sm bg-background rounded-sm border-primary text-sm h-10"
                  aria-expanded={bomPickerOpen}
                >
                  <span className="truncate">
                    {bomPickerLocked
                      ? "Select a line and machine first..."
                      : selectedBom
                        ? `${selectedBom.name} (${selectedBom.itemCount} items)`
                        : "Select a BOM..."}
                  </span>
                  <ChevronDown className="h-4 w-4 opacity-50 shrink-0" />
                </Button>
              </PopoverTrigger>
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
              <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 p-3 rounded-md text-sm text-amber-700 dark:text-amber-400">
                <p className="font-bold mb-1">Free Scan Mode Active</p>
                <p>You can scan any feeder numbers and spools without BOM validation.</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="free-scan-pcb">PCB Name *</Label>
                <Input
                  id="free-scan-pcb"
                  value={freeScanPcbName}
                  onChange={(e) => setFreeScanPcbName(e.target.value)}
                  placeholder="Enter PCB / panel name"
                  className="bg-background rounded-sm"
                  autoComplete="off"
                />
              </div>
            </div>
          )}
          {/* Trial Session: skip BOM verification for data collection. Supervisor-only;
              no approval step — the supervisor starting it is the authority. */}
          {canStartTrial && (
            <div className="flex items-center gap-2 pt-2">
              <input
                type="checkbox"
                id="skip-bom"
                checked={bomVerificationSkipped}
                onChange={(e) => setBomVerificationSkipped(e.target.checked)}
                className="w-4 h-4 rounded cursor-pointer"
              />
              <label htmlFor="skip-bom" className="text-sm cursor-pointer flex items-center gap-2">
                Trial Session — skip BOM
                <span className="text-xs text-muted-foreground font-normal">(data collection · supervisor only)</span>
              </label>
            </div>
          )}

          {/* Verification mode: AUTO (scan feeder→MPN→auto-submit) or AUTO_LEGACY
              (feeders pre-loaded in BOM order — operator scans MPN + lot only). */}
          <div className="pt-2 space-y-2">
            <Label>Verification Mode</Label>
            <Select value={verificationMode} onValueChange={(v) => setVerificationMode(v as typeof verificationMode)}>
              <SelectTrigger className="bg-background rounded-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="AUTO">Auto (scan feeder, then MPN — auto-submit)</SelectItem>
                <SelectItem value="AUTO_LEGACY">Auto Legacy (serial feeders — scan MPN + lot only)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

                {/* Step 4: Approvers */}
        <div className="space-y-4">
          <h2 className="text-base sm:text-lg font-bold text-primary border-b border-border pb-2 tracking-wide">4 · SUPERVISOR &amp; APPROVERS</h2>
<NameSelect label="Supervisor" names={supervisorNames} value={supervisorName} onChange={setSupervisorName} required />
          <NameSelect label="QA" names={qaNames} value={qaName} onChange={setQaName} required />
                </div>

{/* Auto shift + date */}
        <div className="rounded-sm border border-border bg-background px-4 py-3 text-sm">
          <span className="text-muted-foreground">Shift (auto): </span>
          <span className="font-bold text-foreground">{shiftName}</span>
          <span className="text-muted-foreground"> · </span>
          <span className="font-bold text-foreground">{shiftDate}</span>
        </div>

        {/* Single-active-changeover notice */}
        {blockingNotice && (
          <div
            role="alert"
            className="rounded-sm border border-destructive/60 bg-destructive/5 px-4 py-3 text-destructive text-sm"
          >
            <span className="font-bold">Cannot start — another changeover is running.</span>
            <div className="mt-1">{blockingNotice}</div>
          </div>
        )}

        {/* Submit */}
        <div className="pt-4 flex justify-center lg:justify-end">
          <Button
            type="submit"
            disabled={!canStart}
            className="w-full sm:w-auto font-mono text-sm sm:text-base tracking-wider rounded-sm px-6 sm:px-10 lg:px-12 py-2 h-10 sm:h-auto"
            data-testid="btn-start-run"
          >
            {createSession.isPending ? <Loader2 className="w-4 h-4 sm:w-5 sm:h-5 animate-spin mr-2" /> : <Upload className="w-4 h-4 sm:w-5 sm:h-5 mr-2" />}
            <span className="hidden sm:inline">START CHANGEOVER</span>
            <span className="sm:hidden">START</span>
          </Button>
        </div>
      </form>
    </div>
  );
}


