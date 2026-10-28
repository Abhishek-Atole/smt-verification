import { useEffect, useRef, type ReactNode } from "react";
import AdminNav from "./AdminNav";
import { c, monoStack } from "../theme";

const IDLE_TIMEOUT_MS = 20 * 60 * 1000;

export default function AdminShell({ onLogout, children }: { onLogout: () => void; children: ReactNode }) {
  const idleRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  function resetIdleTimer() {
    clearTimeout(idleRef.current);
    idleRef.current = setTimeout(onLogout, IDLE_TIMEOUT_MS);
  }

  useEffect(() => {
    const events = ["mousedown", "keydown", "scroll", "touchstart"];
    events.forEach((ev) => document.addEventListener(ev, resetIdleTimer));
    resetIdleTimer();
    return () => {
      clearTimeout(idleRef.current);
      events.forEach((ev) => document.removeEventListener(ev, resetIdleTimer));
    };
  }, []);

  return (
    <div
      className="admin-shell"
      style={{
        display: "flex", height: "100vh", background: c.bg, color: c.text,
        backgroundImage: `radial-gradient(1200px 600px at 75% -10%, rgba(56,189,248,0.05), transparent), radial-gradient(900px 500px at -10% 100%, rgba(139,92,246,0.04), transparent)`,
        fontFamily: monoStack, position: "fixed", inset: 0, zIndex: 9998,
      }}
    >
      <style>{`
        .admin-shell main::-webkit-scrollbar { width: 10px; }
        .admin-shell main::-webkit-scrollbar-track { background: transparent; }
        .admin-shell main::-webkit-scrollbar-thumb { background: #1e2a3a; border-radius: 5px; border: 2px solid transparent; background-clip: content-box; }
      `}</style>
      <AdminNav onLogout={onLogout} />
      <main style={{ flex: 1, overflowY: "auto", padding: "1.75rem 2rem" }}>
        <div style={{ maxWidth: 1536, margin: "0 auto", width: "100%" }}>{children}</div>
      </main>
    </div>
  );
}
