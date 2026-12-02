import { Link, useRouterState } from "@tanstack/react-router";
import {
  ChevronsUpDown,
  FilePlus2,
  FileText,
  HelpCircle,
  Layers,
  LayoutGrid,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Mark, Wordmark } from "@/components/gathr/brand";
import { SidebarPlanLink } from "@/components/gathr/plan-badge";
import { SignOutDialog } from "@/components/gathr/sign-out-dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { PlanId } from "@/lib/gathr/plans";
import { cn } from "@/lib/utils";

export const SIDEBAR_STORAGE_KEY = "gathr:sidebar-state";

const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

const NAV = [
  { to: "/app", label: "Overview", icon: LayoutGrid, exact: true },
  { to: "/app/new", label: "New batch", icon: FilePlus2 },
  { to: "/app/batches", label: "All batches", icon: Layers },
  { to: "/app/invoices", label: "Invoices", icon: FileText },
  { to: "/app/settings", label: "Settings", icon: Settings },
] as const;

const ACTIVE_LINK_CLASS =
  "bg-background text-foreground shadow-[inset_2px_0_0_var(--color-primary)]";

const FOCUS_RING_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function readStoredSidebarCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "collapsed";
  } catch {
    return false;
  }
}

function writeStoredSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "collapsed" : "expanded");
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

function SidebarTooltip({
  label,
  enabled,
  children,
}: {
  label: ReactNode;
  enabled: boolean;
  children: ReactNode;
}) {
  if (!enabled) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function SidebarNavLinks({
  id,
  collapsed,
  pending,
  onNavigate,
}: {
  id?: string | undefined;
  collapsed: boolean;
  pending: number | null;
  onNavigate?: (() => void) | undefined;
}) {
  return (
    <nav
      id={id}
      aria-label="Workspace navigation"
      className={cn(
        "flex-1 px-3",
        collapsed ? "flex flex-col items-center space-y-1" : "space-y-0.5",
      )}
    >
      {NAV.map((item) => {
        const hasPending = item.to === "/app/invoices" && pending !== null && pending > 0;
        const tooltipLabel = hasPending ? `${item.label} (${pending} awaiting review)` : item.label;

        return (
          <SidebarTooltip key={item.to} label={tooltipLabel} enabled={collapsed}>
            <Link
              to={item.to}
              activeOptions={{ exact: "exact" in item }}
              aria-label={collapsed ? item.label : undefined}
              onClick={onNavigate}
              className={cn(
                "group relative flex cursor-pointer items-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
                FOCUS_RING_CLASS,
                collapsed ? "h-9 w-full justify-center" : "gap-3 px-2.5 py-2 text-[13.5px]",
              )}
              activeProps={{ className: ACTIVE_LINK_CLASS }}
            >
              <item.icon className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
              {!collapsed && (
                <span className="flex-1 truncate whitespace-nowrap">{item.label}</span>
              )}
              {hasPending &&
                (collapsed ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-2 top-2 size-1.5 rounded-full bg-warning"
                  />
                ) : (
                  <span className="num text-[11px] text-warning">{pending}</span>
                ))}
            </Link>
          </SidebarTooltip>
        );
      })}
    </nav>
  );
}

function SidebarAccountFooter({
  collapsed,
  plan,
  workspaceLabel,
  displayName,
  initials,
  onExpand,
  onSignOut,
  onNavigate,
}: {
  collapsed: boolean;
  plan: PlanId;
  workspaceLabel: string;
  displayName: string;
  initials: string;
  onExpand?: (() => void) | undefined;
  onSignOut: () => void;
  onNavigate?: (() => void) | undefined;
}) {
  return (
    <div
      className={cn(
        "border-t border-border p-3",
        collapsed ? "flex flex-col items-center space-y-1" : "space-y-1",
      )}
    >
      <SidebarTooltip label="Help" enabled={collapsed}>
        <a
          href="mailto:hello@gathr.example"
          aria-label={collapsed ? "Help" : undefined}
          className={cn(
            "flex cursor-pointer items-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
            FOCUS_RING_CLASS,
            collapsed
              ? "h-9 w-full justify-center"
              : "gap-3 px-2.5 py-2 text-[13px] whitespace-nowrap",
          )}
        >
          <HelpCircle className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
          {!collapsed && <span>Help</span>}
        </a>
      </SidebarTooltip>

      {!collapsed && (
        <div className="[&_a]:cursor-pointer" onClick={onNavigate}>
          <SidebarPlanLink plan={plan} />
        </div>
      )}

      {collapsed ? (
        <SidebarTooltip
          label={
            <div>
              <p className="font-medium">{workspaceLabel}</p>
              <p className="text-[11px] opacity-80">{displayName}</p>
            </div>
          }
          enabled
        >
          <button
            type="button"
            onClick={onExpand}
            aria-label={workspaceLabel}
            className={cn(
              "flex h-9 w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-background",
              FOCUS_RING_CLASS,
            )}
          >
            <span className="grid size-7 place-items-center rounded-sm bg-primary font-serif text-[15px] text-primary-foreground">
              {initials}
            </span>
          </button>
        </SidebarTooltip>
      ) : (
        <div className="flex items-center gap-2.5 rounded-md border border-border bg-background px-2.5 py-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-sm bg-primary font-serif text-[15px] text-primary-foreground">
            {initials}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px]">{workspaceLabel}</p>
            <p className="truncate text-[11px] text-muted-foreground">{displayName}</p>
          </div>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </div>
      )}

      <SidebarTooltip label="Sign out" enabled={collapsed}>
        <button
          type="button"
          onClick={onSignOut}
          aria-label={collapsed ? "Sign out" : undefined}
          className={cn(
            "flex w-full cursor-pointer items-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
            FOCUS_RING_CLASS,
            collapsed ? "h-9 justify-center" : "gap-3 px-2.5 py-2 text-[13px] whitespace-nowrap",
          )}
        >
          <LogOut className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
          {!collapsed && <span>Sign out</span>}
        </button>
      </SidebarTooltip>
    </div>
  );
}

export interface AppShellProps {
  plan: PlanId;
  displayName: string;
  workspaceLabel: string;
  initials: string;
  pending: number | null;
  children: ReactNode;
}

export function AppShell({
  plan,
  displayName,
  workspaceLabel,
  initials,
  pending,
  children,
}: AppShellProps) {
  // Always start expanded on SSR/initial hydration; restore persisted preference after mount.
  const [collapsed, setCollapsed] = useState(false);
  const [canAnimate, setCanAnimate] = useState(false);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [headerFocused, setHeaderFocused] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);

  const desktopNavId = useId();
  const mobileDrawerId = useId();
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const collapseStampRef = useRef(0);
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    if (readStoredSidebarCollapsed()) {
      setCollapsed(true);
    }
    const raf = window.requestAnimationFrame(() => setCanAnimate(true));
    return () => window.cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (collapsed && headerFocused) {
      expandBtnRef.current?.focus();
    }
  }, [collapsed, headerFocused]);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMobileOpen(false);
    };
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  function setSidebarCollapsed(nextCollapsed: boolean) {
    setCanAnimate(true);
    if (nextCollapsed) collapseStampRef.current = Date.now();
    setSidebarHovered(false);
    setHeaderFocused(false);
    setCollapsed(nextCollapsed);
    writeStoredSidebarCollapsed(nextCollapsed);
  }

  function handleAsideClick(event: React.MouseEvent<HTMLElement>) {
    if (!collapsed) return;
    if (event.target instanceof Element && event.target.closest("a, button")) return;
    setSidebarCollapsed(false);
  }

  function openMobileSignOut() {
    setMobileOpen(false);
    setSignOutOpen(true);
  }

  const showCollapsedExpand = collapsed && (sidebarHovered || headerFocused);

  return (
    <TooltipProvider delayDuration={0} disableHoverableContent>
      <div className="min-h-screen bg-background lg:flex">
        <aside
          aria-label="Workspace sidebar"
          data-state={collapsed ? "collapsed" : "expanded"}
          onClick={handleAsideClick}
          onPointerEnter={(e) => {
            if (collapsed && e.pointerType !== "touch") setSidebarHovered(true);
          }}
          onMouseEnter={() => {
            if (collapsed) setSidebarHovered(true);
          }}
          onPointerMove={(e) => {
            if (
              collapsed &&
              !sidebarHovered &&
              e.pointerType !== "touch" &&
              Date.now() - collapseStampRef.current > 280
            ) {
              setSidebarHovered(true);
            }
          }}
          onMouseMove={() => {
            if (collapsed && !sidebarHovered && Date.now() - collapseStampRef.current > 280) {
              setSidebarHovered(true);
            }
          }}
          onPointerLeave={() => setSidebarHovered(false)}
          onMouseLeave={() => setSidebarHovered(false)}
          className={cn(
            "sticky top-0 hidden h-screen shrink-0 flex-col overflow-x-hidden border-r border-border bg-secondary lg:flex",
            canAnimate && "transition-[width] duration-200 ease-out motion-reduce:transition-none",
            collapsed ? "w-[68px] cursor-e-resize" : "w-[254px]",
          )}
        >
          {collapsed ? (
            <div className="flex items-center justify-center px-3 pb-[22px] pt-[18px]">
              {showCollapsedExpand ? (
                <SidebarTooltip label="Expand sidebar" enabled>
                  <button
                    ref={expandBtnRef}
                    type="button"
                    onClick={() => setSidebarCollapsed(false)}
                    onFocus={() => setHeaderFocused(true)}
                    onBlur={() => setHeaderFocused(false)}
                    aria-label="Expand sidebar"
                    aria-expanded={false}
                    aria-controls={desktopNavId}
                    className={cn(
                      "grid size-9 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
                      FOCUS_RING_CLASS,
                    )}
                  >
                    <PanelLeftOpen
                      className="size-4 animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none"
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                  </button>
                </SidebarTooltip>
              ) : (
                <Link
                  to="/app"
                  aria-label="gathr home"
                  onFocus={() => setHeaderFocused(true)}
                  className={cn(
                    "group grid size-9 cursor-pointer place-items-center rounded-md text-foreground transition-colors hover:bg-background",
                    FOCUS_RING_CLASS,
                  )}
                >
                  <Mark className="animate-in fade-in-0 zoom-in-95 duration-150 transition-transform group-hover:-rotate-3 motion-reduce:animate-none" />
                </Link>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between px-4 pb-6 pt-5">
              <div className="pl-1 [&_a]:cursor-pointer">
                <Wordmark to="/app" />
              </div>
              <SidebarTooltip label="Collapse sidebar" enabled>
                <button
                  type="button"
                  onClick={() => setSidebarCollapsed(true)}
                  aria-label="Collapse sidebar"
                  aria-expanded={true}
                  aria-controls={desktopNavId}
                  className={cn(
                    "grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
                    FOCUS_RING_CLASS,
                  )}
                >
                  <PanelLeftClose className="size-4" strokeWidth={1.6} aria-hidden="true" />
                </button>
              </SidebarTooltip>
            </div>
          )}

          <SidebarNavLinks id={desktopNavId} collapsed={collapsed} pending={pending} />

          <SidebarAccountFooter
            collapsed={collapsed}
            plan={plan}
            workspaceLabel={workspaceLabel}
            displayName={displayName}
            initials={initials}
            onExpand={() => setSidebarCollapsed(false)}
            onSignOut={() => setSignOutOpen(true)}
          />
        </aside>

        {/* Mobile header + slide-in navigation drawer */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-background/95 px-4 backdrop-blur-sm lg:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              aria-expanded={mobileOpen}
              aria-controls={mobileDrawerId}
              className={cn(
                "grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground",
                FOCUS_RING_CLASS,
              )}
            >
              <Menu className="size-5" strokeWidth={1.6} aria-hidden="true" />
            </button>
            <Wordmark to="/app" />
          </div>
          <button
            type="button"
            onClick={() => setSignOutOpen(true)}
            className={cn(
              "grid size-8 cursor-pointer place-items-center rounded-sm bg-primary font-serif text-primary-foreground transition-opacity hover:opacity-90",
              FOCUS_RING_CLASS,
            )}
            aria-label="Account options / Sign out"
          >
            {initials}
          </button>
        </header>

        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent
            id={mobileDrawerId}
            side="left"
            className="flex w-[272px] max-w-[85vw] flex-col gap-0 border-r border-border bg-secondary p-0 sm:max-w-[272px]"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Workspace navigation</SheetTitle>
              <SheetDescription>
                Navigate your workspace and manage account options.
              </SheetDescription>
            </SheetHeader>
            <div className="flex h-14 items-center px-5 pr-12" onClick={() => setMobileOpen(false)}>
              <Wordmark to="/app" />
            </div>
            <SidebarNavLinks
              collapsed={false}
              pending={pending}
              onNavigate={() => setMobileOpen(false)}
            />
            <SidebarAccountFooter
              collapsed={false}
              plan={plan}
              workspaceLabel={workspaceLabel}
              displayName={displayName}
              initials={initials}
              onSignOut={openMobileSignOut}
              onNavigate={() => setMobileOpen(false)}
            />
          </SheetContent>
        </Sheet>

        <main className="min-w-0 flex-1 overflow-x-clip">{children}</main>

        <SignOutDialog open={signOutOpen} onOpenChange={setSignOutOpen} />
      </div>
    </TooltipProvider>
  );
}
