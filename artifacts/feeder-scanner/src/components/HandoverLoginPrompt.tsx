import { useEffect, useState } from "react";
import { HandoverAcceptDialog, type PendingHandover } from "@/components/HandoverAcceptDialog";

// Spec 4.4 — the login popup. When a changeover has been handed to this operator, prompt them in
// the middle of the screen wherever they land, not only on the dashboard: they sign in and the
// first thing they see is the changeover waiting for them.
//
// Mounted once in the app shell, so it works on every authenticated route.
export function HandoverLoginPrompt() {
  const [handovers, setHandovers] = useState<PendingHandover[]>([]);
  // Handovers the operator has already dismissed this session. Needed because the poll below runs
  // every 30s: without it, closing the popup would simply reopen it on the next tick — a nag
  // rather than a prompt. Dismissing is not refusing; the dashboard list still offers it.
  const [dismissed, setDismissed] = useState<number[]>([]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch("/api/verification/handover/pending", { credentials: "include" });
        if (!res.ok) return;
        const data = (await res.json()) as { handovers?: PendingHandover[] };
        if (!active) return;
        setHandovers(Array.isArray(data.handovers) ? data.handovers : []);
      } catch {
        // Keep whatever we already had — a transient failure must not make an open prompt vanish
        // or claim there is nothing waiting.
      }
    };
    void load();
    const interval = setInterval(load, 30000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  // The oldest un-dismissed handover. `pending` comes back newest-first, so take the last.
  const target = [...handovers].reverse().find((h) => !dismissed.includes(h.id)) ?? null;

  return (
    <HandoverAcceptDialog
      handover={target}
      onOpenChange={(open) => {
        if (!open && target) setDismissed((prev) => (prev.includes(target.id) ? prev : [...prev, target.id]));
      }}
      onAccepted={(h) => {
        setHandovers((prev) => prev.filter((x) => x.id !== h.id));
        setDismissed((prev) => (prev.includes(h.id) ? prev : [...prev, h.id]));
      }}
    />
  );
}
