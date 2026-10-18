import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

/**
 * Server-side activation state, one row per browser install.
 *
 * WHY THIS EXISTS. The ActivationGuard gate in the browser is patchable and its `installId` lives in
 * localStorage, so `localStorage.removeItem('installId')` mints a fresh identity. Without a server
 * record that is a fresh trial every time — a hard lock turned into a renewable one.
 *
 * THE ENROLLMENT SPLIT, mirrored from the device guard (`middleware/deviceGuard.ts`): while NO row
 * has a `key_id`, the deployment has never been licensed and any install is enrolled. The first
 * activation closes that window: from then on an unknown or past-due install is refused server-side.
 *
 * `trial_started_at` is server-anchored (`defaultNow()`), never sent by the client — a
 * client-supplied start date is a client-supplied clock.
 */
export const activationEnrollmentsTable = pgTable(
  "activation_enrollments",
  {
    /** The browser-local UUID (`src/activation/installId.ts`). */
    installId: text("install_id").primaryKey(),
    /** NULL while unlicensed. The presence of ANY non-null key_id puts the deployment in enforcing mode. */
    keyId: text("key_id"),
    /** Last day this install is licensed, inclusive. NULL while unlicensed. */
    validTo: text("valid_to"),
    /** Server clock, set on first sight. Never from the request. */
    trialStartedAt: timestamp("trial_started_at").defaultNow().notNull(),
    firstSeenAt: timestamp("first_seen_at").defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  },
  (table) => ({
    keyIdIdx: index("activation_enrollments_key_id_idx").on(table.keyId),
  })
);
