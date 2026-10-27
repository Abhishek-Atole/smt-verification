
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { api } from "@/lib/api";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { PasswordConfirmModal } from "@/components/PasswordConfirmModal";
import { Trash2, RotateCcw, AlertTriangle, Search } from "lucide-react";

interface TrashItem {
  id: number;
  name: string;
  type: "bom" | "bom_item" | "session";
  deletedAt: string | null;
  deletedBy?: string;
  createdAt?: string;
}

interface TrashStats {
  bomCount: number;
  itemCount: number;
  sessionCount: number;
  totalCount: number;
}

interface BulkResult {
  action: "recover" | "delete";
  succeeded: number;
  failed: { type: string; id: number; reason: string }[];
}

// Trash ids are only unique within a type — bom #7 and session #7 are different
// rows — so selection is keyed on both.
const keyOf = (item: TrashItem) => `${item.type}-${item.id}`;

export default function TrashBin() {
  const queryClient = useQueryClient();
  const [searchTerm, setSearchTerm] = useState("");
  const [itemType, setItemType] = useState<string>("all");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("desc");
  const [selectedItem, setSelectedItem] = useState<TrashItem | null>(null);
  const [actionType, setActionType] = useState<"recover" | "delete" | null>(null);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [bulkAction, setBulkAction] = useState<"recover" | "delete" | null>(null);
  const [showBulkDialog, setShowBulkDialog] = useState(false);
  // Permanent delete is irreversible, so it costs a password: the server returns
  // 403 reauth_required without a fresh step-up proof.
  const [pendingDelete, setPendingDelete] = useState<
    { kind: "single"; item: TrashItem } | { kind: "bulk"; items: TrashItem[] } | null
  >(null);

  // Fetch trash items
  const {
    data: trashData,
    isLoading: isLoadingItems,
    error: itemsError,
  } = useQuery({
    queryKey: ["trash-items", searchTerm, itemType, sortOrder],
    queryFn: async () => {
      const response = await api.get("/api/trash/items", {
        params: {
          type: itemType !== "all" ? itemType : undefined,
          search: searchTerm || undefined,
          order: sortOrder,
          limit: 100,
        },
      });
      return response.data;
    },
  });

  // Fetch trash stats
  const { data: stats } = useQuery<TrashStats>({
    queryKey: ["trash-stats"],
    queryFn: async () => {
      const response = await api.get("/api/trash/stats");
      return response.data as TrashStats;
    },
  });

  // Recover item mutation
  const recoverMutation = useMutation({
    mutationFn: async (item: TrashItem) => {
      await api.post(`/api/trash/${item.type}/${item.id}/recover`);
    },
    onSuccess: (_, item) => {
      toast({ title: `${item.type} recovered successfully` });
      queryClient.invalidateQueries({ queryKey: ["trash-items"] });
      queryClient.invalidateQueries({ queryKey: ["trash-stats"] });
      setShowConfirmDialog(false);
    },
    onError: (error: any) => {
      const errorMsg = error?.message || "Failed to recover item";
      toast({ title: errorMsg, variant: "destructive" });
    },
  });

  // Permanent delete mutation
  const deleteMutation = useMutation({
    mutationFn: async (item: TrashItem) => {
      await api.delete(`/api/trash/${item.type}/${item.id}`);
    },
    onSuccess: (_, item) => {
      toast({ title: `${item.type} permanently deleted` });
      queryClient.invalidateQueries({ queryKey: ["trash-items"] });
      queryClient.invalidateQueries({ queryKey: ["trash-stats"] });
      setShowConfirmDialog(false);
    },
    onError: (error: any) => {
      const errorMsg = error?.message || "Failed to delete item";
      toast({ title: errorMsg, variant: "destructive" });
    },
  });

  const handleRecover = (item: TrashItem) => {
    setSelectedItem(item);
    setActionType("recover");
    setShowConfirmDialog(true);
  };

  // Bulk actions. The selection is read back through `items`, so a row hidden by
  // a filter can never be swept into a batch the user cannot see.
  const items = (trashData as any)?.items || [];
  const selectedItems: TrashItem[] = items.filter((item: TrashItem) => selectedKeys.has(keyOf(item)));
  const allSelected = items.length > 0 && selectedItems.length === items.length;
  const rowBusy = recoverMutation.isPending || deleteMutation.isPending;

  const toggleOne = (item: TrashItem) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      const key = keyOf(item);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedKeys(allSelected ? new Set() : new Set(items.map((item: TrashItem) => keyOf(item))));
  };

  const handleBulkAction = (action: "recover" | "delete") => {
    setBulkAction(action);
    setShowBulkDialog(true);
  };

  const bulkMutation = useMutation({
    mutationFn: async (vars: { action: "recover" | "delete"; items: TrashItem[] }) => {
      const response = await api.post("/api/trash/bulk", {
        action: vars.action,
        items: vars.items.map((item) => ({ type: item.type, id: item.id })),
      });
      return response.data as BulkResult;
    },
    onSuccess: (result) => {
      const verb = result.action === "recover" ? "recovered" : "permanently deleted";
      if (result.failed.length === 0) {
        toast({ title: `${result.succeeded} item${result.succeeded === 1 ? "" : "s"} ${verb}` });
      } else {
        // Partial success is a normal outcome here — a BOM still linked to a
        // session is refused while the rest of the batch goes through — so name
        // what was skipped instead of reporting a flat failure.
        // The shadcn toaster has only `default` and `destructive` variants — no
        // `warning` — so the partial-success case rides the default look and
        // relies on the description to say what was skipped.
        toast({
          title: `${result.succeeded} ${verb}, ${result.failed.length} skipped`,
          description: result.failed
            .map((f) => `${f.type} #${f.id}: ${f.reason}`)
            .join("\n"),
          duration: 12000,
        });
      }
      setSelectedKeys(new Set());
      setShowBulkDialog(false);
      queryClient.invalidateQueries({ queryKey: ["trash-items"] });
      queryClient.invalidateQueries({ queryKey: ["trash-stats"] });
    },
    onError: (error: any) => {
      toast({ title: error?.message || "Failed to process the batch", variant: "destructive" });
    },
  });

  const handleConfirmBulk = () => {
    if (!bulkAction || selectedItems.length === 0) return;
    if (bulkAction === "recover") {
      bulkMutation.mutate({ action: "recover", items: selectedItems });
      return;
    }
    setShowBulkDialog(false);
    setPendingDelete({ kind: "bulk", items: selectedItems });
  };

  const handlePermanentDelete = (item: TrashItem) => {
    setSelectedItem(item);
    setActionType("delete");
    setShowConfirmDialog(true);
  };

  const handleConfirmAction = () => {
    if (!selectedItem) return;

    if (actionType === "recover") {
      recoverMutation.mutate(selectedItem);
    } else if (actionType === "delete") {
      setShowConfirmDialog(false);
      setPendingDelete({ kind: "single", item: selectedItem });
    }
  };

  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "N/A";
    return new Date(dateStr).toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Trash Bin</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Manage deleted BOMs, items and sessions</p>
      </header>

      {/* Summary KPIs */}
      {stats && (
        <section className="flex flex-wrap gap-4" aria-label="Summary">
          <StatTile label="Total items" value={stats.totalCount || 0} />
          <StatTile label="BOMs" value={stats.bomCount || 0} />
          <StatTile label="BOM items" value={stats.itemCount || 0} />
          <StatTile label="Sessions" value={stats.sessionCount || 0} />
        </section>
      )}

      {/* Search / type / sort toolbar */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_180px_180px] sm:items-end">
        <div>
          <label htmlFor="trash-search" className="text-[13px] font-medium text-foreground/80">
            Search
          </label>
          <div className="relative mt-1.5">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              id="trash-search"
              type="search"
              placeholder="Search by name, part number, panel..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="h-11 pl-9"
            />
          </div>
        </div>
        <div>
          <label htmlFor="trash-type" className="text-[13px] font-medium text-foreground/80">
            Type
          </label>
          <Select value={itemType} onValueChange={setItemType}>
            <SelectTrigger id="trash-type" className="mt-1.5 h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Types</SelectItem>
              <SelectItem value="bom">BOMs</SelectItem>
              <SelectItem value="bom_item">BOM Items</SelectItem>
              <SelectItem value="session">Sessions</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <label htmlFor="trash-sort" className="text-[13px] font-medium text-foreground/80">
            Sort
          </label>
          <Select value={sortOrder} onValueChange={(val) => setSortOrder(val as "asc" | "desc")}>
            <SelectTrigger id="trash-sort" className="mt-1.5 h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="desc">Newest First</SelectItem>
              <SelectItem value="asc">Oldest First</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Deleted items card */}
      <section className="overflow-hidden rounded-xl border border-border bg-card" aria-label="Deleted items">
        {/* Bulk bar — always visible, buttons idle until something is ticked */}
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-[#F8FAFC] px-4 py-2.5 dark:bg-muted/30">
          <span className="mr-auto text-[13px] text-muted-foreground">
            <span className="font-semibold text-foreground">{selectedItems.length}</span> selected
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => handleBulkAction("recover")}
            disabled={selectedItems.length === 0 || bulkMutation.isPending}
          >
            <RotateCcw className="h-4 w-4" />
            Recover selected
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => handleBulkAction("delete")}
            disabled={selectedItems.length === 0 || bulkMutation.isPending}
          >
            <Trash2 className="h-4 w-4" />
            Delete selected
          </Button>
          {selectedItems.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setSelectedKeys(new Set())} disabled={bulkMutation.isPending}>
              Clear
            </Button>
          )}
        </div>

        {isLoadingItems ? (
          <div className="py-10 text-center text-sm text-muted-foreground">Loading trash items...</div>
        ) : itemsError ? (
          <div className="p-8">
            <p className="text-center text-sm text-destructive">Error loading trash items. Please try again.</p>
            <details className="mt-4 rounded border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
              <summary className="cursor-pointer font-semibold">Error details</summary>
              <pre className="mt-2 max-h-32 overflow-auto">
                {JSON.stringify(
                  {
                    error: itemsError?.message || itemsError,
                    status: (itemsError as any)?.status,
                    response: (itemsError as any)?.response,
                  },
                  null,
                  2
                )}
              </pre>
            </details>
          </div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-sm text-muted-foreground">Your trash bin is empty</div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow className="border-border hover:bg-transparent">
                    <TableHead className="w-12">
                      <Checkbox
                        checked={allSelected ? true : selectedItems.length > 0 ? "indeterminate" : false}
                        onCheckedChange={toggleAll}
                        disabled={bulkMutation.isPending}
                        aria-label="Select all trash items"
                      />
                    </TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Deleted</TableHead>
                    <TableHead>Deleted by</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item: TrashItem) => (
                    <TableRow key={keyOf(item)}>
                      <TableCell className="w-12">
                        <Checkbox
                          checked={selectedKeys.has(keyOf(item))}
                          onCheckedChange={() => toggleOne(item)}
                          disabled={bulkMutation.isPending}
                          aria-label={`Select ${item.name}`}
                        />
                      </TableCell>
                      <TableCell className="max-w-[420px] text-sm font-medium text-foreground">
                        <span className="block break-words">{item.name}</span>
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="uppercase">
                          {item.type.replace("_", " ")}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-[13px] text-muted-foreground">
                        {formatDate(item.deletedAt)}
                      </TableCell>
                      <TableCell className="text-sm">{item.deletedBy || "System"}</TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleRecover(item)}
                            disabled={rowBusy}
                          >
                            <RotateCcw className="h-4 w-4" />
                            Recover
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => handlePermanentDelete(item)}
                            disabled={rowBusy}
                            aria-label={`Delete ${item.name} permanently`}
                          >
                            <Trash2 className="h-4 w-4" />
                            Delete
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Mobile cards */}
            <div className="md:hidden">
              {items.map((item: TrashItem) => (
                <div key={keyOf(item)} className="space-y-3 border-b border-border p-4 last:border-b-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        checked={selectedKeys.has(keyOf(item))}
                        onCheckedChange={() => toggleOne(item)}
                        disabled={bulkMutation.isPending}
                        aria-label={`Select ${item.name}`}
                      />
                      <div className="break-words text-sm font-medium text-foreground">{item.name}</div>
                    </div>
                    <Badge variant="secondary" className="uppercase">
                      {item.type.replace("_", " ")}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Deleted
                      </div>
                      <div className="mt-0.5 text-[13px] text-foreground">{formatDate(item.deletedAt)}</div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Deleted by
                      </div>
                      <div className="mt-0.5 text-[13px] text-foreground">{item.deletedBy || "System"}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => handleRecover(item)} disabled={rowBusy}>
                      <RotateCcw className="h-4 w-4" />
                      Recover
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => handlePermanentDelete(item)} disabled={rowBusy}>
                      <Trash2 className="h-4 w-4" />
                      Delete
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Card footer */}
        <div className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-6">
          Items are permanently deleted after 30 days.
        </div>
      </section>

      {/* Confirmation Dialog */}
      <AlertDialog open={showConfirmDialog} onOpenChange={setShowConfirmDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-yellow-600" />
              Confirm Action
            </AlertDialogTitle>
            <AlertDialogDescription>
              {actionType === "recover"
                ? `Are you sure you want to recover this ${selectedItem?.type}? It will be restored to your active items.`
                : `Are you sure you want to permanently delete this ${selectedItem?.type}? This action cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-4 p-3 bg-muted rounded text-sm">
            <strong>Item:</strong> {selectedItem?.name}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmAction}
              disabled={
                recoverMutation.isPending || deleteMutation.isPending
              }
              className={
                actionType === "delete"
                  ? "bg-red-600 hover:bg-red-700"
                  : undefined
              }
            >
              {actionType === "recover" ? "Recover" : "Permanently Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* Bulk Confirmation Dialog */}
      <AlertDialog open={showBulkDialog} onOpenChange={setShowBulkDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-yellow-600" />
              Confirm Action
            </AlertDialogTitle>
            <AlertDialogDescription>
              {bulkAction === "recover"
                ? `Recover ${selectedItems.length} item${selectedItems.length === 1 ? "" : "s"}? They will be restored to your active items.`
                : `Permanently delete ${selectedItems.length} item${selectedItems.length === 1 ? "" : "s"}? This action cannot be undone. BOMs still linked to a session will be skipped.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="mt-4 p-3 bg-muted rounded text-sm max-h-40 overflow-auto">
            {selectedItems.map((item) => (
              <div key={keyOf(item)}>
                <strong>{item.type.replace("_", " ")}</strong>: {item.name}
              </div>
            ))}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmBulk}
              disabled={bulkMutation.isPending}
              className={
                bulkAction === "delete" ? "bg-red-600 hover:bg-red-700" : undefined
              }
            >
              {bulkAction === "recover" ? "Recover" : "Permanently Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Permanent delete needs the user's own password (server-enforced step-up). */}
      <PasswordConfirmModal
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Confirm permanent delete"
        description={
          pendingDelete?.kind === "bulk"
            ? `Permanently delete ${pendingDelete.items.length} selected item${
                pendingDelete.items.length === 1 ? "" : "s"
              }? This cannot be undone. BOMs still linked to a session will be skipped.`
            : "This permanently deletes the item. This action cannot be undone."
        }
        confirmLabel="Permanently Delete"
        destructive
        onConfirmed={() => {
          if (!pendingDelete) return;
          if (pendingDelete.kind === "single") {
            deleteMutation.mutate(pendingDelete.item);
          } else {
            bulkMutation.mutate({ action: "delete", items: pendingDelete.items });
          }
        }}
      />
    </div>
  );
}

function StatTile({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="min-w-0 flex-1 basis-[190px] rounded-xl border border-border bg-card px-5 py-4">
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-1.5 font-mono text-[clamp(26px,3.4vw,32px)] font-medium leading-[1.1] tracking-tight text-foreground">
        {value}
      </div>
    </div>
  );
}
