import "./env.js";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isRelated } from "./check.js";

type ToolCall = {
  id: string;
  function: { name: string; arguments: string };
};

type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

type CompletionMessage = {
  content?: string | null;
  tool_calls?: ToolCall[];
};

const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL } = process.env;
if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) {
  console.error("Set LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL in .env before starting chat.");
  process.exit(1);
}

const endpoint = `${LLM_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
const writeTools = new Set(["create_customer", "update_customer_phone", "create_order"]);
const restrictedMessage =
  "Access Restricted: This question is outside the scope of the connected MCP database. " +
  "I can only answer questions using authorized MCP tools and database information.";

let muted = false;
const output = new Writable({
  write(chunk, _encoding, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: true });
const username = (await rl.question("Username: ")).trim();
process.stdout.write("Password: ");
muted = true;
const password = await rl.question("");
muted = false;
process.stdout.write("\n");

const mcp = new Client({ name: "northwind-chat", version: "1.0.0" });
try {
  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/index.ts"],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...getDefaultEnvironment(), MCP_USER: username, MCP_PASSWORD: password },
  }));
} catch {
  console.error("Login failed or the MCP server could not start.");
  rl.close();
  process.exit(1);
}

const availableTools = (await mcp.listTools()).tools.filter(tool => tool.name !== "check_question");
const allowedToolNames = new Set(availableTools.map(tool => tool.name));
const tools = availableTools.map(tool => ({
  type: "function" as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  },
}));

async function requestCompletion(messages: ChatMessage[]): Promise<CompletionMessage> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({ model: LLM_MODEL, temperature: 0, messages, tools }),
    });

    if (res.status === 429 && attempt < 3) {
      const wait = Number(res.headers.get("retry-after")) || 7;
      console.log(`Rate limited; retrying in ${wait} seconds.`);
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`LLM request failed with HTTP ${res.status}`);
    const data = await res.json() as {
      choices?: Array<{ message?: CompletionMessage }>;
    };
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error("LLM returned an invalid response");
    return message;
  }
}

const messages: ChatMessage[] = [{
  role: "system",
  content:
    "Answer only questions about the Northwind database using the provided tools. " +
    "Never use web search, browsing, external sources, or general knowledge. Never invent data. " +
    "For database questions, call a data tool before answering and base the answer on its result. " +
    "Reply in the user's language.",
}];
const asked: string[] = [];

console.log('Type your question ("exit" to quit)');
while (true) {
  const question = (await rl.question("\n> ")).trim();
  if (question.toLowerCase() === "exit") break;
  if (!question) continue;

  const start = messages.length;
  const askedStart = asked.length;
  const history = asked.slice(-3);
  try {
    if (!(await isRelated(question, history))) {
      console.log(restrictedMessage);
      continue;
    }

    asked.push(question);
    messages.push({ role: "user", content: question });
    let successfulToolCall = false;
    let cancelled = false;
    let answered = false;

    for (let step = 0; step < 6; step++) {
      const completion = await requestCompletion(messages);
      const toolCalls = completion.tool_calls ?? [];

      if (toolCalls.length === 0) {
        if (successfulToolCall && completion.content) {
          console.log(completion.content);
        } else {
          console.log("I couldn't verify an answer using the Northwind database.");
        }
        answered = true;
        break;
      }

      messages.push({
        role: "assistant",
        content: completion.content ?? "",
        tool_calls: toolCalls,
      });

      const plans = toolCalls.map(call => {
        if (!allowedToolNames.has(call.function.name)) {
          throw new Error(`The model requested an unavailable tool: ${call.function.name}`);
        }
        const args: unknown = JSON.parse(call.function.arguments || "{}");
        if (!args || typeof args !== "object" || Array.isArray(args)) {
          throw new Error(`Invalid arguments for tool ${call.function.name}`);
        }
        const guardedArgs = args as Record<string, unknown>;
        guardedArgs.question = question;
        guardedArgs.history = history;
        return { call, args: guardedArgs };
      });

      for (const { call, args } of plans) {
        if (writeTools.has(call.function.name)) {
          const confirmation = (await rl.question(
            `${call.function.name} ${JSON.stringify(args)} - proceed? (y/n) `,
          )).trim().toLowerCase();
          if (confirmation !== "y") {
            cancelled = true;
            break;
          }
        }
      }
      if (cancelled) {
        console.log("Cancelled. No tools in this batch were run.");
        break;
      }

      for (const { call, args } of plans) {
        const result = await mcp.callTool({ name: call.function.name, arguments: args });
        const parts: unknown[] = Array.isArray(result.content) ? result.content : [];
        const text = parts
          .map((item: unknown) => {
            if (
              item &&
              typeof item === "object" &&
              "type" in item &&
              item.type === "text" &&
              "text" in item &&
              typeof item.text === "string"
            ) return item.text;
            return JSON.stringify(item);
          })
          .join("\n")
          .slice(0, 8000);
        if (!result.isError) successfulToolCall = true;
        messages.push({ role: "tool", tool_call_id: call.id, content: text });
      }
    }

    if (cancelled) {
      messages.length = start;
      asked.length = askedStart;
    }
    else if (!answered) console.log("I couldn't complete a verified Northwind database answer.");
  } catch (error) {
    messages.length = start;
    asked.length = askedStart;
    console.error(error instanceof Error ? error.message : "The request failed.");
  }
}

rl.close();
await mcp.close();
