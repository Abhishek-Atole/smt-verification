import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

/**
 * Server-reported licence status.
 *
 * This used to be a client-side licensing system (localStorage trial, browser signature checks,
 * activation strings). The server now enforces a signed `.lic` file before serving any dashboard, so
 * the browser no longer decides whether the app is licensed — it only displays what the server
 * reports. There is deliberately nothing here to activate, extend or forge.
 */
export interface LicenseStatusResponse {
  valid: boolean;
  daysRemaining?: number;
  validUntil?: string;
}

interface LicenseContextValue extends LicenseStatusResponse {
  loading: boolean;
}

const LicenseContext = createContext<LicenseContextValue | null>(null);

export function LicenseProvider({ children }: { children: ReactNode }) {
  const [value, setValue] = useState<LicenseContextValue>({ valid: false, loading: true });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/licence/status")
      .then((res) => res.json() as Promise<LicenseStatusResponse>)
      .then((data) => {
        if (cancelled) return;
        setValue({
          valid: data.valid === true,
          daysRemaining: data.daysRemaining,
          validUntil: data.validUntil,
          loading: false,
        });
      })
      .catch(() => {
        if (!cancelled) setValue({ valid: false, loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return <LicenseContext.Provider value={value}>{children}</LicenseContext.Provider>;
}

export function useLicenseContext(): LicenseContextValue {
  const ctx = useContext(LicenseContext);
  if (!ctx) throw new Error("useLicenseContext must be used within LicenseProvider");
  return ctx;
}
