import { beforeEach, describe, expect, it } from "vitest";
import { actions, getWorkspaceState } from "@/lib/gathr/store";
import { uploadOrchestrator } from "@/lib/gathr/upload-orchestrator";

const DEFAULT_NAME = "Mehta & Co. Accounting";

describe("workspace store isolation between accounts", () => {
  beforeEach(() => {
    uploadOrchestrator.reset();
    actions.release();
  });

  it("keeps the same user's state across navigations", () => {
    actions.bindUser("user-1");
    actions.setWorkspaceName("Asha Books");
    actions.bindUser("user-1");
    expect(getWorkspaceState().workspaceName).toBe("Asha Books");
  });

  it("discards the previous user's state and queued uploads when a different user is bound", () => {
    actions.bindUser("user-1");
    actions.setWorkspaceName("Asha Books");
    uploadOrchestrator.registerBatchFiles("11111111-1111-4111-8111-111111111111", [
      {
        documentId: "22222222-2222-4222-8222-222222222222",
        file: new File(["%PDF-1.7\n"], "user-1.pdf", { type: "application/pdf" }),
      },
    ]);
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(1);

    actions.bindUser("user-2");
    expect(getWorkspaceState().workspaceName).toBe(DEFAULT_NAME);
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(0);
  });

  it("clears everything on release (sign-out)", () => {
    actions.bindUser("user-1");
    actions.setWorkspaceName("Asha Books");
    uploadOrchestrator.registerBatchFiles("11111111-1111-4111-8111-111111111111", [
      {
        documentId: "22222222-2222-4222-8222-222222222222",
        file: new File(["%PDF-1.7\n"], "user-1.pdf", { type: "application/pdf" }),
      },
    ]);
    actions.release();
    expect(getWorkspaceState().workspaceName).toBe(DEFAULT_NAME);
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(0);
    actions.bindUser("user-2");
    expect(getWorkspaceState().workspaceName).toBe(DEFAULT_NAME);
  });
});
