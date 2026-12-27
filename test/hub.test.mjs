import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AgentHubDb } from "../dist/db.js";

const pasta = mkdtempSync(join(tmpdir(), "hub-"));
const db = new AgentHubDb(join(pasta, "hub.db"));
after(() => {
  db.close();
  rmSync(pasta, { recursive: true, force: true });
});

db.registerAgent("claude-1", "dev");
db.registerAgent("claude-2", "dev");
db.registerAgent("grok-1", "revisor");

const enviar = (from_agent, to_agent) => db.sendMessage({ from_agent, to_agent, content: to_agent });
const lidas = (agent_id) => db.readMessages({ agent_id }).map((m) => m.content);

test("entrega mensagem direta, do grupo e geral", () => {
  enviar("grok-1", "claude-1");
  enviar("grok-1", "devs");
  enviar("claude-1", "revisor");
  enviar("grok-1", "all");

  assert.deepEqual(lidas("claude-1"), ["claude-1", "devs", "all"]);
  assert.deepEqual(lidas("claude-2"), ["devs", "all"]);
  assert.deepEqual(lidas("grok-1"), ["revisor"]);
});

test("a confirmação de um agente não esconde a mensagem dos outros", () => {
  const ids = db.readMessages({ agent_id: "claude-1" }).map((m) => m.id);
  db.ackMessages("claude-1", ids);

  assert.deepEqual(lidas("claude-1"), []);
  assert.deepEqual(lidas("claude-2"), ["devs", "all"]);
});

test("recusa quem não se registrou e destinatário desconhecido", () => {
  assert.throws(() => enviar("claude-9", "all"), /não registrado/);
  assert.throws(() => lidas("claude-9"), /não registrado/);
  assert.throws(() => enviar("claude-1", "claude-9"), /desconhecido/);
});
