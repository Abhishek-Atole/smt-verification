import { useCallback, useEffect, useState } from "react";
import { adminApi, ApiError, type QaVerificationSettings } from "../api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2, ShieldCheck, ShieldAlert } from "lucide-react";

type GateKey = keyof QaVerificationSettings;

// 200% QA verification — TWO independent gates, one per stage. Admin-only: a quality gate is not
// something a supervisor switches off mid-shift.
//
// Both default ON and are SNAPSHOTTED onto each session as it passes the stage, so changing one
// here never retroactively affects a changeover already sitting in the QA queue.
//
//   loadingQaRequired  — a completed load goes to pending_qa for QA, or auto-confirms straight to
//                        qa_confirmed (which is also what unlocks Splicing).
//   splicingQaRequired — splicing queues for QA approval, or the splices are auto-approved at
//                        submission.
//
// Either way the step is still performed and recorded; what changes is whether a QA officer
// signs it off. The session records 'qa' or 'auto' so a report can never present an
// auto-accepted step as QA-verified.
const GATES: Array<{
  key: GateKey;
  title: string;
  subtitle: string;
  onHeadline: string;
  offHeadline: string;
  onBody: string;
  offBody: string;
  enableLabel: string;
  disableLabel: string;
  onNotice: string;
  offNotice: string;
}> = [
  {
    key: "loadingQaRequired",
    title: "Loading — 200% QA Verification",
    subtitle: "Whether a completed load waits for QA before the changeover can continue",
    onHeadline: "ON — QA confirms every completed load",
    offHeadline: "OFF — completed loads auto-confirm",
    onBody:
      "When every feeder is loaded, the changeover goes to the QA queue and QA must confirm it before it can proceed. Nothing reaches Splicing until they do.",
    offBody:
      "Loading auto-confirms as soon as it completes, and the changeover moves straight on — which also unlocks Splicing. No QA officer is involved at this step. Each session records that this was automatic.",
    enableLabel: "Enable — a completed load waits for QA",
    disableLabel: "Disable — auto-confirm future loads",
    onNotice: "Loading 200% QA verification is ON — completed loads now queue for QA.",
    offNotice:
      "Loading 200% QA verification is OFF — completed loads auto-confirm and move straight to Splicing. Changeovers already waiting for QA are unaffected.",
  },
  {
    key: "splicingQaRequired",
    title: "Splicing — 200% QA Verification",
    subtitle: "Whether each splice waits for QA approval before the changeover can close",
    onHeadline: "ON — QA approves every splice",
    offHeadline: "OFF — splices are auto-approved",
    onBody:
      "Submitting splicing sends the changeover to the QA queue, and QA must approve every splice before it can close.",
    offBody:
      "Submitting splicing approves the splices automatically and closes the changeover without a QA officer. Each session records that this was automatic, so reports distinguish the two.",
    enableLabel: "Enable — splices wait for QA approval",
    disableLabel: "Disable — auto-approve future splicing",
    onNotice: "Splicing 200% QA verification is ON — splicing now queues for QA.",
    offNotice:
      "Splicing 200% QA verification is OFF — splices will be auto-approved at submission. Changeovers already awaiting QA are unaffected.",
  },
];

export default function VerificationSettings() {
  const [settings, setSettings] = useState<QaVerificationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<GateKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Loading is tracked separately from `settings`. Inferring it from `settings === null`
  // conflated "not loaded yet" with "the load failed": a failure left the spinner turning
  // forever with the error text underneath it, so an unreachable API read as a page that was
  // still working rather than one that had given up — and there was no way to retry.
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminApi.getVerificationSettings();
      setSettings(res.settings);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load the settings");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Sends ONLY the gate that changed — the two are independent, and a full-object PATCH would
  // rewrite the other one with whatever this page happened to be holding.
  const save = async (gate: GateKey, next: boolean) => {
    setSaving(gate);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi.updateVerificationSettings({ [gate]: next });
      setSettings(res.settings);
      const config = GATES.find((g) => g.key === gate)!;
      setNotice(next ? config.onNotice : config.offNotice);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the setting");
    } finally {
      setSaving(null);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (settings === null) {
    // Loaded, but there is nothing to show: the request failed. Say so and offer a retry, rather
    // than falling through to a spinner that never stops.
    return (
      <Card>
        <CardContent className="space-y-3 py-8 text-center">
          <p className="text-sm text-muted-foreground">{error ?? "Could not load the settings."}</p>
          <Button variant="outline" onClick={() => void load()} className="font-bold">
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {GATES.map((gate) => {
        const on = settings[gate.key] === true;
        const busy = saving === gate.key;
        return (
          <Card key={gate.key}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {on ? (
                  <ShieldCheck className="h-5 w-5 text-emerald-600" />
                ) : (
                  <ShieldAlert className="h-5 w-5 text-amber-600" />
                )}
                {gate.title}
              </CardTitle>
              <p className="text-sm text-muted-foreground">{gate.subtitle}</p>
            </CardHeader>
            <CardContent className="space-y-4">
              <div
                className={`rounded-sm border-2 px-4 py-3 ${
                  on
                    ? "border-emerald-400 bg-emerald-50 dark:bg-emerald-950/30"
                    : "border-amber-400 bg-amber-50 dark:bg-amber-950/30"
                }`}
              >
                <div className={`font-bold ${on ? "text-emerald-900 dark:text-emerald-200" : "text-amber-900 dark:text-amber-200"}`}>
                  {on ? gate.onHeadline : gate.offHeadline}
                </div>
                <div className={`mt-1 text-sm ${on ? "text-emerald-800 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}`}>
                  {on ? gate.onBody : gate.offBody}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void save(gate.key, true)} disabled={busy || on} className="font-bold">
                  {gate.enableLabel}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => void save(gate.key, false)}
                  disabled={busy || !on}
                  className="font-bold"
                >
                  {gate.disableLabel}
                </Button>
                {busy && <Loader2 className="h-5 w-5 animate-spin self-center text-muted-foreground" />}
              </div>

              <p className="text-xs text-muted-foreground">
                Changeovers already waiting at this step are not affected — each session keeps the
                rule it was submitted under.
              </p>
            </CardContent>
          </Card>
        );
      })}

      {notice && (
        <div className="rounded-sm border border-emerald-400 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-sm border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
    </div>
  );
}
