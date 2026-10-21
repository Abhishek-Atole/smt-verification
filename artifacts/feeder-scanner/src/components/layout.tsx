import { Link, useLocation } from "wouter";
import { LayoutDashboard, Boxes, History, PlusSquare, BarChart3, LogOut, Sun, Moon, Menu, X, Trash2, TrendingUp, ScanLine, Scissors, MessageSquareWarning, Play, ShieldCheck, PanelLeftClose, PanelLeftOpen, UserCog, ShieldAlert, GitBranch, Activity, ChevronDown, CalendarCheck, FileText } from "lucide-react";
import { cn } from "@/lib/utils";
import { PAGE_ACCESS } from "@/lib/access";
import { useAuth } from "@/context/auth-context";
import { useTheme } from "@/components/theme-provider";
import { useFloorMode, FloorModeButton, FloorModeExitButton } from "@/components/operator/floor-mode";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { AppLogo } from "@/components/AppLogo";
import { appConfig } from "@/lib/appConfig";
import { LicenseBadge } from "@/licensing/LicenseBadge";
import { NotificationBell } from "@/components/NotificationBell";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  roles: string[];
}

function userHasAnyRole(user: { role: string } | null, roles: string[]): boolean {
  return user !== null && roles.includes(user.role);
}

export function Layout({ children }: { children: ReactNode }) {
  const [location, setLocation] = useLocation();
  const { user, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const { isFloorMode } = useFloorMode();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Desktop-only: minimize to an icon-only rail. Persists across reloads.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sidebar_collapsed") === "1");
  // Sections start OPEN. We store the ones the user closes rather than the ones
  // they open, so a first-time user gets the whole nav instead of an accordion
  // that looks empty, and a returning user keeps whatever they chose.
  const [closedGroups, setClosedGroups] = useState<string[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem("sidebar_closed_groups") ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    localStorage.setItem("sidebar_collapsed", collapsed ? "1" : "0");
  }, [collapsed]);

  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key === "adm_broadcasts") {
        window.dispatchEvent(new CustomEvent("admin-broadcast", { detail: e.newValue }));
      }
    };
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener("storage", handler);
    };
  }, []);

  // Grouped rather than one flat 13-item column. The old order put Manage
  // Approvers — a masters screen — in the middle of the operational list, and
  // nothing marked where production ended and quality began, so the whole column
  // read as an undifferentiated wall. `label: null` renders without a header.
  //
  // Roles come from PAGE_ACCESS (lib/access.ts) — the SAME table the route guards
  // in App.tsx read. They were written out separately here, and the two drifted:
  // four entries rendered as links the guard rejected, which for admin bounced to
  // a `/` it was also denied, i.e. a blank page. Adding an item means adding it to
  // the group and picking a matrix key, never typing a role list.
  const NAV_GROUPS: { label: string | null; items: NavItem[] }[] = [
    {
      label: null,
      items: [
        { href: "/", label: "Dashboard", icon: LayoutDashboard, roles: [...PAGE_ACCESS.dashboard] },
      ],
    },
    {
      label: "Production",
      items: [
        { href: "/feeder/sessions/new", label: "New Session", icon: PlusSquare, roles: [...PAGE_ACCESS.newSession] },
        { href: "/feeder/sessions/active", label: "Active Sessions", icon: Play, roles: [...PAGE_ACCESS.activeSessions] },
      ],
    },
    {
      // Operator-only pages. A group whose items are all hidden is skipped
      // entirely at render, so this leaves no stray header for other roles.
      label: "My Work",
      items: [
        { href: "/feeder/sessions/mine", label: "My Sessions Today", icon: CalendarCheck, roles: [...PAGE_ACCESS.sessionsMine] },
        { href: "/feeder/my-stats", label: "My Stats", icon: BarChart3, roles: [...PAGE_ACCESS.myStats] },
      ],
    },
    {
      label: "Quality",
      items: [
        { href: "/feeder/qa-queue", label: "QA Queue", icon: ShieldCheck, roles: [...PAGE_ACCESS.qaQueue] },
        { href: "/feeder/deviations", label: "Deviations", icon: MessageSquareWarning, roles: [...PAGE_ACCESS.deviations] },
        { href: "/feeder/qa-rejections", label: "QA Rejections", icon: ShieldAlert, roles: [...PAGE_ACCESS.qaRejections] },
        { href: "/feeder/bypass-tracking", label: "Bypass Tracking", icon: GitBranch, roles: [...PAGE_ACCESS.bypassTracking] },
      ],
    },
    {
      label: "Records",
      items: [
        { href: "/feeder/sessions/history", label: "Session History", icon: History, roles: [...PAGE_ACCESS.sessionHistory] },
        { href: "/bom", label: "BOM Manager", icon: Boxes, roles: [...PAGE_ACCESS.bomManager] },
        { href: "/reports", label: "Reports", icon: FileText, roles: [...PAGE_ACCESS.reports] },
      ],
    },
    {
      label: "Insights",
      items: [
        // Live floor state before retrospective analysis — the dashboard is what you check during a
        // changeover, Analytics is what you read afterwards.
        { href: "/real-time-dashboard", label: "Real-Time Dashboard", icon: TrendingUp, roles: [...PAGE_ACCESS.realTimeDashboard] },
        { href: "/analytics", label: "Analytics", icon: BarChart3, roles: [...PAGE_ACCESS.analytics] },
      ],
    },
    {
      label: "Administration",
      items: [
        { href: "/feeder/approvers", label: "Manage Approvers", icon: UserCog, roles: [...PAGE_ACCESS.manageApprovers] },
        { href: "/feeder/monitoring", label: "Monitoring & Audit", icon: Activity, roles: [...PAGE_ACCESS.monitoring] },
        { href: "/trash", label: "Trash Bin", icon: Trash2, roles: [...PAGE_ACCESS.trashBin] },
      ],
    },
  ];

  const toggleGroup = (label: string) =>
    setClosedGroups((prev) => (prev.includes(label) ? prev.filter((l) => l !== label) : [...prev, label]));

  useEffect(() => {
    localStorage.setItem("sidebar_closed_groups", JSON.stringify(closedGroups));
  }, [closedGroups]);

  // Never let the nav hide the page you are actually on: navigating into a closed
  // section reopens it. This only fires on a location change, so deliberately
  // closing the section you are currently standing in is still allowed.
  useEffect(() => {
    const activeGroupLabel = NAV_GROUPS.find((g) =>
      g.items.some((i) => location === i.href || (i.href !== "/" && location.startsWith(i.href + "/")))
    )?.label;
    if (activeGroupLabel) {
      setClosedGroups((prev) =>
        prev.includes(activeGroupLabel) ? prev.filter((l) => l !== activeGroupLabel) : prev
      );
    }
  }, [location]);

  // Floor mode drops the whole shell — no sidebar, no header — so the page underneath
  // fills the screen. The exit control goes with it, because the header button that
  // turned it on is gone too.
  if (isFloorMode) {
    return (
      <>
        <div className="min-h-screen w-full bg-background text-foreground">{children}</div>
        <FloorModeExitButton />
      </>
    );
  }

  return (
    <div className="flex min-h-screen w-full bg-background text-foreground flex-col md:flex-row">
      {/* Mobile Overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside className={cn(
        "fixed md:static inset-y-0 left-0 z-50 w-56 sm:w-60 md:w-64 lg:w-64 xl:w-72 border-r border-border bg-sidebar text-sidebar-foreground flex flex-col shrink-0 transition-all duration-300 transform md:transform-none",
        collapsed && "md:w-14 lg:w-14 xl:w-16",
        sidebarOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0"
      )}>
        <div className={cn(
          "h-16 flex items-center px-4 md:px-6 border-b border-sidebar-border bg-sidebar",
          collapsed ? "md:justify-center md:px-0" : "justify-between"
        )}>
          <div className={cn("flex items-center gap-2 flex-1 min-w-0", collapsed && "md:hidden")}>
            <AppLogo className="h-10 w-10 flex-shrink-0" />
            <span className="font-mono font-bold tracking-tight text-sm text-sidebar-primary hidden sm:inline truncate">
              {appConfig.systemTitle}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground rounded-full md:hidden"
            onClick={() => setSidebarOpen(false)}
          >
            <X className="w-4 h-4" />
          </Button>
          {/* Desktop controls: notifications, theme, minimize (icon-rail), hide */}
          <div className="hidden md:flex items-center gap-1">
            {!collapsed && userHasAnyRole(user, ["operator"]) && <FloorModeButton />}
            {!collapsed && (
              <NotificationBell align="left" className="text-sidebar-foreground" />
            )}
            {!collapsed && (
              <Button
                variant="ghost"
                size="icon"
                className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground rounded-full"
                onClick={() => setTheme(theme === "light" ? "dark" : "light")}
                title="Toggle theme"
              >
                {theme === "light" ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground rounded-full"
              onClick={() => setCollapsed(!collapsed)}
              title={collapsed ? "Expand sidebar" : "Minimize sidebar"}
            >
              {collapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </Button>
          </div>
        </div>

        {user && (
          <div className={cn("p-3 md:p-4 border-b border-sidebar-border bg-sidebar-accent/50", collapsed && "md:hidden")}>
            <div className="flex flex-col min-w-0">
              <span className="font-bold text-sm truncate">{user.name}</span>
              <span className="text-xs text-sidebar-foreground/70 uppercase tracking-wider">{user.role}</span>
            </div>
          </div>
        )}

        <nav className="flex-1 py-4 flex flex-col gap-1 px-2 md:px-3 overflow-y-auto overflow-x-hidden">
          {NAV_GROUPS.map((group) => {
            // Roles decide what a user sees. A group whose every item is hidden
            // must not leave its header behind — an empty "Administration"
            // heading is worse than no grouping at all.
            const visible = group.items.filter((item) => userHasAnyRole(user, item.roles));
            if (visible.length === 0) return null;

            // In the icon rail there is no room for a label or a chevron, so the
            // header degrades to a divider and every item always shows — an icon
            // you cannot reach is a navigation dead end.
            const isOpen = !group.label || collapsed || !closedGroups.includes(group.label);

            return (
              <div key={group.label ?? "__top"} className="flex flex-col gap-1">
                {group.label && (
                  <>
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.label!)}
                      aria-expanded={isOpen}
                      className={cn(
                        "label-caps flex w-full items-center justify-between gap-2 px-3 pt-3 pb-1",
                        "text-sidebar-foreground/45 hover:text-sidebar-foreground/80 transition-colors",
                        collapsed && "md:hidden"
                      )}
                    >
                      <span>{group.label}</span>
                      <ChevronDown
                        className={cn("w-3.5 h-3.5 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                      />
                    </button>
                    <div className={cn("hidden", collapsed && "md:block mx-2 my-1 border-t border-sidebar-border")} />
                  </>
                )}
                {isOpen && visible.map((item) => {
                  const isActive = location === item.href || (item.href !== "/" && location.startsWith(item.href + "/"));
                  return (
                    <Tooltip key={item.href} delayDuration={0}>
                      <TooltipTrigger asChild>
                        <Link
                          href={item.href}
                          className={cn(
                            "flex items-center gap-3 px-3 py-2.5 rounded-md cursor-pointer transition-colors text-sm font-medium whitespace-nowrap",
                            collapsed && "md:justify-center md:px-2",
                            isActive
                              ? "bg-sidebar-primary text-sidebar-primary-foreground shadow-sm"
                              : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent"
                          )}
                          data-testid={`nav-${item.label.toLowerCase().replace(" ", "-")}`}
                          onClick={() => setSidebarOpen(false)}
                        >
                          <item.icon className="w-4 h-4 flex-shrink-0" />
                          <span className={cn("truncate flex-1", collapsed && "md:hidden")}>{item.label}</span>
                        </Link>
                      </TooltipTrigger>
                      {/* Tooltip only useful when the label is hidden (icon-only rail) */}
                      {collapsed && (
                        <TooltipContent side="right" className="hidden md:block">
                          {item.label}
                        </TooltipContent>
                      )}
                    </Tooltip>
                  );
                })}
              </div>
            );
          })}
        </nav>

        {user && (
          <div className="p-3 md:p-4 border-t border-sidebar-border space-y-2">
            <div className={cn(collapsed && "md:hidden")}>
              <LicenseBadge />
            </div>
            <Tooltip delayDuration={0}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  className={cn(
                    "w-full flex items-center gap-3 text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent text-sm whitespace-nowrap",
                    collapsed ? "md:justify-center md:px-2" : "justify-start"
                  )}
                  onClick={logout}
                >
                  <LogOut className="w-4 h-4 flex-shrink-0" />
                  <span className={cn("truncate", collapsed && "md:hidden")}>Logout</span>
                </Button>
              </TooltipTrigger>
              {collapsed && (
                <TooltipContent side="right" className="hidden md:block">
                  Logout
                </TooltipContent>
              )}
            </Tooltip>
          </div>
        )}
      </aside>

      {/* Main Content */}
      <main className="flex-1 flex flex-col min-w-0 overflow-y-auto">
        {/* Mobile Header */}
        <div className="md:hidden h-14 border-b border-border bg-background flex items-center justify-between px-4 sticky top-0 z-30">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="w-5 h-5" />
          </Button>
          <div className="flex-1 px-2">
            <div className="flex items-center justify-center gap-2 min-w-0">
              <AppLogo className="h-6 w-6 flex-shrink-0" />
              <span className="text-center font-semibold text-sm truncate">{appConfig.companyShort}</span>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <NotificationBell />
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
            >
              {theme === "light" ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </Button>
          </div>
        </div>
        <div className="w-full max-w-[1536px] mx-auto min-w-0" data-testid="content-cap">
          {children}
        </div>
      </main>
    </div>
  );
}