import type {
  ChatModelAdapter,
  MessageTiming,
  ThreadAssistantMessagePart,
  ThreadMessage,
  ToolCallMessagePart,
} from "@assistant-ui/react";

export const API_URL =
  process.env.NEXT_PUBLIC_AGENT_API_URL ?? "http://127.0.0.1:8000";
export const APPROVAL_EVENT = "agent-approval-request";
export const APPROVAL_CLEAR_EVENT = "agent-approval-clear";

export type ApprovalRequest = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
};

type BackendMessage = {
  role: "user" | "assistant";
  text: string;
};

const toBackendMessages = (
  messages: readonly ThreadMessage[],
): BackendMessage[] =>
  messages.flatMap((message) => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    return [{ role: message.role, text }];
  });

type AgentTelemetry = {
  ttft?: number;
  tokens_per_second?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  llm_elapsed?: number;
  run_elapsed?: number;
  context_used?: number;
  context_total?: number;
};

type ContextUsage = {
  used: number;
  total: number;
};

type AgentEvent = {
  type: string;
  id?: string;
  delta?: string;
  step?: number;
  tool?: string;
  args?: Record<string, unknown>;
  error?: boolean;
  result?: string;
  answer?: string;
  errors?: string[];
  message?: string;
  context?: { used?: number; total?: number };
  telemetry?: AgentTelemetry;
};

type ToolCallPart = ToolCallMessagePart;

const baseKey = (event: AgentEvent) =>
  `${event.step ?? 0}:${event.tool ?? ""}:${JSON.stringify(event.args ?? {})}`;

export const agentAdapter: ChatModelAdapter = {
  async *run({ messages, abortSignal }) {
    const streamStartTime = Date.now();
    const response = await fetch(`${API_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: toBackendMessages(messages) }),
      signal: abortSignal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`Agent API error: ${response.status} ${response.statusText}`);
    }

    let reasoning = "";
    let text = "";
    let streamedChars = 0;
    let nextToolId = 0;
    let firstTokenTime: number | undefined;
    let lastTokenAt: number | undefined;
    let activeGenerationMs = 0;
    let totalChunks = 0;
    let serverTelemetry: AgentTelemetry | undefined;
    let serverContext: ContextUsage | undefined;
    const toolParts = new Map<string, ToolCallPart>();
    const openByKey = new Map<string, string[]>();

    const markToken = () => {
      const now = Date.now();
      if (firstTokenTime === undefined) {
        firstTokenTime = now - streamStartTime;
      }
      if (lastTokenAt !== undefined) {
        activeGenerationMs += now - lastTokenAt;
      }
      lastTokenAt = now;
    };

    const resetTokenClock = () => {
      lastTokenAt = undefined;
    };

    const buildContent = (): ThreadAssistantMessagePart[] => {
      const content: ThreadAssistantMessagePart[] = [];
      if (reasoning) content.push({ type: "reasoning", text: reasoning });
      for (const part of toolParts.values()) content.push(part);
      if (text) content.push({ type: "text", text });
      return content;
    };

    const buildTiming = (isFinal = false): MessageTiming => {
      const now = Date.now();
      const totalStreamTime = Math.max(now - streamStartTime, 1);
      const contentChars =
        (streamedChars || text.length) + reasoning.length;
      const estimatedTokens =
        contentChars > 0 ? Math.max(1, Math.ceil(contentChars / 4)) : undefined;
      const serverTokens = serverTelemetry?.output_tokens;
      const tokenCount =
        serverTokens !== undefined && serverTokens > 0
          ? serverTokens
          : isFinal
            ? estimatedTokens
            : undefined;
      const generationMs =
        activeGenerationMs > 0
          ? activeGenerationMs
          : Math.max(totalStreamTime - (firstTokenTime ?? 0), 1);
      const serverTps = serverTelemetry?.tokens_per_second;
      const tokensPerSecond =
        typeof serverTps === "number" &&
        Number.isFinite(serverTps) &&
        serverTps > 0
          ? serverTps
          : isFinal && tokenCount !== undefined
            ? tokenCount / (generationMs / 1000)
            : undefined;
      return {
        streamStartTime,
        ...(firstTokenTime !== undefined ? { firstTokenTime } : {}),
        totalStreamTime,
        ...(tokenCount !== undefined ? { tokenCount } : {}),
        ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
        totalChunks,
        toolCallCount: toolParts.size,
      };
    };

    const snapshot = (isFinal = false) => {
      totalChunks += 1;
      return {
        content: buildContent(),
        metadata: {
          timing: buildTiming(isFinal),
          ...(isFinal && serverContext
            ? { custom: { context: serverContext } }
            : {}),
        },
      };
    };

    const startTool = (event: AgentEvent) => {
      const toolCallId = `call-${nextToolId++}`;
      const key = baseKey(event);
      const queue = openByKey.get(key) ?? [];
      queue.push(toolCallId);
      openByKey.set(key, queue);
      const args = (event.args ?? {}) as ToolCallMessagePart["args"];
      toolParts.set(toolCallId, {
        type: "tool-call",
        toolCallId,
        toolName: event.tool ?? "tool",
        args,
        argsText: JSON.stringify(args),
      });
    };

    const finishTool = (event: AgentEvent) => {
      const key = baseKey(event);
      const queue = openByKey.get(key);
      let toolCallId = queue?.shift();
      if (!toolCallId) {
        toolCallId = `call-${nextToolId++}`;
        const args = (event.args ?? {}) as ToolCallMessagePart["args"];
        toolParts.set(toolCallId, {
          type: "tool-call",
          toolCallId,
          toolName: event.tool ?? "tool",
          args,
          argsText: JSON.stringify(args),
        });
      }
      const part = toolParts.get(toolCallId);
      if (!part) return;
      toolParts.set(toolCallId, {
        ...part,
        result: event.result ?? "",
        isError: Boolean(event.error),
      });
    };

    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = "";

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line) continue;

          let event: AgentEvent;
          try {
            event = JSON.parse(line) as AgentEvent;
          } catch {
            continue;
          }

          if (event.type === "reasoning" && event.delta) {
            reasoning += event.delta;
            markToken();
            yield snapshot();
          } else if (event.type === "text" && event.delta) {
            text += event.delta;
            streamedChars += event.delta.length;
            markToken();
            yield snapshot();
          } else if (event.type === "tool_start") {
            resetTokenClock();
            // Any prose streamed before a tool call was a progress note or a
            // mis-streamed tool payload, not the final answer; drop it so raw
            // tool JSON never lingers in the message.
            text = "";
            streamedChars = 0;
            startTool(event);
            yield snapshot();
          } else if (event.type === "tool_result") {
            resetTokenClock();
            finishTool(event);
            yield snapshot();
          } else if (event.type === "approval_request") {
            const detail: ApprovalRequest = {
              id: event.id ?? "",
              tool: event.tool ?? "tool",
              args: event.args ?? {},
            };
            window.dispatchEvent(
              new CustomEvent(APPROVAL_EVENT, { detail }),
            );
            yield snapshot();
          } else if (event.type === "final") {
            resetTokenClock();
            window.dispatchEvent(new CustomEvent(APPROVAL_CLEAR_EVENT));
            if (event.answer) {
              text = event.answer;
            } else if (event.errors?.length) {
              text = event.errors.map((err) => `- ${err}`).join("\n");
            }
            serverTelemetry = event.telemetry;
            const used = event.context?.used ?? serverTelemetry?.context_used;
            const total = event.context?.total ?? serverTelemetry?.context_total;
            if (
              typeof used === "number" &&
              typeof total === "number" &&
              total > 0
            ) {
              serverContext = { used, total };
            }
            if (
              firstTokenTime === undefined &&
              serverTelemetry?.ttft !== undefined
            ) {
              firstTokenTime = serverTelemetry.ttft * 1000;
            }
            yield {
              ...snapshot(true),
              status: { type: "complete", reason: "stop" },
            };
            return;
          } else if (event.type === "error") {
            window.dispatchEvent(new CustomEvent(APPROVAL_CLEAR_EVENT));
            throw new Error(event.message ?? "Agent run failed");
          }
        }
      }
    } catch (error) {
      if (abortSignal.aborted) return;
      throw error;
    } finally {
      reader.releaseLock();
    }
  },
};
