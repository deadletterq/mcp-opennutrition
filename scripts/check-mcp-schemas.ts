import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkSchemaBudget, extractToolsFromPayload, formatMarkdownPrReport } from "mcp-schema-budget";
import { MCPServer, type FoodDBAdapter } from "../src/index.js";

const stubDb: FoodDBAdapter = {
  searchByName: async () => [],
  getAll: async () => [],
  getById: async () => null,
  getByEan13: async () => null,
};

async function run() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new MCPServer(stubDb);
  const client = new Client({ name: "schema-budget-audit", version: "1.0.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const listResult = await client.listTools();
    const tools = extractToolsFromPayload(listResult);
    const report = checkSchemaBudget(tools, {
      requireDescriptions: true,
      maxTotalTokens: 4000,
      maxToolTokens: 1500,
      targetDialects: ["mcp-2026-core", "google-gemini"],
    });
    const markdown = formatMarkdownPrReport(report);
    console.log(markdown);

    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
    }

    if (!report.passed) {
      process.exitCode = 1;
    }
  } finally {
    await client.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
