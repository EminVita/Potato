import type { AssistantMessage, Context, Tool } from "@earendil-works/pi-ai";

export type RegisteredTool = Tool & { execute(args: unknown): string | Promise<string> };
export type RequestModel = (context: Context, signal: AbortSignal) => Promise<AssistantMessage>;

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  definitions(): Tool[] {
    return Array.from(this.tools.values(), ({ name, description, parameters }) => ({
      name, description, parameters,
    }));
  }

  async execute(name: string, args: unknown): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    return tool.execute(args);
  }
}

export async function runAgent(
  prompt: string,
  registry: ToolRegistry,
  requestModel: RequestModel,
  signal: AbortSignal,
  log: (message: string) => void = console.log,
): Promise<string> {
  const context: Context = {
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    tools: registry.definitions(),
  };

  for (let round = 1; round <= 8; round++) {
    signal.throwIfAborted();
    log(`[model] round ${round}`);
    const reply = await requestModel(context, signal);
    signal.throwIfAborted();
    if (reply.stopReason !== "stop" && reply.stopReason !== "toolUse") {
      throw new Error(`Model stopped: ${reply.stopReason}`);
    }

    context.messages.push(reply);
    const calls = reply.content.filter((block) => block.type === "toolCall");
    if (calls.length === 0) {
      const answer = reply.content.filter((block) => block.type === "text")
        .map((block) => block.text).join("").trim();
      if (!answer) throw new Error("Model returned no answer");
      return answer;
    }

    for (const call of calls) {
      signal.throwIfAborted();
      log(`[tool call] ${call.name} ${JSON.stringify(call.arguments)} id=${call.id}`);
      let result: string;
      let isError = false;
      try {
        result = await registry.execute(call.name, call.arguments);
      } catch (error) {
        result = error instanceof Error ? error.message : "Tool execution failed";
        isError = true;
      }
      log(`[tool result] ${result} id=${call.id}`);
      context.messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: result }],
        isError,
        timestamp: Date.now(),
      });
    }
  }
  throw new Error("Agent reached the 8-round limit");
}
