import React, { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type ReportFilters } from "@/services/reportApi";

interface ExportControlsProps {
  reportType: string;
  filters: ReportFilters;
  onExport: (format: "pdf" | "xlsx" | "csv") => Promise<void>;
  loading?: boolean;
  recordCount?: number;
  title?: string;
  description?: string;
  queryTime?: number;
}

export const ExportControls: React.FC<ExportControlsProps> = ({
  onExport,
  loading = false,
  recordCount = 0,
  title,
  description,
  queryTime = 0,
}) => {
  const [selectedFormat, setSelectedFormat] = useState<"pdf" | "xlsx" | "csv">("csv");
  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    setExporting(true);
    try {
      await onExport(selectedFormat);
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="rounded-xl border border-border bg-card" aria-labelledby="export-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4 sm:px-6">
        <div>
          <h2 id="export-heading" className="text-lg font-semibold">3 · Export</h2>
          {title && (
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              <span className="font-semibold text-foreground">{title}</span>
              {description ? ` · ${description}` : ""}
            </p>
          )}
        </div>
        <div className="font-mono text-xs text-muted-foreground">
          {loading ? "Loading..." : `${recordCount} record${recordCount === 1 ? "" : "s"}`}
          {!loading && queryTime > 0 ? ` · query time ${queryTime} ms` : ""}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-4 px-5 py-4 sm:px-6">
        <fieldset className="m-0 flex flex-wrap items-center gap-3 border-0 p-0">
          <legend className="sr-only">Export format</legend>
          <span className="text-[13px] font-medium text-foreground/80" aria-hidden="true">
            Format
          </span>
          <div className="inline-flex gap-0.5 rounded-[10px] bg-muted p-1" role="radiogroup" aria-label="Export format">
            {(["pdf", "xlsx", "csv"] as const).map((format) => (
              <label key={format} className="relative">
                <input
                  type="radio"
                  name="export-format"
                  value={format}
                  checked={selectedFormat === format}
                  onChange={(e) => setSelectedFormat(e.target.value as "pdf" | "xlsx" | "csv")}
                  disabled={exporting || loading}
                  className="peer sr-only"
                />
                <span className="flex min-h-9 cursor-pointer items-center rounded-lg px-4 text-sm font-medium text-muted-foreground transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-primary peer-disabled:cursor-not-allowed peer-disabled:opacity-50">
                  {format.toUpperCase()}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="px-5"
          onClick={handleExport}
          disabled={exporting || loading}
        >
          <Download className="h-4 w-4" />
          {exporting ? "Exporting..." : "Export"}
        </Button>
      </div>
    </section>
  );
};
