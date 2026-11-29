import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { add, demoPrompt } from "./add.ts";
import { runAgent, ToolRegistry } from "./agent.ts";

async function main(): Promise<void> {
  const runtime = await ModelRuntime.create();
  try {
    const provider = "openai";
    const credentials = await runtime.listCredentials();
    if (!credentials.some((entry) => entry.providerId === provider && entry.type === "oauth")) {
      throw new Error("Start Pi, then run /login openai and choose Sign in with ChatGPT.");
    }

    const models = await runtime.getAvailableOfType("chat", provider);
    const modelId = process.argv[2] ?? "gpt-6.2-sol";
    const model = models.find((candidate) => candidate.id === modelId);
    if (!model) {
      throw new Error(`Unknown or unavailable model: ${modelId}. Available: ${models.map(({ id }) => id).join(", ")}`);
    }

    const registry = new ToolRegistry();
    registry.register(add);
    let sentExpectedResult = false;
    const answer = await runAgent(demoPrompt, registry, (context, signal) => {
      const reply = context.messages.findLast((message) => message.role === "assistant");
      if (reply) {
        sentExpectedResult ||= context.messages.slice(context.messages.lastIndexOf(reply) + 1)
          .some((result) => result.role === "toolResult" && !result.isError &&
            reply.content.some((call) => call.type === "toolCall" && call.name === "add" &&
              call.id === result.toolCallId && call.arguments.a === 17 && call.arguments.b === 25) &&
            result.content.some((block) => block.type === "text" && block.text === "42"));
      }
      return runtime.complete(model, context, { signal });
    }, AbortSignal.timeout(90_000));

    if (!sentExpectedResult || answer !== "42") {
      throw new Error("Demo expected a successful add result sent to the model and a final answer of 42.");
    }
    console.log(`[answer] ${answer}`);
  } finally {
    await runtime.settleCredentialWrites();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Demo failed");
  process.exitCode = 1;
});
