"use client";

import { useEffect, useState } from "react";
import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { Button } from "@/components/ui/button";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import {
  API_URL,
  APPROVAL_CLEAR_EVENT,
  APPROVAL_EVENT,
  agentAdapter,
  type ApprovalRequest,
} from "./assistant-adapter";

export default function Home() {
  const runtime = useLocalRuntime(agentAdapter);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);

  useEffect(() => {
    const onRequest = (event: Event) => {
      setApproval((event as CustomEvent<ApprovalRequest>).detail);
    };
    const onClear = () => setApproval(null);
    window.addEventListener(APPROVAL_EVENT, onRequest);
    window.addEventListener(APPROVAL_CLEAR_EVENT, onClear);
    return () => {
      window.removeEventListener(APPROVAL_EVENT, onRequest);
      window.removeEventListener(APPROVAL_CLEAR_EVENT, onClear);
    };
  }, []);

  const decide = async (approved: boolean) => {
    if (!approval) return;
    const id = approval.id;
    setApproval(null);
    try {
      await fetch(`${API_URL}/api/approvals/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved }),
      });
    } catch {
      // The stream will report an error if the approval could not be sent.
    }
  };

  const detail = approval
    ? String(approval.args.code ?? approval.args.command ?? JSON.stringify(approval.args))
    : "";

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <main className="relative h-dvh w-full">
        <Thread />
        {approval && (
          <div className="bg-background border-border fixed inset-x-4 bottom-24 z-50 mx-auto max-w-xl rounded-xl border p-4 shadow-lg">
            <div className="mb-2 text-sm font-medium">
              Approve code execution: {approval.tool}
            </div>
            <pre className="bg-muted max-h-48 overflow-auto rounded p-2 text-xs whitespace-pre-wrap">
              {detail}
            </pre>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => decide(false)}>
                Deny
              </Button>
              <Button size="sm" onClick={() => decide(true)}>
                Allow
              </Button>
            </div>
          </div>
        )}
      </main>
    </AssistantRuntimeProvider>
  );
}
