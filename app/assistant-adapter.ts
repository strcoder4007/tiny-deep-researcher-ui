import type {
  ChatModelAdapter,
  MessageTiming,
  ThreadAssistantMessagePart,
  ThreadMessage,
  ToolCallMessagePart,
} from "@assistant-ui/react";

const API_URL =
  process.env.NEXT_PUBLIC_AGENT_API_URL ?? "http://127.0.0.1:8000";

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
};

type AgentEvent = {
  type: string;
  delta?: string;
  step?: number;
  tool?: string;
  args?: Record<string, unknown>;
  error?: boolean;
  result?: string;
  answer?: string;
  errors?: string[];
  message?: string;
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
    let nextToolId = 0;
    let firstTokenTime: number | undefined;
    let totalChunks = 0;
    let serverTelemetry: AgentTelemetry | undefined;
    const toolParts = new Map<string, ToolCallPart>();
    const openByKey = new Map<string, string[]>();

    const markFirstToken = () => {
      if (firstTokenTime === undefined) {
        firstTokenTime = Date.now() - streamStartTime;
      }
    };

    const buildContent = (): ThreadAssistantMessagePart[] => {
      const content: ThreadAssistantMessagePart[] = [];
      if (reasoning) content.push({ type: "reasoning", text: reasoning });
      for (const part of toolParts.values()) content.push(part);
      if (text) content.push({ type: "text", text });
      return content;
    };

    const buildTiming = (): MessageTiming => {
      const totalStreamTime = Math.max(Date.now() - streamStartTime, 1);
      return {
        streamStartTime,
        ...(firstTokenTime !== undefined ? { firstTokenTime } : {}),
        totalStreamTime,
        ...(serverTelemetry?.output_tokens !== undefined
          ? { tokenCount: serverTelemetry.output_tokens }
          : {}),
        ...(serverTelemetry?.tokens_per_second !== undefined
          ? { tokensPerSecond: serverTelemetry.tokens_per_second }
          : {}),
        totalChunks,
        toolCallCount: toolParts.size,
      };
    };

    const snapshot = () => {
      totalChunks += 1;
      return {
        content: buildContent(),
        metadata: { timing: buildTiming() },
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
            markFirstToken();
            yield snapshot();
          } else if (event.type === "text" && event.delta) {
            text += event.delta;
            markFirstToken();
            yield snapshot();
          } else if (event.type === "tool_start") {
            startTool(event);
            yield snapshot();
          } else if (event.type === "tool_result") {
            finishTool(event);
            yield snapshot();
          } else if (event.type === "final") {
            if (event.answer) {
              text = event.answer;
            } else if (event.errors?.length) {
              text = event.errors.map((err) => `- ${err}`).join("\n");
            }
            serverTelemetry = event.telemetry;
            if (
              firstTokenTime === undefined &&
              serverTelemetry?.ttft !== undefined
            ) {
              firstTokenTime = serverTelemetry.ttft * 1000;
            }
            if (
              serverTelemetry &&
              serverTelemetry.output_tokens === undefined
            ) {
              const estimatedTokens = Math.max(
                1,
                Math.ceil((text.length + reasoning.length) / 4),
              );
              const elapsedMs = Math.max(Date.now() - streamStartTime, 1);
              const generationMs = Math.max(
                elapsedMs - (firstTokenTime ?? 0),
                1,
              );
              serverTelemetry = {
                ...serverTelemetry,
                output_tokens: estimatedTokens,
                tokens_per_second: estimatedTokens / (generationMs / 1000),
              };
            }
            yield {
              ...snapshot(),
              status: { type: "complete", reason: "stop" },
            };
            return;
          } else if (event.type === "error") {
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
