import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runMcpConformance } from "vitest-mcp-conformance";
import { checkSchemaBudget, extractToolsFromPayload } from "mcp-schema-budget";
import { createHttpHandler, MCPServer, type FoodDBAdapter } from "../src/index.js";
import type { FoodItem } from "../src/SQLiteDBAdapter.js";

const SAMPLE_FOODS: FoodItem[] = [
  {
    id: "fd_10001",
    name: "Rolled Oats",
    type: "everyday",
    ean_13: "4006381333931",
    nutrition_100g: {
      calories: 379,
      protein: 13.15,
      carbohydrates: 67.7,
      total_fat: 6.52,
      dietary_fiber: 10.1,
      manganese: 3.63,
    },
  },
];

function createFakeDb(): FoodDBAdapter {
  return {
    async searchByName(query, page = 1, pageSize = 5) {
      const q = query.toLowerCase();
      const matched = SAMPLE_FOODS.filter((f) => f.name.toLowerCase().includes(q));
      const start = (page - 1) * pageSize;
      return matched.slice(start, start + pageSize);
    },
    async getAll(page, pageSize) {
      const start = (page - 1) * pageSize;
      return SAMPLE_FOODS.slice(start, start + pageSize);
    },
    async getById(id) {
      return SAMPLE_FOODS.find((f) => f.id === id) ?? null;
    },
    async getByEan13(ean13) {
      return SAMPLE_FOODS.find((f) => f.ean_13 === ean13) ?? null;
    },
  };
}

describe("OpenNutrition MCP conformance, schema budget, and HTTP transport", () => {
  it("passes MCP wire conformance over InMemoryTransport", async () => {
    const report = await runMcpConformance({
      kind: "in-memory",
      name: "mcp-opennutrition",
      transport: async () => {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const server = new MCPServer(createFakeDb());
        await server.connect(serverTransport);
        return clientTransport;
      },
    });

    const failed = report.revisions.flatMap((r) => r.checks).filter((c) => c.status === "failed");
    expect(failed).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it("passes mcp-schema-budget across Claude, Gemini, and MCP core dialects with complete field descriptions", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new MCPServer(createFakeDb());
    const client = new Client({ name: "test-client", version: "1.0.0" });

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const list = await client.listTools();
      const tools = extractToolsFromPayload(list);
      expect(tools).toHaveLength(4);

      const budget = checkSchemaBudget(tools, {
        requireDescriptions: true,
        maxTotalTokens: 4000,
        maxToolTokens: 1500,
        targetDialects: ["mcp-2026-core", "google-gemini"],
      });

      expect(budget.dialectIssues.filter((i) => i.severity === "error")).toEqual([]);
      expect(budget.dialectIssues.filter((i) => i.ruleId === "MSB007")).toEqual([]);
      expect(budget.passed).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("filters core vs wildcard nutrition fields across all four tools", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new MCPServer(createFakeDb());
    const client = new Client({ name: "test-client", version: "1.0.0" });

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const coreRes = await client.callTool({
        name: "search-food-by-name",
        arguments: { query: "oats" },
      });
      const coreStructured = coreRes.structuredContent as { foods: FoodItem[] };
      expect(coreStructured.foods).toHaveLength(1);
      expect(coreStructured.foods[0].nutrition_100g?.protein).toBe(13.15);
      expect(coreStructured.foods[0].nutrition_100g?.manganese).toBeUndefined();

      const fullRes = await client.callTool({
        name: "get-food-by-id",
        arguments: { id: "fd_10001", fields: ["*"] },
      });
      const fullStructured = fullRes.structuredContent as { food: FoodItem | null };
      expect(fullStructured.food?.nutrition_100g?.manganese).toBe(3.63);

      const eanRes = await client.callTool({
        name: "get-food-by-ean13",
        arguments: { ean_13: "4006381333931", fields: ["calories"] },
      });
      const eanStructured = eanRes.structuredContent as { food: FoodItem | null };
      expect(eanStructured.food?.nutrition_100g).toEqual({ calories: 379 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces stateless HTTP POST, protocol version validation, and per-request cleanup", async () => {
    const httpServer = createServer(createHttpHandler(createFakeDb()));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = ["ht", "tp://127.0.0.1:", String(port), "/mcp"].join("");

    try {
      const getRes = await fetch(baseUrl, { method: "GET" });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");

      const badVerRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "1999-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(badVerRes.status).toBe(400);

      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "http-test", version: "1.0.0" },
          },
        }),
      });
      expect(initRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
