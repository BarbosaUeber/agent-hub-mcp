#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_ID_PATTERN, AgentHubDb, MESSAGE_TYPES, ROLES, type Message } from "./db.js";

const POLL_MS = 2000;

const agentId = z
  .string()
  .trim()
  .regex(AGENT_ID_PATTERN, "Use o formato ferramenta-número, como claude-1.");
const issueNumber = z.number().int().positive();
const limit = (fallback: number) =>
  z.number().int().positive().default(fallback).describe(`Máximo de mensagens retornadas (padrão ${fallback})`);

const sendMessageSchema = {
  from_agent: agentId.describe("Seu id, o mesmo usado em register_agent"),
  to_agent: z.string().trim().min(1).describe("Id de um agente registrado, 'devs', 'revisor' ou 'all'"),
  content: z.string().min(1).describe("Conteúdo da mensagem"),
  issue_number: issueNumber.optional().describe("Número da issue relacionada"),
  message_type: z.enum(MESSAGE_TYPES).default("info").describe("Tipo da mensagem (padrão info)"),
};

const readMessagesSchema = {
  agent_id: agentId.describe("Id do agente que está lendo a caixa de entrada"),
  issue_number: issueNumber.optional().describe("Filtra por uma issue específica"),
  only_unread: z.boolean().default(true).describe("Se true, retorna só mensagens ainda não confirmadas por este agente"),
  limit: limit(20),
};

const ackMessagesSchema = {
  agent_id: agentId.describe("Id do agente que leu as mensagens"),
  message_ids: z.array(z.number().int().positive()).min(1).describe("Ids das mensagens lidas"),
};

const listIssueThreadSchema = {
  issue_number: issueNumber.describe("Número da issue"),
  limit: limit(50),
};

const registerAgentSchema = {
  agent_id: agentId.describe("Seu id, como claude-1, grok-1 ou antigravity-1"),
  role: z.enum(ROLES).describe("Seu papel: dev ou revisor"),
};

const waitForMessagesSchema = {
  agent_id: readMessagesSchema.agent_id,
  issue_number: readMessagesSchema.issue_number,
  limit: readMessagesSchema.limit,
  timeout_seconds: z
    .number()
    .int()
    .positive()
    .max(600)
    .default(50)
    .describe("Quanto esperar (padrão 50 s; aumente só se o seu cliente aguentar)"),
};

function json(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function messageList(messages: Message[]): CallToolResult {
  return json({ count: messages.length, messages });
}

const db = new AgentHubDb();
const server = new McpServer({ name: "agent-hub-mcp", version: "0.2.0" });

server.registerTool(
  "register_agent",
  {
    title: "Registrar agente",
    description:
      "Registra o seu id e papel. Chame ao iniciar, antes de enviar ou ler mensagens. Registrar de novo só atualiza o papel.",
    inputSchema: registerAgentSchema,
    annotations: { idempotentHint: true },
  },
  async ({ agent_id, role }) => json({ agent: db.registerAgent(agent_id, role), agents: db.listAgents() }),
);

server.registerTool(
  "list_agents",
  {
    title: "Listar agentes",
    description: "Lista os agentes registrados, o papel e a última atividade de cada um.",
    annotations: { readOnlyHint: true },
  },
  async () => json({ agents: db.listAgents() }),
);

server.registerTool(
  "send_message",
  {
    title: "Enviar mensagem",
    description: "Envia uma mensagem para um agente, para um grupo (devs, revisor) ou para todos (all).",
    inputSchema: sendMessageSchema,
  },
  async (args) => {
    const id = db.sendMessage(args);
    return json({ id, confirmation: `Mensagem ${id} enviada de ${args.from_agent} para ${args.to_agent}.` });
  },
);

server.registerTool(
  "read_messages",
  {
    title: "Ler mensagens",
    description:
      "Lista mensagens para o agente, para o grupo dele ou para todos, excluindo as enviadas por ele mesmo. Não marca como lidas; use ack_messages depois.",
    inputSchema: readMessagesSchema,
    annotations: { readOnlyHint: true },
  },
  async (args) => messageList(db.readMessages(args)),
);

server.registerTool(
  "wait_for_messages",
  {
    title: "Esperar mensagens",
    description:
      "Aguarda até haver mensagem não lida para o agente ou o prazo vencer (count 0). Não marca como lidas.",
    inputSchema: waitForMessagesSchema,
    annotations: { readOnlyHint: true },
  },
  async ({ timeout_seconds, ...args }, { signal }) => {
    const deadline = Date.now() + timeout_seconds * 1000;
    let messages = db.readMessages(args);
    while (messages.length === 0 && Date.now() < deadline) {
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), undefined, { signal });
      messages = db.readMessages(args);
    }
    return messageList(messages);
  },
);

server.registerTool(
  "ack_messages",
  {
    title: "Confirmar leitura",
    description:
      "Marca mensagens como lidas pelo agente. Retorna quantas foram confirmadas agora; mensagens já confirmadas são ignoradas.",
    inputSchema: ackMessagesSchema,
    annotations: { idempotentHint: true },
  },
  async ({ agent_id, message_ids }) => {
    const acked = db.ackMessages(agent_id, message_ids);
    const already_acked = new Set(message_ids).size - acked;
    return json({ acked, already_acked });
  },
);

server.registerTool(
  "list_issue_thread",
  {
    title: "Histórico da issue",
    description: "Lista o histórico de mensagens de uma issue em ordem cronológica, de todos os remetentes e destinatários.",
    inputSchema: listIssueThreadSchema,
    annotations: { readOnlyHint: true },
  },
  async ({ issue_number, limit }) => messageList(db.listIssueThread(issue_number, limit)),
);

function shutdown(): void {
  db.close();
  process.exit(0);
}

process.stdin.on("end", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await server.connect(new StdioServerTransport());
console.error(`agent-hub-mcp pronto (banco: ${db.path})`);
