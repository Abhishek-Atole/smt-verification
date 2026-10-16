/**
 * The Install ID ActivationGuard binds a key to.
 *
 * NOT an alias of `getMachineId()`. That returns the CONSTANT `'dev-mode-no-machine-binding'` in a
 * browser — its own call site says it "is not real binding" — so every install would report the same
 * string and a key issued against it would verify (or fail) identically everywhere. That makes the
 * spec's troubleshooting row "Key works on one PC but not another" impossible, and defeats the one
 * property the whole mechanism rests on.
 *
 * This is a random identifier, NOT a fingerprint: no canvas, no hardware probing, nothing that
 * survives clearing browser data. Clearing data generates a new ID — a supported, recoverable event
 * (the spec lists it as a support case, and Backup/Restore is the answer). It is a binding, not a
 * secret, so it is safe to display and paste into a support email.
 */
const KEY = "installId";

export function getInstallId(): string {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}
