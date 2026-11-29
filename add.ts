import type { RegisteredTool } from "./agent.ts";

export const add: RegisteredTool = {
  name: "add",
  description: "Add two numbers.",
  parameters: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
    additionalProperties: false,
  },
  execute(args) {
    if (
      typeof args !== "object" || args === null || Object.keys(args).length !== 2 ||
      !("a" in args) || !("b" in args) ||
      typeof args.a !== "number" || typeof args.b !== "number" ||
      !Number.isFinite(args.a) || !Number.isFinite(args.b)
    ) {
      throw new Error("Expected exactly two finite numbers: a and b");
    }
    const sum = args.a + args.b;
    if (!Number.isFinite(sum)) throw new Error("Sum is outside the numeric range");
    return String(sum);
  },
};

export const demoPrompt = "Call add with a=17 and b=25. After receiving the result, reply with only the number.";
