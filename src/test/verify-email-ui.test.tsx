import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const emailOtpMocks = vi.hoisted(() => ({
  sendVerificationOtp: vi.fn(),
  verifyEmail: vi.fn(),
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
    getSessionFn: vi.fn().mockResolvedValue(null),
  };
});
vi.mock("@/lib/plan/functions", () => ({
  getMyPlanFn: vi.fn(async () => ({ plan: "free" })),
}));
vi.mock("@/lib/auth/client", () => ({
  useSession: vi.fn(() => ({ data: null, isPending: false })),
  signIn: { email: vi.fn(), social: vi.fn() },
  signUp: { email: vi.fn() },
  signOut: vi.fn(),
  authClient: {
    useSession: vi.fn(() => ({ data: null, isPending: false })),
    signIn: { email: vi.fn(), social: vi.fn() },
    signOut: vi.fn(),
    listAccounts: vi.fn().mockResolvedValue({ data: [] }),
    oneTap: vi.fn().mockResolvedValue(undefined),
    getSession: vi.fn().mockResolvedValue({ data: null }),
    emailOtp: {
      sendVerificationOtp: (...args: unknown[]) => emailOtpMocks.sendVerificationOtp(...args),
      verifyEmail: (...args: unknown[]) => emailOtpMocks.verifyEmail(...args),
    },
  },
}));

import { routeTree } from "@/routeTree.gen";

const PENDING_EMAIL_KEY = "gathr_pending_verification_email";
const OTP_SENT_AT_KEY = "gathr_otp_sent_at";

function ensureJsdomOtpPolyfills() {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof document.elementFromPoint !== "function") {
    document.elementFromPoint = () => null;
  }
}

async function renderVerifyEmailAt(initialUrl = "/verify-email") {
  ensureJsdomOtpPolyfills();
  const queryClient = new QueryClient();
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
    context: { queryClient },
    defaultPreloadStaleTime: 0,
  });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  await screen.findByText(/Check your/i);
  return router;
}

describe("/verify-email email input visibility and flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("hides the email input when registration already saved email in sessionStorage", async () => {
    sessionStorage.setItem(PENDING_EMAIL_KEY, "selika1462@aluminico.com");
    sessionStorage.setItem(OTP_SENT_AT_KEY, Date.now().toString());

    await renderVerifyEmailAt("/verify-email");

    expect(screen.getByText("se***2@aluminico.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify code" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change email/i })).toBeInTheDocument();
    expect(document.querySelector("#verify-email")).toBeNull();
    expect(screen.queryByPlaceholderText("you@company.com")).not.toBeInTheDocument();
  });

  it("allows switching to email entry via Change email and hides the input again after resending", async () => {
    sessionStorage.setItem(PENDING_EMAIL_KEY, "selika1462@aluminico.com");
    sessionStorage.setItem(OTP_SENT_AT_KEY, Date.now().toString());
    emailOtpMocks.sendVerificationOtp.mockResolvedValue({ data: { status: true }, error: null });

    await renderVerifyEmailAt("/verify-email");

    fireEvent.click(screen.getByRole("button", { name: /Change email/i }));

    const emailInput = await screen.findByLabelText("Email address");
    expect(emailInput).toHaveAttribute("id", "verify-email-input");
    expect((emailInput as HTMLInputElement).value).toBe("selika1462@aluminico.com");
    expect(sessionStorage.getItem(OTP_SENT_AT_KEY)).toBeNull();

    fireEvent.change(emailInput, { target: { value: "fixed@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send verification code" }));

    await waitFor(() => {
      expect(emailOtpMocks.sendVerificationOtp).toHaveBeenCalledWith({
        email: "fixed@example.com",
        type: "email-verification",
      });
    });

    expect(await screen.findByText("fi***d@example.com")).toBeInTheDocument();
    expect(document.querySelector("#verify-email")).toBeNull();
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBe("fixed@example.com");
  });

  it("falls back to email entry if gathr_otp_sent_at exists without an email", async () => {
    sessionStorage.setItem(OTP_SENT_AT_KEY, Date.now().toString());

    await renderVerifyEmailAt("/verify-email");

    const emailInput = screen.getByLabelText("Email address");
    expect(emailInput).toHaveAttribute("id", "verify-email-input");
    expect(screen.getByRole("button", { name: "Send verification code" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify code" })).not.toBeInTheDocument();
  });

  it("verifies OTP for prefilled sessionStorage email, clears storage, and redirects to /login", async () => {
    sessionStorage.setItem(PENDING_EMAIL_KEY, "alex.mehta@example.com");
    sessionStorage.setItem(OTP_SENT_AT_KEY, Date.now().toString());
    emailOtpMocks.verifyEmail.mockResolvedValue({ data: { status: true }, error: null });

    const router = await renderVerifyEmailAt("/verify-email");
    const otpInput = document.querySelector("#otp-input") as HTMLInputElement | null;
    expect(otpInput).not.toBeNull();

    fireEvent.change(otpInput!, { target: { value: "123456" } });
    const verifyBtn = screen.getByRole("button", { name: "Verify code" });
    expect(verifyBtn).toBeEnabled();

    await act(async () => {
      fireEvent.click(verifyBtn);
    });

    expect(emailOtpMocks.verifyEmail).toHaveBeenCalledWith({
      email: "alex.mehta@example.com",
      otp: "123456",
    });
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull();
    expect(sessionStorage.getItem(OTP_SENT_AT_KEY)).toBeNull();
    expect(screen.getByText("Email verified")).toBeInTheDocument();

    await waitFor(
      () => {
        expect(router.state.location.pathname).toBe("/login");
      },
      { timeout: 3000 },
    );
  });

  it("prefills email query param on initial step and hides input after sending code", async () => {
    emailOtpMocks.sendVerificationOtp.mockResolvedValue({ data: { status: true }, error: null });

    await renderVerifyEmailAt("/verify-email?email=query@example.com");

    const initialInput = screen.getByLabelText("Email address");
    expect(initialInput).toHaveAttribute("id", "verify-email-input");
    expect((initialInput as HTMLInputElement).value).toBe("query@example.com");

    fireEvent.click(screen.getByRole("button", { name: "Send verification code" }));

    expect(await screen.findByText("qu***y@example.com")).toBeInTheDocument();
    expect(document.querySelector("#verify-email")).toBeNull();
    expect(screen.queryByRole("button", { name: /Change email/i })).toBeInTheDocument();
  });
});
