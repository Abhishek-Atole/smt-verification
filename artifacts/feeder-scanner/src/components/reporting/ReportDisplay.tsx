// @ts-nocheck
import React from "react";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface Column {
  key: string;
  /** Distinct React key when two columns read the same field (e.g. value + flag). */
  id?: string;
  label: string;
  format?: (value: any) => string | React.ReactNode;
}

interface ReportDisplayProps {
  data: any[];
  columns: Column[];
  title: string;
  loading?: boolean;
  error?: string;
}

export const ReportDisplay: React.FC<ReportDisplayProps> = ({
  data,
  columns,
  title,
  loading = false,
  error = "",
}) => {
  if (loading) {
    return (
      <Card className="p-8 text-center">
        <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        <p className="mt-4 text-sm text-muted-foreground">Loading report...</p>
      </Card>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-6">
        <p className="font-semibold text-destructive">Error loading report</p>
        <p className="mt-2 text-sm text-destructive/80">{error}</p>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-input bg-card p-9 text-center">
        <p className="text-[15px] font-medium text-foreground/80">No data available for this report</p>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Try a wider date range or different filters.
        </p>
      </div>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-4 sm:px-6">
        <h2 className="text-lg font-semibold">{title}</h2>
        <span className="text-xs text-muted-foreground">
          {data.length} record{data.length !== 1 ? "s" : ""}
        </span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map((col) => (
              <TableHead key={col.id ?? col.key}>{col.label}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.map((row, idx) => (
            <TableRow key={idx}>
              {columns.map((col) => {
                const value = row[col.key];
                const displayValue = col.format ? col.format(value) : value;
                return (
                  <TableCell key={col.id ?? col.key} className="text-sm">
                    {displayValue}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground sm:px-6">
        Showing {data.length} record{data.length !== 1 ? "s" : ""}
      </div>
    </Card>
  );
};
