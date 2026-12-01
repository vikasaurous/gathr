/**
 * Better Auth catch-all API route.
 *
 * Mounts all Better Auth endpoints under /api/auth/* using TanStack Start's
 * file-based server handler API (server.handlers). This is the correct
 * approach for this TanStack Start version — createServerFileRoute does not
 * exist in the installed package.
 *
 * The $ segment catches every sub-path:
 *   /api/auth/sign-up/email
 *   /api/auth/sign-in/email
 *   /api/auth/sign-out
 *   /api/auth/session
 *   etc.
 */
import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";
import { methodNotAllowedResponse } from "@/lib/server/documents";
import { toSafeErrorResponse } from "@/lib/server/env";

async function handleAuthRequest(request: Request): Promise<Response> {
  try {
    return await auth.handler(request);
  } catch (error) {
    return toSafeErrorResponse(error, "[api/auth]");
  }
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: async ({ request }) => handleAuthRequest(request),
      POST: async ({ request }) => handleAuthRequest(request),
      ANY: () => methodNotAllowedResponse("GET, POST"),
    },
  },
});
