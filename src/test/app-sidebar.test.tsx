import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const authMocks = vi.hoisted(() => ({
  getSessionFn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: vi.fn(() => new Headers()),
  setResponseHeader: vi.fn(),
}));
vi.mock("@neondatabase/serverless", () => ({
  neon: vi.fn(),
  Pool: vi.fn(),
  neonConfig: {},
}));
vi.mock("@/lib/auth/server", () => ({
  auth: {
    handler: vi.fn(),
    api: { getSession: vi.fn(), listUserAccounts: vi.fn() },
  },
}));
vi.mock("@/lib/auth/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/functions")>();
  return {
    ...actual,
    getSessionFn: (...args: unknown[]) => authMocks.getSessionFn(...args),
  };
});
vi.mock("@/lib/plan/functions", () => ({
  getMyPlanFn: vi.fn(async () => ({ plan: "pro" })),
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectSeparator: () => null,
  SelectScrollUpButton: () => null,
  SelectScrollDownButton: () => null,
}));
vi.mock("@/lib/auth/client", () => ({
  useSession: vi.fn(() => ({ data: null, isPending: false })),
  signIn: { email: vi.fn(), social: vi.fn() },
  signUp: { email: vi.fn() },
  signOut: (...args: unknown[]) => authMocks.signOut(...args),
  authClient: {
    useSession: vi.fn(() => ({ data: null, isPending: false })),
    signIn: { email: vi.fn(), social: vi.fn() },
    signOut: (...args: unknown[]) => authMocks.signOut(...args),
    listAccounts: vi.fn().mockResolvedValue({ data: [] }),
    oneTap: vi.fn().mockResolvedValue(undefined),
    getSession: vi.fn().mockResolvedValue({ data: null }),
  },
}));

import { SIDEBAR_STORAGE_KEY } from "@/components/gathr/app-sidebar";
import type { ClientSession } from "@/lib/auth/functions";
import { setPendingReviewBadgeCount } from "@/lib/gathr/review-client";
import { routeTree } from "@/routeTree.gen";
import { Route as RootRoute } from "@/routes/__root";

function ensureTooltipPolyfills() {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeClientSession(): ClientSession {
  return {
    user: {
      id: "usr_sidebar",
      name: "Slate Build",
      email: "slate@gathr.example",
      emailVerified: true,
      image: null,
    },
    session: {
      id: "ses_sidebar",
      userId: "usr_sidebar",
      expiresAt: new Date("2026-12-31T00:00:00Z"),
    },
  };
}

async function renderAppAt(initialUrl = "/app") {
  const queryClient = new QueryClient();
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
    context: { queryClient },
    defaultPreloadStaleTime: 0,
  });
  await router.load();

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await screen.findByLabelText("Workspace sidebar");
  return { ...view, router, queryClient };
}

describe("GATHR Collapsible Sidebar & Responsive Navigation", () => {
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
  const originalMatchMedia = window.matchMedia;
  const rootRouteOpts = RootRoute.options as {
    shellComponent?: ((props: { children: ReactNode }) => ReactNode) | undefined;
  };
  const originalRootShell = rootRouteOpts.shellComponent;

  beforeAll(() => {
    // Render route outlets directly inside RTL's container; nesting <html>/<body> inside
    // <div> breaks Radix FocusScope/MutationObserver handling in jsdom@20.
    rootRouteOpts.shellComponent = ({ children }: { children: ReactNode }) => <>{children}</>;
  });

  afterAll(() => {
    rootRouteOpts.shellComponent = originalRootShell;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    ensureTooltipPolyfills();
    setPendingReviewBadgeCount(null);
    authMocks.getSessionFn.mockResolvedValue(makeClientSession());

    // Node 26 without --localstorage-file exposes a non-functional global localStorage stub.
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      writable: true,
      value: createMemoryStorage(),
    });
  });

  afterEach(() => {
    cleanup();
    setPendingReviewBadgeCount(null);
    window.matchMedia = originalMatchMedia;
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDescriptor);
    }
  });

  it("renders expanded desktop sidebar by default with logo, nav labels, help, plan, workspace, and sign out", async () => {
    await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    expect(aside).toHaveAttribute("data-state", "expanded");
    expect(aside.className).toContain("w-[254px]");

    const nav = within(aside).getByRole("navigation", { name: "Workspace navigation" });
    for (const label of ["Overview", "New batch", "All batches", "Invoices", "Settings"]) {
      expect(within(nav).getByRole("link", { name: label })).toBeInTheDocument();
      expect(within(nav).getByText(label)).toBeVisible();
    }

    // Active indicator on Overview
    const overviewLink = within(nav).getByRole("link", { name: "Overview" });
    expect(overviewLink.className).toContain("shadow-[inset_2px_0_0_var(--color-primary)]");

    // Bottom items
    expect(within(aside).getByRole("link", { name: "Help" })).toBeInTheDocument();
    expect(within(aside).getByText("Pro")).toBeInTheDocument();
    expect(within(aside).getByText("Upgrade")).toBeInTheDocument();
    expect(within(aside).getByText("Slate's Workspace")).toBeInTheDocument();
    expect(within(aside).getByText("Slate Build")).toBeInTheDocument();
    expect(within(aside).getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    // Main content layout adapts automatically without fixed margins or horizontal overflow
    const main = screen.getByRole("main");
    expect(main.className).toContain("min-w-0");
    expect(main.className).toContain("flex-1");
    expect(main.className).toContain("overflow-x-clip");

    // Toggle button accessibility
    const toggle = within(aside).getByRole("button", { name: "Collapse sidebar" });
    expect(toggle).toHaveAttribute("type", "button");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", nav.id);
  });

  it("stays collapsed on hover with directional cursor and expands when clicking the expand icon or empty column space", async () => {
    await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    const collapseBtn = within(aside).getByRole("button", { name: "Collapse sidebar" });

    // Collapse from expanded state
    await act(async () => {
      fireEvent.click(collapseBtn);
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(aside.className).toContain("w-[68px]");
    expect(aside.className).toContain("cursor-e-resize");

    // Pointer outside: compact brand icon visible, no collapse or expand button present
    const brandLink = within(aside).getByRole("link", { name: "gathr home" });
    expect(brandLink).toBeVisible();
    expect(brandLink.className).toContain("cursor-pointer");
    expect(within(aside).queryByText("gathr")).toBeNull();
    expect(
      within(aside).queryByRole("button", { name: /Collapse sidebar|Expand sidebar/i }),
    ).toBeNull();

    // Nav labels & secondary text hidden while icons, active indicator, and bottom actions remain
    expect(within(aside).queryByText("Overview")).toBeNull();
    expect(within(aside).queryByText("Upgrade")).toBeNull();
    expect(within(aside).queryByText("Slate's Workspace")).toBeNull();
    expect(within(aside).queryByText("Slate Build")).toBeNull();

    const overviewLink = within(aside).getByRole("link", { name: "Overview" });
    expect(overviewLink.className).toContain("shadow-[inset_2px_0_0_var(--color-primary)]");
    expect(overviewLink.className).toContain("cursor-pointer");
    expect(within(aside).getByRole("link", { name: "Help" }).className).toContain("cursor-pointer");
    expect(within(aside).getByRole("button", { name: "Slate's Workspace" })).toBeInTheDocument();
    expect(within(aside).getByRole("button", { name: "Sign out" })).toBeInTheDocument();

    // Hovering anywhere inside collapsed sidebar does NOT expand the sidebar,
    // keeps directional cursor, and swaps the top brand icon for the expand control
    await act(async () => {
      fireEvent.mouseOver(overviewLink);
      fireEvent.mouseEnter(aside);
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(aside.className).toContain("w-[68px]");
    expect(aside.className).toContain("cursor-e-resize");
    expect(within(aside).queryByText("Overview")).toBeNull();

    const expandBtn = within(aside).getByRole("button", { name: "Expand sidebar" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(expandBtn.className).toContain("cursor-pointer");
    expect(within(aside).queryByRole("link", { name: "gathr home" })).toBeNull();

    await act(async () => {
      fireEvent.pointerMove(expandBtn, { clientX: 20, clientY: 20 });
    });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Expand sidebar");

    // Pointer leaves sidebar: expand button hides and compact brand icon returns
    await act(async () => {
      fireEvent.pointerLeave(expandBtn, { clientX: 200, clientY: 20 });
      fireEvent.mouseLeave(aside);
    });
    expect(within(aside).queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    expect(within(aside).getByRole("link", { name: "gathr home" })).toBeVisible();

    // Clicking the hover-revealed expand icon expands sidebar and restores normal cursor
    await act(async () => {
      fireEvent.mouseEnter(aside);
    });
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Expand sidebar" }));
    });
    expect(aside).toHaveAttribute("data-state", "expanded");
    expect(aside.className).toContain("w-[254px]");
    expect(aside.className).not.toContain("cursor-e-resize");
    expect(within(aside).getByText("Overview")).toBeVisible();
    expect(within(aside).getByRole("button", { name: "Collapse sidebar" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    // Collapse again and click empty column space inside <aside> -> expands sidebar
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");

    const nav = within(aside).getByRole("navigation", { name: "Workspace navigation" });
    await act(async () => {
      fireEvent.click(nav);
    });
    expect(aside).toHaveAttribute("data-state", "expanded");
    expect(aside.className).toContain("w-[254px]");
    expect(aside.className).not.toContain("cursor-e-resize");
  });

  it("reveals and activates the expand control via keyboard focus when collapsed", async () => {
    await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });
    expect(within(aside).queryByRole("button", { name: "Expand sidebar" })).toBeNull();

    // Keyboard focus on the top brand slot reveals and moves focus to the expand button
    const brandLink = within(aside).getByRole("link", { name: "gathr home" });
    await act(async () => {
      fireEvent.focus(brandLink);
    });

    const expandBtn = within(aside).getByRole("button", { name: "Expand sidebar" });
    expect(expandBtn).toHaveFocus();
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(within(aside).queryByRole("link", { name: "gathr home" })).toBeNull();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Expand sidebar");

    // Blurring away restores the compact brand icon
    await act(async () => {
      fireEvent.blur(expandBtn);
    });
    expect(within(aside).queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    expect(within(aside).getByRole("link", { name: "gathr home" })).toBeVisible();

    // Focusing again and activating expands the sidebar
    await act(async () => {
      fireEvent.focus(within(aside).getByRole("link", { name: "gathr home" }));
    });
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Expand sidebar" }));
    });
    expect(aside).toHaveAttribute("data-state", "expanded");
    expect(within(aside).getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  });

  it("displays tooltips on pointer hover and focus for icon-only navigation and action items when collapsed", async () => {
    setPendingReviewBadgeCount(4);
    await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });

    const invoicesLink = within(aside).getByRole("link", { name: "Invoices" });
    await act(async () => {
      fireEvent.pointerMove(invoicesLink, { clientX: 10, clientY: 10 });
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Invoices (4 awaiting review)");

    const helpLink = within(aside).getByRole("link", { name: "Help" });
    await act(async () => {
      fireEvent.pointerLeave(invoicesLink, { clientX: 10, clientY: 40 });
      fireEvent.pointerMove(helpLink, { clientX: 10, clientY: 40 });
    });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Help");

    const workspaceBtn = within(aside).getByRole("button", { name: "Slate's Workspace" });
    await act(async () => {
      fireEvent.pointerLeave(helpLink, { clientX: 10, clientY: 80 });
      fireEvent.pointerMove(workspaceBtn, { clientX: 10, clientY: 80 });
    });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Slate's Workspace");

    const signOutBtn = within(aside).getByRole("button", { name: "Sign out" });
    await act(async () => {
      fireEvent.pointerLeave(workspaceBtn, { clientX: 10, clientY: 120 });
      fireEvent.pointerMove(signOutBtn, { clientX: 10, clientY: 120 });
    });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Sign out");
  });

  it("persists collapsed preference and restores it across simulated page refresh", async () => {
    const first = await renderAppAt("/app");
    const aside1 = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside1).getByRole("button", { name: "Collapse sidebar" }));
    });

    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");

    first.unmount();

    await renderAppAt("/app");
    const aside2 = screen.getByLabelText("Workspace sidebar");
    expect(aside2).toHaveAttribute("data-state", "collapsed");
    expect(aside2.className).toContain("w-[68px]");
    expect(within(aside2).queryByRole("button", { name: /Collapse|Expand/i })).toBeNull();

    await act(async () => {
      fireEvent.mouseEnter(aside2);
    });
    const expandBtn2 = within(aside2).getByRole("button", { name: "Expand sidebar" });
    expect(expandBtn2).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      fireEvent.click(expandBtn2);
    });
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("expanded");
  });

  it("falls back cleanly to expanded when stored preference is missing, invalid, or storage throws", async () => {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "unexpected-value");
    const first = await renderAppAt("/app");
    expect(screen.getByLabelText("Workspace sidebar")).toHaveAttribute("data-state", "expanded");
    first.unmount();

    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("Storage blocked");
      },
    });
    await renderAppAt("/app");
    expect(screen.getByLabelText("Workspace sidebar")).toHaveAttribute("data-state", "expanded");
  });

  it("hydrates SSR output without mismatch even when client localStorage prefers collapsed", async () => {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "collapsed");

    const queryClient = new QueryClient();
    const ssrRouter = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/app"] }),
      context: { queryClient },
    });
    await ssrRouter.load();

    const ssrMarkup = renderToString(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={ssrRouter} />
      </QueryClientProvider>,
    );
    expect(ssrMarkup).toContain('data-state="expanded"');
    expect(ssrMarkup).toContain("w-[254px]");

    // Hydrate into a container matching SSR markup and verify no hydration warnings occur
    const container = document.createElement("div");
    container.innerHTML = ssrMarkup;
    document.body.appendChild(container);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const clientRouter = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/app"] }),
      context: { queryClient },
    });
    await clientRouter.load();

    let root: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        root = hydrateRoot(
          container,
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={clientRouter} />
          </QueryClientProvider>,
        );
      });

      const hydrationWarnings = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.toLowerCase().includes("hydrat")),
      );
      expect(hydrationWarnings).toHaveLength(0);

      // Post-mount effect restores collapsed preference cleanly
      await waitFor(() => {
        expect(within(container).getByLabelText("Workspace sidebar")).toHaveAttribute(
          "data-state",
          "collapsed",
        );
      });
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
      errorSpy.mockRestore();
    }
  });

  it("navigates via collapsed nav links without expanding the sidebar and preserves active indicator", async () => {
    const { router } = await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");

    // Clicking a nav link navigates without unexpectedly expanding the collapsed sidebar
    await act(async () => {
      fireEvent.click(within(aside).getByRole("link", { name: "All batches" }));
    });

    expect(await screen.findByText(/Every upload, with its source files/i)).toBeInTheDocument();
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(within(aside).getByRole("link", { name: "All batches" }).className).toContain(
      "shadow-[inset_2px_0_0_var(--color-primary)]",
    );
    expect(within(aside).getByRole("link", { name: "Overview" }).className).not.toContain(
      "shadow-[inset_2px_0_0_var(--color-primary)]",
    );

    // Programmatic navigation also preserves collapsed state
    await act(async () => {
      await router.navigate({ to: "/app/invoices" });
    });
    expect(await screen.findByText(/Every invoice gathered/i)).toBeInTheDocument();
    expect(aside).toHaveAttribute("data-state", "collapsed");
    expect(within(aside).getByRole("link", { name: "Invoices" }).className).toContain(
      "shadow-[inset_2px_0_0_var(--color-primary)]",
    );
  });

  it("opens mobile slide-in drawer independently of desktop collapse state and closes on close button, Escape, backdrop, navigation, or desktop resize", async () => {
    let mediaChangeListener: ((e: MediaQueryListEvent) => void) | null = null;
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
          if (typeof listener === "function") {
            mediaChangeListener = listener as (e: MediaQueryListEvent) => void;
          }
        },
        removeEventListener: () => {
          mediaChangeListener = null;
        },
        dispatchEvent: () => true,
      }) as MediaQueryList;

    await renderAppAt("/app");

    // Collapse desktop sidebar first
    const aside = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });
    expect(aside).toHaveAttribute("data-state", "collapsed");

    // Open mobile drawer
    const menuBtn = screen.getByRole("button", { name: "Open navigation menu" });
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");
    await act(async () => {
      fireEvent.click(menuBtn);
    });

    expect(menuBtn).toHaveAttribute("aria-expanded", "true");
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByText("Overview")).toBeVisible();
    expect(within(drawer).getByText("Slate's Workspace")).toBeVisible();
    expect(within(drawer).getByText("Pro")).toBeInTheDocument();

    // Backdrop exists in portal
    expect(document.querySelector('[data-state="open"][aria-hidden="true"]')).not.toBeNull();

    // Close via built-in Close button
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");

    // Reopen and close via Escape key
    await act(async () => {
      fireEvent.click(menuBtn);
    });
    const escapeDrawer = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.keyDown(escapeDrawer, { key: "Escape" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Reopen and navigate — drawer closes automatically while desktop stays collapsed
    await act(async () => {
      fireEvent.click(menuBtn);
    });
    const navDrawer = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(navDrawer).getByRole("link", { name: "All batches" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(await screen.findByText(/Every upload, with its source files/i)).toBeInTheDocument();
    expect(aside).toHaveAttribute("data-state", "collapsed");

    // Reopen and simulate viewport resize to desktop (>= 1024px) — drawer closes cleanly
    await act(async () => {
      fireEvent.click(menuBtn);
    });
    await screen.findByRole("dialog");
    await act(async () => {
      mediaChangeListener?.({ matches: true } as MediaQueryListEvent);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("opens SignOutDialog cleanly from collapsed sidebar and mobile drawer", async () => {
    await renderAppAt("/app");

    const aside = screen.getByLabelText("Workspace sidebar");
    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Collapse sidebar" }));
    });

    await act(async () => {
      fireEvent.click(within(aside).getByRole("button", { name: "Sign out" }));
    });
    expect(await screen.findByText(/Leaving so/i)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stay signed in" }));
    });
    await waitFor(() => {
      expect(screen.queryByText(/Leaving so/i)).toBeNull();
    });

    // Open mobile drawer and trigger Sign out
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    });
    const drawer = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(drawer).getByRole("button", { name: "Sign out" }));
    });

    expect(await screen.findByText(/Leaving so/i)).toBeInTheDocument();
  });
});
