import { useEffect, useState, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import Papa from "papaparse";
import { Upload, Download, Check, AlertCircle } from "lucide-react";
import { PasswordConfirmModal } from "@/components/PasswordConfirmModal";

function readCell(row: Record<string, unknown>, aliases: string[]): string {
  const normalizedAliases = aliases.map((alias) => alias.toLowerCase().replace(/[^a-z0-9]/g, ""));

  for (const key of Object.keys(row)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!normalizedAliases.includes(normalizedKey)) continue;

    const value = row[key];
    return value == null ? "" : String(value).trim();
  }

  return "";
}

function getMissingRequiredFields(row: Record<string, unknown>) {
  const missingFields: string[] = [];

  if (!readCell(row, ["Feeder Number", "Feeder", "Feeder #", "Feeder No", "Feeder No."])) {
    missingFields.push("Feeder Number");
  }

  return missingFields;
}

export function BomImportWizard({ onSuccess }: { onSuccess: (bomId?: number) => void }) {
  const { toast } = useToast();
  const [step, setStep] = useState(1);
  const [bomData, setBomData] = useState({
    name: "",
    version: "",
    product: "",
    customer: "",
    cavityCount: "1",
    description: "",
    // Which line and machine this BOM runs on. Both optional — every BOM that predates
    // this has neither, and an untagged one falls back to choosing them by hand at
    // changeover — but tagging it here is what makes the changeover offer only the right
    // machines and programs.
    lineId: "",
    machineId: "",
  });
  const [lines, setLines] = useState<{ id: number; name: string; machines: { id: number; value: string }[] }[]>([]);

  // The line → machine roster, so the Machine picker can narrow to the chosen line. The
  // server enforces the same pairing on save, so this is convenience, not the guarantee.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/lines", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as { lines?: typeof lines };
        if (active) setLines(Array.isArray(data.lines) ? data.lines : []);
      } catch {
        // Leave empty — both fields stay optional and the BOM still saves.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const machinesForLine = (() => {
    const line = lines.find((l) => String(l.id) === bomData.lineId);
    return line ? line.machines : [];
  })();
  const [csvData, setCsvData] = useState<any[]>([]);
  // Kept so a CSV is imported by the server's parser — the same one re-import uses — instead of a
  // second, drifting client-side column mapping.
  const [csvText, setCsvText] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  // A .xlsx cannot be parsed in the browser without another dependency, so it is sent to the
  // server as base64 and parsed there with the SAME parser the re-import path uses. When this is
  // set the client-side preview is empty by design — see the note in step 3.
  const [serverFile, setServerFile] = useState<{ fileName: string; fileBase64: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const hasSource = csvData.length > 0 || serverFile !== null;
  const previewRows = csvData;
  const validationIssues = csvData
    .map((row, index) => ({
      rowNumber: index + 1,
      missingFields: getMissingRequiredFields(row),
    }))
    .filter((entry) => entry.missingFields.length > 0);

  const handleBomDataChange = (field: string, value: string) => {
    setBomData(prev => ({ ...prev, [field]: value }));
  };

  const canProceedStep1 = bomData.name.trim() && bomData.version.trim() && Number.isInteger(Number(bomData.cavityCount)) && Number(bomData.cavityCount) >= 1;

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);

    if (!file.name.toLowerCase().endsWith(".csv")) {
      // .xlsx: hand the bytes to the server, which parses them with the same reader re-import uses.
      setCsvData([]);
      setCsvText(null);
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const comma = result.indexOf(",");
        setServerFile({ fileName: file.name, fileBase64: comma === -1 ? result : result.slice(comma + 1) });
        toast({ title: "Workbook loaded", description: `${file.name} will be parsed when you import.` });
      };
      reader.onerror = () => toast({ title: "Error", description: "Could not read that file", variant: "destructive" });
      reader.readAsDataURL(file);
      return;
    }

    setServerFile(null);
    void file
      .text()
      .then((text) => {
        setCsvText(text);
        const results = Papa.parse<Record<string, unknown>>(text, { header: true, skipEmptyLines: true });
        if (results.data.length === 0) {
          toast({ title: "Error", description: "CSV file is empty", variant: "destructive" });
          return;
        }
        setCsvData(results.data);
        toast({ title: "Success", description: `Loaded ${results.data.length} items from CSV` });
      })
      .catch(() => {
        toast({ title: "Error", description: "Could not read that file", variant: "destructive" });
      });
  };

  const downloadTemplate = () => {
    const headers = [
      "SR NO",
      "Feeder Number",
      "UCAL Internal Part Number",
      "Required Qty",
      "Ref Location",
      "Description",
      "Values",
      "Package",
      "Make 1",
      "MPN 1",
      "Make 2",
      "MPN 2",
      "Make 3",
      "MPN 3",
      "Make 4",
      "MPN 4",
      "Make 5",
      "MPN 5",
      "Make 6",
      "MPN 6",
      "Make 7",
      "MPN 7",
      "Make 8",
      "MPN 8",
      "Remarks",
    ];
    const sampleRows = [
      [
        "1",
        "1",
        "INT-001",
        "1",
        "R1",
        "10k Resistor",
        "10kΩ",
        "0402",
        "Kemet",
        "R0402100K",
        "Yageo",
        "RC0402FR-0710KL",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "Standard value",
      ],
      [
        "2",
        "2",
        "INT-002",
        "2",
        "U1",
        "Microcontroller",
        "",
        "SO-8",
        "Atmel",
        "ATtiny85-20PU",
        "Microchip",
        "ATTINY85-20PU",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "Primary source",
      ],
    ];

    const csv = [headers, ...sampleRows].map(row => row.map(cell => `"${cell}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "BOM_Import_Template.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  // Validate up front, then require password confirmation before importing.
  const requestImport = () => {
    if (!bomData.name.trim() || !bomData.version.trim() || !hasSource) {
      toast({ title: "Error", description: "Please complete all fields and upload a file", variant: "destructive" });
      return;
    }
    setConfirmOpen(true);
  };

  const handleImport = async () => {
    if (!bomData.name.trim() || !bomData.version.trim() || !hasSource) {
      toast({ title: "Error", description: "Please complete all fields and upload a file", variant: "destructive" });
      return;
    }

    setIsImporting(true);
    // The header and the items go up in two requests; remember the id so a
    // failed item import can clean up the header it already created.
    let createdBomId: number | null = null;
    try {
      // Create BOM
      const bomResponse = await fetch("/api/bom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: bomData.name.trim(),
          version: bomData.version.trim(),
          product: bomData.product || null,
          customer: bomData.customer || null,
          cavityCount: Number(bomData.cavityCount),
          description: bomData.description || null,
          lineId: bomData.lineId ? Number(bomData.lineId) : null,
          machineId: bomData.machineId ? Number(bomData.machineId) : null,
        }),
      });

      if (!bomResponse.ok) throw new Error("Failed to create BOM");
      const createdBom = await bomResponse.json();
      createdBomId = createdBom.id;

      // The server parses the raw CSV/workbook with the same reader re-import uses, so the column
      // mapping (RDEPL internal P/N, repeated vendor "Part No." columns) lives in ONE place.
      const itemsResponse = await fetch(`/api/bom/${createdBom.id}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(serverFile ?? { csv: csvText ?? "" }),
      });

      if (!itemsResponse.ok) {
        let message = "Failed to import items";
        try {
          const body = await itemsResponse.json();
          // `message` carries the specific reason ("Request body is too large");
          // `error` is the short code.
          message = body?.message || body?.error || message;
        } catch {
          // Ignore JSON parse errors and keep fallback message.
        }
        throw new Error(message);
      }
      const importResult = await itemsResponse.json();

      const srNotes: string[] = [];
      if (importResult.srNoGenerated > 0) srNotes.push(`${importResult.srNoGenerated} Sr No generated`);
      if (Array.isArray(importResult.srNoDuplicates) && importResult.srNoDuplicates.length > 0) {
        srNotes.push(`duplicate Sr No: ${importResult.srNoDuplicates.join(", ")}`);
      }
      toast({
        title: "Success",
        description:
          `BOM "${bomData.name}" imported with ${importResult.imported} items` +
          (importResult.errors.length > 0 ? ` (${importResult.errors.length} skipped)` : "") +
          (srNotes.length > 0 ? ` — ${srNotes.join("; ")}` : ""),
      });
      onSuccess(createdBom.id);
    } catch (error) {
      // The header is created before the items, so a failed item import used to
      // leave an empty BOM behind. Move it to Trash; if that fails too, name it
      // so it can be removed by hand.
      let orphanNote = "";
      if (createdBomId !== null) {
        const cleaned = await fetch(`/api/bom/${createdBomId}`, { method: "DELETE" })
          .then((r) => r.ok)
          .catch(() => false);
        orphanNote = cleaned
          ? " The empty BOM it created was moved to Trash."
          : ` An empty BOM was created — delete BOM #${createdBomId} from the list.`;
      }
      const message = error instanceof Error ? error.message : "Unknown error";
      toast({ title: "Error", description: `Import failed: ${message}${orphanNote}`, variant: "destructive" });
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="bg-card rounded-lg border border-border p-8">
      {/* Step Indicator */}
      <div className="flex gap-8 mb-8">
        {[1, 2, 3].map(s => (
          <div key={s} className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-full flex items-center justify-center font-bold ${
                s === step
                  ? "bg-primary text-white"
                  : s < step
                  ? "bg-success/100 text-white"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {s < step ? <Check className="w-5 h-5" /> : s}
            </div>
            <div>
              <div className="font-semibold text-primary">
                {s === 1 ? "BOM Details" : s === 2 ? "Upload CSV" : "Review & Import"}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* STEP 1: BOM DETAILS */}
      {step === 1 && (
        <div className="space-y-6">
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              BOM Name *
            </label>
            <Input
              placeholder="e.g., SMT Assembly Rev 1"
              value={bomData.name}
              onChange={(e) => handleBomDataChange("name", e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Version *
            </label>
            <Input
              placeholder="e.g., v1.0"
              value={bomData.version}
              onChange={(e) => handleBomDataChange("version", e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Product
            </label>
            <Input
              placeholder="Product name (optional)"
              value={bomData.product}
              onChange={(e) => handleBomDataChange("product", e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Customer
            </label>
            <Input
              placeholder="Customer name (optional)"
              value={bomData.customer}
              onChange={(e) => handleBomDataChange("customer", e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Cavity Count *
            </label>
            <Input
              type="number"
              min={1}
              step={1}
              placeholder="e.g., 1"
              value={bomData.cavityCount}
              onChange={(e) => handleBomDataChange("cavityCount", e.target.value)}
            />
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Line Number
            </label>
            <select
              className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
              value={bomData.lineId}
              onChange={(e) => {
                // Changing the line clears the machine: it belonged to the old line.
                handleBomDataChange("lineId", e.target.value);
                handleBomDataChange("machineId", "");
              }}
            >
              <option value="">— not assigned —</option>
              {lines.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Machine
            </label>
            <select
              className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
              value={bomData.machineId}
              onChange={(e) => handleBomDataChange("machineId", e.target.value)}
              disabled={!bomData.lineId || machinesForLine.length === 0}
            >
              <option value="">
                {!bomData.lineId
                  ? "Pick a line first"
                  : machinesForLine.length === 0
                    ? "No machines on this line"
                    : "— not assigned —"}
              </option>
              {machinesForLine.map((m) => (
                <option key={m.id} value={m.id}>{m.value}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-semibold text-foreground mb-2">
              Description
            </label>
            <Input
              placeholder="Brief description (optional)"
              value={bomData.description}
              onChange={(e) => handleBomDataChange("description", e.target.value)}
            />
          </div>

          <div className="flex gap-3 justify-end pt-4">
            <Button variant="outline" className="font-semibold px-5 py-2.5">Cancel</Button>
            <Button
              className="bg-card text-primary border-primary border-2 hover:bg-muted/50 font-semibold shadow-md hover:shadow-lg transition-all duration-200 px-5 py-2.5"
              onClick={() => setStep(2)}
              disabled={!canProceedStep1}
            >
              Next: Upload CSV
            </Button>
          </div>
        </div>
      )}

      {/* STEP 2: UPLOAD CSV */}
      {step === 2 && (
        <div className="space-y-6">
          <div className="bg-accent border border-border rounded-lg p-4">
            <div className="flex gap-2 mb-2">
              <AlertCircle className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-accent-foreground">CSV Format Guide</div>
                <div className="text-sm text-accent-foreground">
                  Required column: Feeder Number. All other columns (including MPN 1) are optional.
                  A workbook (.xlsx) is parsed on the server; a CSV is previewed here first.
                </div>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={downloadTemplate}
              className="mt-2 bg-card text-primary border-primary border-2 hover:bg-muted/50"
            >
              <Download className="w-4 h-4 mr-2" /> Download Template
            </Button>
          </div>

          {/* File Upload */}
          <div
            className="border-2 border-dashed border-border rounded-lg p-8 text-center cursor-pointer hover:border-primary hover:bg-accent transition"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload className="w-12 h-12 text-muted-foreground mx-auto mb-3" />
            <div className="font-semibold text-foreground">Click to select or drag & drop</div>
            <div className="text-sm text-muted-foreground">.xlsx or .csv</div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.csv"
              onChange={handleFileUpload}
              className="hidden"
            />
          </div>

          {fileName && (
            <div className="bg-success/10 border border-success/30 p-3 rounded-lg">
              <div className="font-semibold text-success">✓ File uploaded: {fileName}</div>
              <div className="text-sm text-success">
                {serverFile ? "Workbook ready — parsed on the server" : `${csvData.length} items ready`}
              </div>
            </div>
          )}

          {/* CSV Preview */}
          {csvData.length > 0 && (
            <div>
              <div className="font-semibold text-foreground mb-3">Preview</div>
              <div className="overflow-x-auto border border-border rounded-lg">
                <table className="w-full text-sm">
                  <thead className="bg-muted">
                    <tr>
                      {Object.keys(csvData[0]).map(key => (
                        <th key={key} className="px-3 py-2 text-left font-semibold text-foreground">
                          {key}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {csvData.map((row, idx) => (
                      <tr key={idx} className={idx % 2 === 0 ? "bg-card" : "bg-muted/50"}>
                        {Object.values(row).map((val, i) => (
                          <td key={i} className="px-3 py-2 text-foreground">
                            {String(val).substring(0, 50)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="flex gap-3 justify-end pt-4">
            <Button variant="outline" onClick={() => setStep(1)} className="font-semibold px-5 py-2.5">
              Back
            </Button>
            <Button
              className="bg-card text-primary border-primary border-2 hover:bg-muted/50 font-semibold shadow-md hover:shadow-lg transition-all duration-200 px-5 py-2.5"
              onClick={() => setStep(3)}
              disabled={!hasSource}
            >
              Next: Review & Import
            </Button>
          </div>
        </div>
      )}

      {/* STEP 3: REVIEW & IMPORT */}
      {step === 3 && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="text-sm font-semibold text-muted-foreground">BOM Name</div>
              <div className="text-lg font-bold text-primary">{bomData.name}</div>
            </div>
            <div>
              <div className="text-sm font-semibold text-muted-foreground">Version</div>
              <div className="text-lg font-bold text-primary">{bomData.version}</div>
            </div>
            <div>
              <div className="text-sm font-semibold text-muted-foreground">Product</div>
              <div className="text-lg font-bold text-primary">{bomData.product || "—"}</div>
            </div>
            <div>
              <div className="text-sm font-semibold text-muted-foreground">Customer</div>
              <div className="text-lg font-bold text-primary">{bomData.customer || "—"}</div>
            </div>
          </div>

          <div className="border-t pt-4">
            <div className="font-semibold text-foreground mb-2">Components Summary</div>
            {serverFile ? (
              <div className="bg-accent border border-border rounded-lg p-4">
                <div className="font-semibold text-accent-foreground">{serverFile.fileName}</div>
                <div className="text-sm text-accent-foreground">
                  Parsed on the server when you import. The row count, any skipped rows, and whether
                  Sr Nos had to be generated are reported straight afterwards.
                </div>
              </div>
            ) : (
              <div className="bg-accent border border-border rounded-lg p-4">
                <div className="text-2xl font-bold text-primary mb-1">{csvData.length}</div>
                <div className="text-sm text-muted-foreground">Components will be imported</div>
              </div>
            )}
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            {csvData.length > 0 && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-foreground">Preview Window 1: Raw CSV</div>
                  <div className="text-xs text-muted-foreground">First 5 rows</div>
                </div>
                <div className="overflow-x-auto border border-border rounded-lg bg-card">
                  <table className="w-full text-sm">
                    <thead className="bg-muted">
                      <tr>
                        {Object.keys(csvData[0]).map((key) => (
                          <th key={key} className="px-3 py-2 text-left font-semibold text-foreground whitespace-nowrap">
                            {key}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewRows.map((row, idx) => (
                        <tr key={idx} className={idx % 2 === 0 ? "bg-card" : "bg-muted/50"}>
                          {Object.values(row).map((val, i) => (
                            <td key={i} className="px-3 py-2 text-foreground whitespace-nowrap">
                              {String(val).substring(0, 50)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="font-semibold text-foreground">Preview Window 2: Validation Check</div>
                <div className="text-xs text-muted-foreground">
                  {validationIssues.length} issue{validationIssues.length === 1 ? "" : "s"}
                </div>
              </div>
              <div className="border border-border rounded-lg bg-card p-4">
                {validationIssues.length > 0 ? (
                  <div className="space-y-3">
                    <div className="bg-[#FFF4E5] dark:bg-[#FFF4E5]/10 border border-[#FFF4E5] dark:border-[#FFF4E5]/20 rounded-lg p-4">
                      <div className="flex gap-2">
                        <AlertCircle className="w-5 h-5 text-[#B8860B] dark:text-[#F1B25B] flex-shrink-0 mt-0.5" />
                        <div>
                          <div className="font-semibold text-[#B8860B] dark:text-[#F1B25B]">Validation Warnings</div>
                          <div className="text-sm text-[#B8860B] dark:text-[#F1B25B]">
                            Some rows are missing a Feeder Number — review before importing
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="overflow-x-auto rounded-lg border border-[#FFF4E5] dark:border-[#FFF4E5]/20">
                      <table className="w-full text-sm">
                        <thead className="bg-[#FFF4E5] dark:bg-[#FFF4E5]/10">
                          <tr>
                            <th className="px-3 py-2 text-left font-semibold text-[#B8860B] dark:text-[#F1B25B]">Row</th>
                            <th className="px-3 py-2 text-left font-semibold text-[#B8860B] dark:text-[#F1B25B]">Missing Fields</th>
                          </tr>
                        </thead>
                        <tbody>
                          {validationIssues.map((issue, idx) => (
                            <tr key={`${issue.rowNumber}-${idx}`} className={idx % 2 === 0 ? "bg-card" : "bg-[#FFF4E5]/60 dark:bg-[#FFF4E5]/10"}>
                              <td className="px-3 py-2 text-foreground">Row {issue.rowNumber}</td>
                              <td className="px-3 py-2 text-[#B8860B] dark:text-[#F1B25B]">{issue.missingFields.join(", ")}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2 items-start">
                    <Check className="w-5 h-5 text-success flex-shrink-0 mt-0.5" />
                    <div>
                      <div className="font-semibold text-success">Validation check passed</div>
                      <div className="text-sm text-success">All rows contain a Feeder Number.</div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="flex gap-3 justify-end pt-4">
            <Button variant="outline" onClick={() => setStep(2)} className="font-semibold px-5 py-2.5">
              Back
            </Button>
            <Button
              className="bg-card text-primary border-primary border-2 hover:bg-muted/50 font-semibold shadow-md hover:shadow-lg transition-all duration-200 px-5 py-2.5"
              onClick={requestImport}
              disabled={isImporting}
            >
              {isImporting ? "Importing..." : "✓ Import BOM"}
            </Button>
          </div>
        </div>
      )}

      <PasswordConfirmModal
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Import BOM?"
        description={
          <>
            Create <span className="font-semibold">{bomData.name || "this BOM"}</span> and import {csvData.length}{" "}
            component{csvData.length === 1 ? "" : "s"}. Enter your password to confirm.
          </>
        }
        confirmLabel="Import BOM"
        onConfirmed={handleImport}
      />
    </div>
  );
}
