import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { add, demoPrompt } from "./add.ts";
import { runAgent, ToolRegistry } from "./agent.ts";

test("passes 17 + 25 through the tool and returns 42", async () => {
  const registry = new ToolRegistry();
  registry.register(add);
  let rounds = 0;
  const answer = await runAgent(demoPrompt, registry, async (context) => {
    rounds++;
    const message = {
      role: "assistant",
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: Date.now(),
    } as const;
    assert.equal(context.tools?.[0]?.name, "add");
    assert.equal("execute" in context.tools![0], false);
    if (rounds === 1) {
      assert.deepEqual(context.messages.map(({ role }) => role), ["user"]);
      return {
        ...message,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_add", name: "add", arguments: { a: 17, b: 25 } }],
      } satisfies AssistantMessage;
    }
    assert.deepEqual(context.messages.map(({ role }) => role), ["user", "assistant", "toolResult"]);
    const result = context.messages[2];
    assert.equal(result.role, "toolResult");
    assert.equal(result.toolCallId, "call_add");
    assert.equal(result.isError, false);
    assert.deepEqual(result.content, [{ type: "text", text: "42" }]);
    return {
      ...message, stopReason: "stop", content: [{ type: "text", text: "42" }],
    } satisfies AssistantMessage;
  }, AbortSignal.timeout(1000));
  assert.equal(rounds, 2);
  assert.equal(answer, "42");
});
