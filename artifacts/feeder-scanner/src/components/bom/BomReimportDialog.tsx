import { useRef, useState } from "react";
import { AlertCircle, Check, FileSpreadsheet, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { PasswordConfirmModal } from "@/components/PasswordConfirmModal";
import { useToast } from "@/hooks/use-toast";

/**
 * Re-import a BOM's line items from an updated file (Feature 1).
 *
 * Two steps, and the database is only ever written on the second one: the preview request is
 * read-only by construction on the server, so backing out of the dialog — at any point — leaves the
 * BOM exactly as it was.
 *
 * The confirm is destructive and irreversible: the current line items are deleted, not moved to
 * Trash. The preview says so in as many words rather than relying on the user to infer it.
 */

interface FieldChange {
  field: string;
  from: string;
  to: string;
}

interface Preview {
  preview: true;
  bomName: string;
  currentRevision: number;
  nextRevision: number;
  oldCount: number;
  newCount: number;
  added: Array<{ srNo: string; feederNumber: string }>;
  removed: Array<{ srNo: string; feederNumber: string }>;
  changed: Array<{ key: string; feederNumber: string; srNo: string | null; fields: FieldChange[] }>;
  unchanged: number;
  duplicateFeeders: { old: string[]; new: string[] };
  srNoGenerated: number;
  srNoDuplicates: string[];
  ignoredTrailing: string[];
  orphanedHistory: { total: number; feeders: string[] };
  warnedSessions: Array<{ id: string; status: string; model: string }>;
  irreversibleNote: string;
}

/** Human labels for the diff's field keys — the raw camelCase keys are not shop-floor language. */
const FIELD_LABELS: Record<string, string> = {
  srNo: "Sr No",
  feederNumber: "Feeder",
  internalPartNumber: "Internal P/N",
  quantity: "Qty",
  referenceLocation: "Reference",
  description: "Description",
  values: "Values",
  packageDescription: "Package",
  remarks: "Remarks",
};

function fieldLabel(field: string): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  const mpn = /^mpn(\d)$/.exec(field);
  if (mpn) return `MPN ${mpn[1]}`;
  const make = /^make(\d)$/.exec(field);
  if (make) return `Make ${make[1]}`;
  return field;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // readAsDataURL gives "data:<mime>;base64,<payload>" — the server wants only the payload.
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma === -1 ? result : result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsDataURL(file);
  });
}

function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsText(file);
  });
}

export function BomReimportDialog({
  bomId,
  bomName,
  open,
  onOpenChange,
  onSuccess,
}: {
  bomId: number;
  bomName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}) {
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [body, setBody] = useState<Record<string, unknown> | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  // A 409 means the BOM is in use, which is a different problem from an unreadable file and needs a
  // different sentence — "that file cannot be used" would send the user off fixing the wrong thing.
  const [blockedReason, setBlockedReason] = useState<string | null>(null);
  // Kept separate from `parseError` so a failed confirm cannot be mistaken for a bad file, and so
  // the server's own message stays on screen instead of scrolling away in a toast.
  const [commitError, setCommitError] = useState<string | null>(null);
  const [isReading, setIsReading] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const reset = () => {
    setFileName("");
    setBody(null);
    setPreview(null);
    setParseError(null);
    setBlockedReason(null);
    setCommitError(null);
    setIsReading(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleClose = (next: boolean) => {
    // Closing at any point discards the staged file: nothing has been written, so there is nothing
    // to roll back and no reason to keep the preview around.
    if (!next) reset();
    onOpenChange(next);
  };

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    reset();
    setFileName(file.name);
    setIsReading(true);

    try {
      // The server parses .xlsx with ExcelJS; a CSV is sent as text because those bytes are not a
      // workbook and would be refused as one.
      const payload: Record<string, unknown> =
        file.name.toLowerCase().endsWith(".csv")
          ? { csv: await readAsText(file) }
          : { fileName: file.name, fileBase64: await readAsBase64(file) };

      const res = await fetch(`/api/bom/${bomId}/reimport`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...payload, preview: true }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        // 409 is the in-use guard: the file is fine, the BOM is not available to replace.
        if (res.status === 409) {
          setBlockedReason(data?.error ?? "This BOM is currently in use.");
          return;
        }
        setParseError(data?.error ?? "The file could not be read.");
        return;
      }

      setBody(payload);
      setPreview(data as Preview);
    } catch (error) {
      setParseError(error instanceof Error ? error.message : "The file could not be read.");
    } finally {
      setIsReading(false);
    }
  };

  const commit = async () => {
    if (!body) return;
    setCommitError(null);
    try {
      const res = await fetch(`/api/bom/${bomId}/reimport`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...body, preview: false }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        // The server's own words, with its status — "the file has invalid rows" plus the first few
        // row errors is actionable, and a bare "Re-import failed" is not.
        const detail = Array.isArray(data?.errors) ? ` ${data.errors.slice(0, 3).join("; ")}` : "";
        throw new Error(
          `${res.status} ${data?.error ?? "Re-import failed"}${detail}`
        );
      }

      toast({
        title: "BOM replaced",
        description: `${bomName} is now revision ${data.revisionNumber} with ${data.imported} item${data.imported === 1 ? "" : "s"}.`,
      });
      reset();
      onOpenChange(false);
      onSuccess();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      setCommitError(message);
      toast({
        title: "Re-import failed",
        description: message,
        variant: "destructive",
      });
    }
  };

  const warnings: string[] = [];
  if (preview) {
    const dupes = [...preview.duplicateFeeders.new, ...preview.duplicateFeeders.old];
    if (dupes.length > 0) warnings.push(`Duplicate feeder numbers: ${dupes.join(", ")}`);
    if (preview.srNoDuplicates.length > 0) {
      warnings.push(`Duplicate Sr No in the file: ${preview.srNoDuplicates.join(", ")} — renumber to fix`);
    }
    if (preview.srNoGenerated > 0) {
      warnings.push(`${preview.srNoGenerated} row${preview.srNoGenerated === 1 ? "" : "s"} had no Sr No — generated in file order`);
    }
    const ignored = preview.ignoredTrailing ?? [];
    if (ignored.length > 0) {
      warnings.push(
        `Ignored ${ignored.length} trailing non-BOM row${ignored.length === 1 ? "" : "s"}: ` +
          `${ignored.join(", ")}. Nothing below the last feeder row is imported.`
      );
    }
    const warned = preview.warnedSessions ?? [];
    if (warned.length > 0) {
      warnings.push(
        `${warned.length} finished session${warned.length === 1 ? "" : "s"} still report against the live BOM: ` +
          `${warned.map((s) => `${s.id} (${s.status})`).join(", ")}. Their report will change with this replace.`
      );
    }
    if (preview.orphanedHistory.total > 0) {
      warnings.push(
        `Existing scan history references ${preview.orphanedHistory.total} feeder${preview.orphanedHistory.total === 1 ? "" : "s"} not in this file: ` +
          `${preview.orphanedHistory.feeders.slice(0, 8).join(", ")}${preview.orphanedHistory.feeders.length > 8 ? "…" : ""}. ` +
          `Those records are kept as they are.`
      );
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={handleClose}>
        <DialogContent className="max-h-[88vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileSpreadsheet className="h-5 w-5" /> Re-import BOM
            </DialogTitle>
            <DialogDescription>
              Replace the line items of <span className="font-semibold">{bomName}</span> with an
              updated file. The BOM's name, project and created date are kept.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-5">
            <div
              className="cursor-pointer rounded-lg border-2 border-dashed border-border p-6 text-center transition hover:border-primary hover:bg-accent"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
              <div className="font-semibold text-foreground">
                {fileName || "Click to select the updated BOM file"}
              </div>
              <div className="text-sm text-muted-foreground">.xlsx or .csv</div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.csv"
                className="hidden"
                onChange={handleFile}
              />
            </div>

            {isReading && <div className="text-sm text-muted-foreground">Reading the file…</div>}

            {blockedReason && (
              <div className="flex gap-2 rounded-lg border border-[#FEE4E2] dark:border-[#FEE4E2]/20 bg-[#FEE4E2] dark:bg-[#FEE4E2]/10 p-4">
                <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-destructive" />
                <div>
                  <div className="font-semibold text-[#B42318] dark:text-[#F7716B]">This BOM is in use — cannot re-import</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">{blockedReason}</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">Nothing has been changed.</div>
                </div>
              </div>
            )}

            {parseError && (
              <div className="flex gap-2 rounded-lg border border-[#FEE4E2] dark:border-[#FEE4E2]/20 bg-[#FEE4E2] dark:bg-[#FEE4E2]/10 p-4">
                <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-destructive" />
                <div>
                  <div className="font-semibold text-[#B42318] dark:text-[#F7716B]">That file cannot be used</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">{parseError}</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">Nothing has been changed.</div>
                </div>
              </div>
            )}

            {preview && (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {[
                    { label: "Rows now", value: preview.oldCount },
                    { label: "Rows in file", value: preview.newCount },
                    { label: "Added", value: preview.added.length },
                    { label: "Removed", value: preview.removed.length },
                  ].map((stat) => (
                    <div key={stat.label} className="rounded-lg border border-border p-3 text-center">
                      <div className="text-2xl font-bold text-primary">{stat.value}</div>
                      <div className="text-xs uppercase tracking-wide text-muted-foreground">{stat.label}</div>
                    </div>
                  ))}
                </div>

                <div className="text-sm text-foreground">
                  {preview.unchanged} unchanged · {preview.changed.length} changed · revision{" "}
                  {preview.currentRevision} → <span className="font-semibold">{preview.nextRevision}</span>
                </div>

                {warnings.length > 0 && (
                  <div className="space-y-2">
                    {warnings.map((warning) => (
                      <div key={warning} className="flex gap-2 rounded-lg border border-[#FFF4E5] dark:border-[#FFF4E5]/20 bg-[#FFF4E5] dark:bg-[#FFF4E5]/10 p-3">
                        <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-[#B8860B] dark:text-[#F1B25B]" />
                        <div className="text-sm text-[#B8860B] dark:text-[#F1B25B]">{warning}</div>
                      </div>
                    ))}
                  </div>
                )}

                {preview.changed.length > 0 && (
                  <div>
                    <div className="mb-2 font-semibold text-foreground">Changed rows</div>
                    <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border border-border p-2">
                      {preview.changed.map((row) => (
                        <div key={row.key} className="rounded-md bg-muted/50 p-3">
                          <div className="mb-1 font-mono text-xs font-semibold text-foreground">
                            {row.feederNumber || row.srNo || row.key}
                          </div>
                          <table className="w-full text-xs">
                            <tbody>
                              {row.fields.map((change) => (
                                <tr key={change.field}>
                                  <td className="w-28 py-0.5 pr-2 align-top font-medium text-muted-foreground">
                                    {fieldLabel(change.field)}
                                  </td>
                                  <td className="py-0.5 pr-2 align-top text-destructive line-through">
                                    {change.from || "—"}
                                  </td>
                                  <td className="py-0.5 align-top font-semibold text-success">
                                    {change.to || "—"}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {preview.added.length > 0 && (
                  <div>
                    <div className="mb-1 font-semibold text-foreground">Added</div>
                    <div className="font-mono text-xs text-success">
                      {preview.added.map((row) => row.feederNumber).filter(Boolean).join(", ")}
                    </div>
                  </div>
                )}

                {preview.removed.length > 0 && (
                  <div>
                    <div className="mb-1 font-semibold text-foreground">Removed</div>
                    <div className="font-mono text-xs text-[#B42318] dark:text-[#F7716B]">
                      {preview.removed.map((row) => row.feederNumber).filter(Boolean).join(", ")}
                    </div>
                  </div>
                )}

                <div className="flex gap-2 rounded-lg border border-[#FEE4E2] dark:border-[#FEE4E2]/20 bg-[#FEE4E2] dark:bg-[#FEE4E2]/10 p-3">
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-destructive" />
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">{preview.irreversibleNote}</div>
                </div>
              </>
            )}

            {commitError && (
              <div className="flex gap-2 rounded-lg border border-[#FEE4E2] dark:border-[#FEE4E2]/20 bg-[#FEE4E2] dark:bg-[#FEE4E2]/10 p-4">
                <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-destructive" />
                <div>
                  <div className="font-semibold text-[#B42318] dark:text-[#F7716B]">The replace did not go through</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">{commitError}</div>
                  <div className="text-sm text-[#B42318] dark:text-[#F7716B]">
                    This BOM is unchanged. Fix the file and try again.
                  </div>
                </div>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <Button variant="outline" onClick={() => handleClose(false)}>
                Cancel
              </Button>
              <Button
                className="bg-primary text-white hover:bg-sky-800"
                disabled={!preview}
                onClick={() => setConfirmOpen(true)}
              >
                <Check className="mr-2 h-4 w-4" />
                Replace items
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <PasswordConfirmModal
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Replace this BOM's items?"
        description={
          <>
            This deletes the current {preview?.oldCount ?? 0} line item
            {preview?.oldCount === 1 ? "" : "s"} of{" "}
            <span className="font-semibold">{bomName}</span> and replaces them with{" "}
            {preview?.newCount ?? 0}. This cannot be undone. Enter your password to confirm.
          </>
        }
        confirmLabel="Replace items"
        onConfirmed={commit}
      />
    </>
  );
}
