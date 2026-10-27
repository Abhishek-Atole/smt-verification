// Plain browser download for a server-generated report.
//
// The server owns the archive (it writes every report at submit time), so the
// browser copy is only a convenience for the operator. There is no folder
// picker and no policy to consult any more: one click, one file in Downloads.

export function saveReportFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke late — Firefox can still be reading the blob when click() returns.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
