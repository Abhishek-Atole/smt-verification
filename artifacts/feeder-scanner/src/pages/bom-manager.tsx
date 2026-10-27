import { useState, useCallback, useEffect } from "react";
import { useListBoms } from "@workspace/api-client-react";
import { useToast } from "@/hooks/use-toast";
import { useLocation } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { Upload, Plus, Search, RotateCcw, Trash2, Copy, Loader2 } from "lucide-react";
import { BomCard } from "@/components/bom/BomCard";
import { BomReimportDialog } from "@/components/bom/BomReimportDialog";
import { BomImportWizard } from "@/components/bom/BomImportWizard";
import { ManualEntryForm } from "@/components/bom/ManualEntryForm";
import { PasswordConfirmModal } from "@/components/PasswordConfirmModal";
import { logger } from "../lib/logger";

export default function BomManager() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const { data: allBoms, isLoading: bomsLoading, refetch } = useListBoms();

  const [activeTab, setActiveTab] = useState("list");
  const [searchTerm, setSearchTerm] = useState("");
  const [sortOrder, setSortOrder] = useState("newest");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [selectedBomForDelete, setSelectedBomForDelete] = useState<any>(null);
  const [hardDeleteConfirmOpen, setHardDeleteConfirmOpen] = useState(false);
  const [selectedBomForHardDelete, setSelectedBomForHardDelete] = useState<any>(null);
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [selectedBomForRestore, setSelectedBomForRestore] = useState<any>(null);
  const [statusConfirmOpen, setStatusConfirmOpen] = useState(false);
  const [pendingStatus, setPendingStatus] = useState<{ bom: any; status: "active" | "locked" | "hold" } | null>(null);
  const [trashedBoms, setTrashedBoms] = useState<any[]>([]);
  const [trashedLoading, setTrashedLoading] = useState(false);
  // Feature 1: which BOM the re-import dialog is open for (null = closed).
  const [reimportBom, setReimportBom] = useState<any>(null);
  // Duplication = a completely SEPARATE BOM (own lineage root, items copied) via
  // POST /boms/:id/duplicate — distinct from the detail page's "New Revision",
  // which adds a revision into the source's lineage. The dialog carries the same
  // fields as the BOM import wizard's details step, prefilled from the source.
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateBom, setDuplicateBom] = useState<any>(null);
  const [duplicateForm, setDuplicateForm] = useState({
    name: "", version: "", product: "", customer: "",
    cavityCount: "1", lineId: "", machineId: "", description: "",
  });
  const [isDuplicating, setIsDuplicating] = useState(false);
  const [lineOptions, setLineOptions] = useState<
    { id: number; name: string; machines: { id: number; value: string }[] }[]
  >([]);

  const handleReimportBom = useCallback((bom: any) => setReimportBom(bom), []);

  const handleDuplicateBom = useCallback((bom: any) => {
    setDuplicateBom(bom);
    setDuplicateForm({
      name: `${bom.name || "BOM"} (Copy)`,
      version: (bom.version ?? "").toString(),
      product: (bom.product ?? "").toString(),
      customer: (bom.customer ?? "").toString(),
      cavityCount: String(bom.cavityCount ?? 1),
      lineId: bom.lineId ? String(bom.lineId) : "",
      machineId: bom.machineId ? String(bom.machineId) : "",
      description: (bom.description ?? "").toString(),
    });
    setDuplicateOpen(true);
  }, []);

  // Line roster for the line/machine selectors (same source as the import wizard).
  // Fetched once, the first time the duplicate dialog opens.
  useEffect(() => {
    if (!duplicateOpen || lineOptions.length > 0) return;
    let active = true;
    fetch("/api/lines", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : { lines: [] }))
      .then((data) => {
        if (active) setLineOptions(Array.isArray(data.lines) ? data.lines : []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [duplicateOpen, lineOptions.length]);

  const machinesForLine = (() => {
    const line = lineOptions.find((l) => String(l.id) === duplicateForm.lineId);
    return line ? [...line.machines] : [];
  })();

  const confirmDuplicate = useCallback(async () => {
    if (!duplicateBom) return;
    if (!duplicateForm.name.trim()) {
      toast({ title: "Error", description: "BOM name is required", variant: "destructive" });
      return;
    }
    if (!duplicateForm.version.trim()) {
      toast({ title: "Error", description: "Version is required", variant: "destructive" });
      return;
    }
    const cavityCount = Number(duplicateForm.cavityCount);
    if (!Number.isInteger(cavityCount) || cavityCount < 1) {
      toast({ title: "Error", description: "Cavity count must be an integer >= 1", variant: "destructive" });
      return;
    }
    setIsDuplicating(true);
    try {
      const response = await fetch(`/api/boms/${duplicateBom.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: duplicateForm.name.trim(),
          version: duplicateForm.version.trim(),
          product: duplicateForm.product.trim(),
          customer: duplicateForm.customer.trim(),
          cavityCount,
          lineId: duplicateForm.lineId,
          machineId: duplicateForm.lineId ? duplicateForm.machineId : "",
          description: duplicateForm.description.trim(),
        }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || "Failed to duplicate BOM");
      }
      const newBom = await response.json();
      toast({ title: "Success", description: `Created separate BOM "${newBom.name}" with all items copied — edit this copy freely` });
      setDuplicateOpen(false);
      refetch();
      setLocation(`/bom/${newBom.id}?mode=edit`);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Failed to duplicate BOM";
      toast({ title: "Error", description: errorMsg, variant: "destructive" });
    } finally {
      setIsDuplicating(false);
    }
  }, [duplicateBom, duplicateForm, refetch, setLocation, toast]);

  // Fetch deleted BOMs for trash section
  const fetchTrashedBoms = useCallback(async () => {
    setTrashedLoading(true);
    try {
      const response = await fetch("/api/bom?deleted=true");
      const data = await response.json();
      setTrashedBoms(data || []);
    } catch (error) {
      logger.error({ error }, "Failed to fetch trashed BOMs:");
      setTrashedBoms([]);
    } finally {
      setTrashedLoading(false);
    }
  }, []);

  // Fetch trashed BOMs on mount and when tab changes
  useEffect(() => {
    if (activeTab === "trash") {
      fetchTrashedBoms();
    }
  }, [activeTab, fetchTrashedBoms]);

  // Filter and sort BOMs
  const activeBoms = (allBoms || []);
  const trashed = trashedBoms;

  const filteredBoms = activeBoms
    .filter(bom => {
      const query = searchTerm.toLowerCase();
      const matchesSearch = searchTerm === "" ||
        (bom.name || "").toLowerCase().includes(query) ||
        (bom.description || "").toLowerCase().includes(query) ||
        (bom.product || "").toLowerCase().includes(query) ||
        (bom.version || "").toLowerCase().includes(query);
      return matchesSearch;
    })
    .sort((a, b) => {
      if (sortOrder === "newest") return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (sortOrder === "oldest") return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      if (sortOrder === "name") return a.name.localeCompare(b.name);
      return 0;
    });

  const handleDeleteBom = useCallback(async (bom: any) => {
    setSelectedBomForDelete(bom);
    setDeleteConfirmOpen(true);
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!selectedBomForDelete) return;
    try {
      const response = await fetch(`/api/bom/${selectedBomForDelete.id}/delete`, {
        method: "PATCH",
      });
      if (!response.ok) {
        throw new Error("Failed to delete BOM");
      }
      toast({ title: "Success", description: `BOM "${selectedBomForDelete.name}" moved to Trash` });
      setSelectedBomForDelete(null);
      refetch();
      fetchTrashedBoms();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Failed to delete BOM";
      toast({ title: "Error", description: errorMsg, variant: "destructive" });
    }
  }, [selectedBomForDelete, refetch, fetchTrashedBoms, toast]);

  const handleRestoreBom = useCallback(async (bom: any) => {
    setSelectedBomForRestore(bom);
    setRestoreConfirmOpen(true);
  }, []);

  const handleSetStatus = useCallback((bom: any, status: "active" | "locked" | "hold") => {
    setPendingStatus({ bom, status });
    setStatusConfirmOpen(true);
  }, []);

  const confirmSetStatus = useCallback(async () => {
    if (!pendingStatus) return;
    const { bom, status } = pendingStatus;
    try {
      const response = await fetch(`/api/bom/${bom.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!response.ok) throw new Error("Failed to update BOM status");
      const verb = status === "active" ? "released" : status === "locked" ? "locked" : "put on hold";
      toast({ title: "Success", description: `BOM "${bom.name}" ${verb}` });
      setPendingStatus(null);
      refetch();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Failed to update BOM status";
      toast({ title: "Error", description: errorMsg, variant: "destructive" });
    }
  }, [pendingStatus, refetch, toast]);

  const confirmRestore = useCallback(async () => {
    if (!selectedBomForRestore) return;
    try {
      await fetch(`/api/bom/${selectedBomForRestore.id}/restore`, {
        method: "PATCH",
      });
      toast({ title: "Success", description: `BOM "${selectedBomForRestore.name}" restored` });
      setSelectedBomForRestore(null);
      refetch();
      fetchTrashedBoms();
    } catch (error) {
      toast({ title: "Error", description: "Failed to restore BOM", variant: "destructive" });
    }
  }, [selectedBomForRestore, refetch, fetchTrashedBoms, toast]);

  const handleHardDeleteBom = useCallback(async (bom: any) => {
    setSelectedBomForHardDelete(bom);
    setHardDeleteConfirmOpen(true);
  }, []);

  const confirmHardDelete = useCallback(async () => {
    if (!selectedBomForHardDelete) return;
    try {
      const response = await fetch(`/api/bom/${selectedBomForHardDelete.id}/permanent`, {
        method: "DELETE",
      });
      if (!response.ok) {
        throw new Error("Failed to permanently delete BOM");
      }
      toast({ title: "Success", description: `BOM "${selectedBomForHardDelete.name}" permanently deleted` });
      setSelectedBomForHardDelete(null);
      refetch();
      fetchTrashedBoms();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Failed to permanently delete BOM";
      toast({ title: "Error", description: errorMsg, variant: "destructive" });
    }
  }, [selectedBomForHardDelete, refetch, fetchTrashedBoms, toast]);

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">BOM Manager</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Manage component BOMs for SMT changeover verification
        </p>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex gap-0.5 rounded-[10px] bg-muted p-1" role="group" aria-label="BOM views">
          {[
            { id: "list", label: "BOM list" },
            { id: "trash", label: "Trash" },
          ].map((view) => (
            <button
              key={view.id}
              type="button"
              aria-pressed={activeTab === view.id}
              onClick={() => setActiveTab(view.id)}
              className={cn(
                "flex min-h-9 items-center rounded-lg px-4 text-sm font-medium transition-colors",
                activeTab === view.id
                  ? "bg-card font-semibold text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {view.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap gap-2">
          <Button size="lg" className="px-4" onClick={() => setActiveTab("manual")}>
            <Plus className="h-4 w-4" /> Create manual BOM
          </Button>
          <Button size="lg" variant="outline" className="px-4" onClick={() => setActiveTab("import")}>
            <Upload className="h-4 w-4" /> Import CSV
          </Button>
        </div>
      </div>

      {activeTab === "list" && (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <div>
              <label htmlFor="bom-search" className="text-[13px] font-medium text-foreground/80">
                Search
              </label>
              <div className="relative mt-1.5">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="bom-search"
                  type="search"
                  placeholder="Search by BOM name, version, product..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="h-11 pl-9"
                />
              </div>
            </div>
            <div>
              <label className="text-[13px] font-medium text-foreground/80">Sort</label>
              <Select value={sortOrder} onValueChange={setSortOrder}>
                <SelectTrigger aria-label="Sort BOMs" className="mt-1.5 h-11 w-[170px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="newest">Newest First</SelectItem>
                  <SelectItem value="oldest">Oldest First</SelectItem>
                  <SelectItem value="name">Name A-Z</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {bomsLoading ? (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-64 animate-pulse rounded-xl border border-border bg-muted/50" />
              ))}
            </div>
          ) : filteredBoms.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-card px-6 py-9 text-center">
              <p className="text-[15px] font-medium text-foreground/80">
                {searchTerm ? "No BOMs match your search." : "No BOMs created yet."}
              </p>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {searchTerm ? "Try clearing the search." : "Create one to get started."}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 items-stretch">
              {filteredBoms.map((bom) => (
                <BomCard
                  key={bom.id}
                  bom={bom}
                  onDelete={handleDeleteBom}
                  onSetStatus={handleSetStatus}
                  onReimport={handleReimportBom}
                  onDuplicate={handleDuplicateBom}
                />
              ))}
            </div>
          )}
        </>
      )}

      {activeTab === "trash" && (
        <>
          <div>
            <h2 className="text-lg font-semibold">Trash</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              Deleted BOMs are kept for 30 days before permanent removal
            </p>
          </div>

          {trashedLoading ? (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-64 animate-pulse rounded-xl border border-border bg-muted/50" />
              ))}
            </div>
          ) : trashed.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-card px-6 py-9 text-center">
              <p className="text-[15px] font-medium text-foreground/80">Trash is empty</p>
              <p className="mt-1 text-[13px] text-muted-foreground">Deleted BOMs will appear here.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 items-stretch">
              {trashed.map((bom) => (
                <div
                  key={bom.id}
                  className="flex h-full flex-col gap-3 rounded-xl border border-border bg-card p-5 opacity-80"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge variant="secondary" className="bg-muted text-muted-foreground">
                      Deleted
                    </Badge>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant="secondary" className="bg-accent text-accent-foreground">
                        Rev {bom.revisionLabel || "Original"}
                      </Badge>
                      {bom.isLatest && (
                        <Badge variant="secondary" className="bg-[#E7F6EC] text-[#16794C]">
                          Latest
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div>
                    <h3 className="break-words text-base font-semibold leading-tight">{bom.name}</h3>
                    <p className="mt-1 text-[13px] font-medium text-destructive">
                      Deleted on: {new Date(bom.deletedAt).toLocaleDateString()}
                    </p>
                    <p className="text-[13px] text-muted-foreground">Expires in: ~28 days</p>
                  </div>
                  <div className="mt-auto flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="flex-1"
                      onClick={() => handleRestoreBom(bom)}
                    >
                      <RotateCcw className="h-4 w-4" /> Restore
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="flex-1"
                      onClick={() => handleHardDeleteBom(bom)}
                    >
                      <Trash2 className="h-4 w-4" /> Delete
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {activeTab === "import" && (
        <BomImportWizard
          onSuccess={(bomId) => {
            refetch();
            if (bomId) {
              setLocation(`/bom/${bomId}?mode=view`);
              return;
            }
            setActiveTab("list");
          }}
        />
      )}

      {activeTab === "manual" && (
        <ManualEntryForm
          onSuccess={() => {
            setActiveTab("list");
            refetch();
          }}
        />
      )}

      {/* Duplicate as a completely SEPARATE BOM (own lineage root, items copied)
          via POST /boms/:id/duplicate — not a revision in the source's lineage.
          Same field set as the import wizard's details step, prefilled. */}
      {duplicateOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-card rounded-lg p-6 max-w-lg w-full shadow-xl max-h-[90vh] overflow-y-auto">
            <h3 className="font-bold text-lg mb-1">Duplicate BOM</h3>
            <p className="text-[13px] text-muted-foreground mb-4">
              Creates a completely separate BOM with all items copied — not linked
              to <span className="font-semibold">{duplicateBom?.name}</span>'s
              revision history. The original is untouched.
            </p>
            <div className="space-y-4">
              <div>
                <Label htmlFor="duplicate-bom-name">BOM Name *</Label>
                <Input
                  id="duplicate-bom-name"
                  value={duplicateForm.name}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, name: e.target.value })}
                  placeholder="e.g., SMT Assembly Rev 1"
                  required
                />
              </div>
              <div>
                <Label htmlFor="duplicate-bom-version">Version *</Label>
                <Input
                  id="duplicate-bom-version"
                  value={duplicateForm.version}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, version: e.target.value })}
                  placeholder="e.g., v1.0"
                  required
                />
              </div>
              <div>
                <Label htmlFor="duplicate-bom-product">Product</Label>
                <Input
                  id="duplicate-bom-product"
                  value={duplicateForm.product}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, product: e.target.value })}
                  placeholder="Product name (optional)"
                />
              </div>
              <div>
                <Label htmlFor="duplicate-bom-customer">Customer</Label>
                <Input
                  id="duplicate-bom-customer"
                  value={duplicateForm.customer}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, customer: e.target.value })}
                  placeholder="Customer name (optional)"
                />
              </div>
              <div>
                <Label htmlFor="duplicate-bom-cavity">Cavity Count *</Label>
                <Input
                  id="duplicate-bom-cavity"
                  type="number"
                  min={1}
                  step={1}
                  value={duplicateForm.cavityCount}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, cavityCount: e.target.value })}
                  placeholder="e.g., 1"
                  required
                />
              </div>
              <div>
                <Label htmlFor="duplicate-bom-line">Line Number</Label>
                <select
                  id="duplicate-bom-line"
                  className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
                  value={duplicateForm.lineId}
                  onChange={(e) => {
                    // Changing the line clears the machine: it belonged to the old line.
                    setDuplicateForm({ ...duplicateForm, lineId: e.target.value, machineId: "" });
                  }}
                >
                  <option value="">— not assigned —</option>
                  {lineOptions.map((l) => (
                    <option key={l.id} value={String(l.id)}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="duplicate-bom-machine">Machine</Label>
                <select
                  id="duplicate-bom-machine"
                  className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
                  value={duplicateForm.machineId}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, machineId: e.target.value })}
                  disabled={!duplicateForm.lineId || machinesForLine.length === 0}
                >
                  <option value="">
                    {!duplicateForm.lineId
                      ? "Pick a line first"
                      : machinesForLine.length === 0
                        ? "No machines on this line"
                        : "— not assigned —"}
                  </option>
                  {machinesForLine.map((m) => (
                    <option key={m.id} value={String(m.id)}>
                      {m.value}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="duplicate-bom-description">Description</Label>
                <textarea
                  id="duplicate-bom-description"
                  value={duplicateForm.description}
                  onChange={(e) => setDuplicateForm({ ...duplicateForm, description: e.target.value })}
                  placeholder="Brief description (optional)"
                  className="w-full border border-border rounded-lg p-2 text-sm"
                  rows={3}
                />
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <Button
                onClick={() => setDuplicateOpen(false)}
                className="px-4 py-2 rounded-lg flex-1"
                variant="outline"
              >
                Cancel
              </Button>
              <Button
                onClick={confirmDuplicate}
                disabled={isDuplicating}
                className="px-4 py-2 rounded-lg flex-1"
              >
                {isDuplicating ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Copy className="w-4 h-4 mr-2" />}
                Create Copy
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Delete: password step-up required */}
      <PasswordConfirmModal
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title="Delete BOM?"
        description={
          <>
            Move <span className="font-semibold">{selectedBomForDelete?.name}</span> to Trash?
            It can be restored within 30 days. Enter your password to confirm.
          </>
        }
        confirmLabel="Move to Trash"
        destructive
        onConfirmed={confirmDelete}
      />

      {/* Restore: password step-up required */}
      <PasswordConfirmModal
        open={restoreConfirmOpen}
        onOpenChange={setRestoreConfirmOpen}
        title="Restore BOM?"
        description={
          <>
            Restore <span className="font-semibold">{selectedBomForRestore?.name}</span> from Trash?
            Enter your password to confirm.
          </>
        }
        confirmLabel="Restore"
        onConfirmed={confirmRestore}
      />

      {/* Lock / release / hold: password step-up required */}
      <PasswordConfirmModal
        open={statusConfirmOpen}
        onOpenChange={setStatusConfirmOpen}
        title={
          pendingStatus?.status === "active"
            ? "Release revision?"
            : pendingStatus?.status === "hold"
              ? "Put revision on hold?"
              : "Lock revision?"
        }
        description={
          <>
            {pendingStatus?.status === "active" ? (
              <>Release <span className="font-semibold">{pendingStatus?.bom?.name}</span> so it can be used and edited again.</>
            ) : pendingStatus?.status === "hold" ? (
              <>Put <span className="font-semibold">{pendingStatus?.bom?.name}</span> on hold — it can't be used for new sessions or edited until released.</>
            ) : (
              <>Lock <span className="font-semibold">{pendingStatus?.bom?.name}</span> — it can't be used for new sessions or edited until released.</>
            )}
            {" "}Enter your password to confirm.
          </>
        }
        confirmLabel={pendingStatus?.status === "active" ? "Release" : pendingStatus?.status === "hold" ? "Put on Hold" : "Lock"}
        onConfirmed={confirmSetStatus}
      />

      {/* Permanent delete: password step-up required */}
      <PasswordConfirmModal
        open={hardDeleteConfirmOpen}
        onOpenChange={setHardDeleteConfirmOpen}
        title="Delete Permanently?"
        description={
          <>
            Permanently delete <span className="font-semibold">{selectedBomForHardDelete?.name}</span> and all its
            component data. This cannot be undone. Enter your password to confirm.
          </>
        }
        confirmLabel="Delete Forever"
        destructive
        onConfirmed={confirmHardDelete}
      />

      {/* Feature 1: replace a BOM's line items from an updated file, in place. */}
      {reimportBom && (
        <BomReimportDialog
          bomId={Number(reimportBom.id)}
          bomName={reimportBom.name ?? "this BOM"}
          open={reimportBom !== null}
          onOpenChange={(next) => {
            if (!next) setReimportBom(null);
          }}
          onSuccess={refetch}
        />
      )}
    </div>
  );
}
