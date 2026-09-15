import { useEffect, useState } from "react";
import { adminApi, ApiError } from "../api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2, ShieldCheck, ShieldAlert } from "lucide-react";

// 200% QA verification — the splicing gate. Admin-only: a quality gate is not something a
// supervisor switches off mid-shift.
//
// ON (the default): submitting splicing sends the changeover to the QA 200% queue and QA
// approves every splice before it can close.
//
// OFF: the splices are auto-approved at submission instead — the step is still performed and
// recorded, just without a QA officer — and the session is stamped splicing_qa_mode='auto'
// so a report can never present an auto-accepted changeover as QA-verified.
//
// The value is snapshotted onto each session at submission, so changing it here never
// retroactively affects a changeover already sitting in the QA queue.
export default function VerificationSettings() {
  const [required, setRequired] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await adminApi.getVerificationSettings();
        setRequired(res.settings.splicingQaRequired);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not load the setting");
      }
    })();
  }, []);

  const save = async (next: boolean) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi.updateVerificationSettings({ splicingQaRequired: next });
      setRequired(res.settings.splicingQaRequired);
      setNotice(
        res.settings.splicingQaRequired
          ? "200% QA verification is ON — splicing now queues for QA."
          : "200% QA verification is OFF — splices will be auto-approved at submission. Changeovers already awaiting QA are unaffected.",
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the setting");
    } finally {
      setSaving(false);
    }
  };

  const on = required === true;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {on ? (
              <ShieldCheck className="h-5 w-5 text-emerald-600" />
            ) : (
              <ShieldAlert className="h-5 w-5 text-amber-600" />
            )}
            200% QA Verification
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {required === null ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              <div
                className={`rounded-sm border-2 px-4 py-3 ${
                  on
                    ? "border-emerald-400 bg-emerald-50 dark:bg-emerald-950/30"
                    : "border-amber-400 bg-amber-50 dark:bg-amber-950/30"
                }`}
              >
                <div className={`font-bold ${on ? "text-emerald-900 dark:text-emerald-200" : "text-amber-900 dark:text-amber-200"}`}>
                  {on ? "ON — QA 200% verification is required" : "OFF — splices are auto-approved"}
                </div>
                <div className={`mt-1 text-sm ${on ? "text-emerald-800 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}`}>
                  {on
                    ? "Submitting splicing sends the changeover to the QA queue, and QA must approve every splice before it can close."
                    : "Submitting splicing approves the splices automatically and closes the changeover without a QA officer. Each session records that this was automatic, so reports distinguish the two."}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void save(true)} disabled={saving || on} className="font-bold">
                  Enable 200% QA verification
                </Button>
                <Button
                  variant="outline"
                  onClick={() => void save(false)}
                  disabled={saving || !on}
                  className="font-bold"
                >
                  Disable — auto-approve future splicing
                </Button>
                {saving && <Loader2 className="h-5 w-5 animate-spin self-center text-muted-foreground" />}
              </div>

              <p className="text-xs text-muted-foreground">
                Changeovers already awaiting QA are not affected — each session keeps the rule
                it was submitted under.
              </p>
            </>
          )}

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
        </CardContent>
      </Card>
    </div>
  );
}
