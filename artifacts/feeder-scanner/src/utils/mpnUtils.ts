import { internalPartNumberCandidates } from "./scanMatch";

export type MpnCandidate = {
  value: string;
  label: string;
  make: string;
  isPrimary: boolean;
};

export function normalizeMpn(val: string | null | undefined): string {
  if (!val) {
    return "";
  }

  const s = String(val).trim().toUpperCase();
  if (["", "N/A", "NA", "-", "NONE"].includes(s)) {
    return "";
  }

  return s;
}

export function buildCandidates(bomItem: any): MpnCandidate[] {
  const candidates: MpnCandidate[] = [];

  // Every BOM MPN column (mpn_1..mpn_8) is a valid option for this feeder. The
  // BOM editor lets users add up to 8 MPNs, so the client must offer all of them
  // — capping at mpn_3 silently dropped alternates the server still verifies.
  for (let n = 1; n <= 8; n += 1) {
    const mpn = normalizeMpn(bomItem[`mpn${n}`] ?? bomItem[`mpn_${n}`]);
    const make = String(bomItem[`make${n}`] ?? bomItem[`make_${n}`] ?? "");
    if (mpn) {
      candidates.push({
        value: mpn,
        label: `MPN ${n}`,
        make,
        isPrimary: n === 1,
      });
    }
  }

  // Exactly the candidates the server will accept — whole value, each whitespace token, and each
  // token with its edge "/" trimmed (internalPartNumberCandidates in utils/scanMatch).
  //
  // This used to split on `/[\s/]+/`, which offered `INTBUZ`, `R1.1` and `R&D` as valid scans of
  // `INTBUZ/R&D/R1.1 /T-206506` while every server path except one refused them: the screen promised
  // what the server would not honour. The two agree now, and the fragments are gone — a token is
  // never split further, so a revision number can no longer be offered as a scan.
  //
  // Filtered through normalizeMpn to keep the existing N/A / "-" / NONE placeholder guard, which
  // internalPartNumberCandidates deliberately does not do (the server has never filtered here, and
  // quietly adding a filter would change what the two sides accept).
  const ipnCandidates = internalPartNumberCandidates(
    bomItem.internalPartNumber ?? bomItem.internal_part_number
  ).filter((candidate) => normalizeMpn(candidate) !== "");

  for (const candidate of ipnCandidates) {
    if (!candidates.some((c) => c.value === candidate)) {
      candidates.push({ value: candidate, label: "Internal ID", make: "", isPrimary: false });
    }
  }

  return candidates;
}