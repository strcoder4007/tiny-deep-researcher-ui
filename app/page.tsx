"use client";

import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { agentAdapter } from "./assistant-adapter";

export default function Home() {
  const runtime = useLocalRuntime(agentAdapter);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <main className="h-dvh w-full">
        <Thread />
      </main>
    </AssistantRuntimeProvider>
  );
}
