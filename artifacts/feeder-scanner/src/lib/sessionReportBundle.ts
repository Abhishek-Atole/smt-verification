// Batch download of session reports from Session History.
//
// One ticked session downloads its PDF directly. Several are packed into a
// single ZIP so the operator gets one file instead of N loose ones in
// Downloads — which matters here because the client PC opens the app on a
// plain-HTTP LAN address, where the File System Access API (and with it the
// admin-configured report folder) is unavailable, so every save falls back to
// a browser download.
//
// Why the ZIP is written by hand instead of with jszip: the client update
// script overlays tracked source onto the node_modules already on the machine
// and never runs `pnpm install`, so a new client dependency would break the
// next build on a PC that may have no network. STORE (no deflate) costs
// nothing here — PDFs are already deflated, so the archive is the sum of its
// parts plus ~100 bytes per entry.
//
// ponytail: STORE only, no zip64. Fine to ~4 GB / 65535 entries; use a real
// zip library if this ever bundles something that isn't already compressed.

import { format } from "date-fns";
import { logger } from "@/lib/logger";
import { saveReportFile } from "@/lib/reportFolder";

/** Mirrors the server's report route cap so a select-all can't wedge the API. */
export const MAX_BUNDLE_SESSIONS = 50;

export interface BundleFile {
  name: string;
  data: Uint8Array<ArrayBuffer>;
}

let crcTable: Uint32Array | null = null;

function crc32(buf: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS packed time/date — the only timestamp format ZIP has. */
function dosDateTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Build an uncompressed ZIP archive from in-memory files. */
export function buildZipStore(files: BundleFile[], now: Date = new Date()): Blob {
  const encoder = new TextEncoder();
  const { time, date } = dosDateTime(now);
  const entries = files.map((f) => ({
    nameBytes: encoder.encode(f.name),
    data: f.data,
    crc: crc32(f.data),
  }));

  let total = 22; // end-of-central-directory record
  for (const e of entries) total += 30 + e.nameBytes.length + e.data.length + 46 + e.nameBytes.length;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;
  const u16 = (v: number) => { view.setUint16(at, v, true); at += 2; };
  const u32 = (v: number) => { view.setUint32(at, v >>> 0, true); at += 4; };
  const raw = (b: Uint8Array) => { out.set(b, at); at += b.length; };

  const UTF8_FLAG = 0x0800;
  const offsets: number[] = [];

  for (const e of entries) {
    offsets.push(at);
    u32(0x04034b50);                    // local file header
    u16(20);                            // version needed to extract
    u16(UTF8_FLAG);
    u16(0);                             // method 0 = stored
    u16(time); u16(date);
    u32(e.crc); u32(e.data.length); u32(e.data.length);
    u16(e.nameBytes.length); u16(0);    // name length, extra length
    raw(e.nameBytes);
    raw(e.data);
  }

  const cdOffset = at;
  entries.forEach((e, i) => {
    u32(0x02014b50);                    // central directory header
    u16(20); u16(20);                   // version made by, version needed
    u16(UTF8_FLAG);
    u16(0);
    u16(time); u16(date);
    u32(e.crc); u32(e.data.length); u32(e.data.length);
    u16(e.nameBytes.length); u16(0); u16(0);  // name, extra, comment
    u16(0); u16(0);                     // disk number, internal attributes
    u32(0);                             // external attributes
    u32(offsets[i]);                    // this entry's local header
    raw(e.nameBytes);
  });

  const cdSize = at - cdOffset;
  u32(0x06054b50);                      // end of central directory
  u16(0); u16(0);                       // this disk, disk with the CD
  u16(entries.length); u16(entries.length);
  u32(cdSize); u32(cdOffset); u16(0);   // CD size, CD offset, comment length

  return new Blob([out], { type: "application/zip" });
}

export interface BundleTarget {
  id: number;
  /** Human-readable changeover code — becomes the file name inside the zip. */
  code: string;
}

export interface BundleResult {
  saved: number;
  failures: { code: string; reason: string }[];
}

/**
 * Fetch each session's PDF and hand the result to the browser as one file.
 *
 * Sequential on purpose: the PDF route renders synchronously, so firing fifty
 * at once would just queue them behind each other and lose the progress count.
 * A session that fails is collected and reported, not thrown — one bad report
 * must not cost the operator the other forty-nine.
 */
export async function downloadSessionReports(
  targets: BundleTarget[],
  onProgress?: (done: number, total: number) => void,
): Promise<BundleResult> {
  const files: BundleFile[] = [];
  const failures: { code: string; reason: string }[] = [];

  let done = 0;
  for (const target of targets) {
    try {
      const res = await fetch(`/api/sessions/${target.id}/report/pdf`, { credentials: "include" });
      if (!res.ok) throw new Error(res.status === 403 ? "not permitted for your role" : `server returned ${res.status}`);
      files.push({
        name: `SMT_Report_${target.code}.pdf`,
        data: new Uint8Array(await res.arrayBuffer()),
      });
    } catch (err) {
      logger.error({ err, sessionId: target.id }, "Session report fetch failed during batch download");
      failures.push({ code: target.code, reason: err instanceof Error ? err.message : "unknown error" });
    }
    onProgress?.(++done, targets.length);
  }

  if (files.length === 1) {
    await saveReportFile(new Blob([files[0].data], { type: "application/pdf" }), files[0].name);
  } else if (files.length > 1) {
    await saveReportFile(buildZipStore(files), `SMT_Reports_${format(new Date(), "yyyy-MM-dd")}.zip`);
  }

  return { saved: files.length, failures };
}
