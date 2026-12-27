import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

export const MESSAGE_TYPES = [
  "info",
  "request_review",
  "review_approved",
  "changes_requested",
  "question",
  "answer",
  "handoff",
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export const ROLES = ["dev", "revisor"] as const;

export type Role = (typeof ROLES)[number];

/** Endereço de grupo de cada papel. */
const GROUP_OF: Record<Role, string> = { dev: "devs", revisor: "revisor" };

const GROUPS = [...Object.values(GROUP_OF), "all"];

/** Quanto antes do primeiro registro uma mensagem de grupo ainda é entregue. */
const HISTORY_WINDOW = "-7 days";

export const AGENT_ID_PATTERN = /^[a-z]+-\d+$/;

export interface Agent {
  agent_id: string;
  role: Role;
  registered_at: string;
  last_seen: string;
}

export interface Message {
  id: number;
  from_agent: string;
  to_agent: string;
  issue_number: number | null;
  message_type: MessageType;
  content: string;
  created_at: string;
}

export interface NewMessage {
  from_agent: string;
  to_agent: string;
  content: string;
  issue_number?: number;
  message_type?: MessageType;
}

export interface ReadOptions {
  agent_id: string;
  issue_number?: number;
  only_unread?: boolean;
  limit?: number;
}

const MESSAGE_COLUMNS =
  "m.id, m.from_agent, m.to_agent, m.issue_number, m.message_type, m.content, m.created_at";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  registered_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  issue_number INTEGER NULL,
  message_type TEXT NOT NULL DEFAULT 'info',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS message_acks (
  message_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  read_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (message_id, agent_id),
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);
`;

export function resolveDbPath(): string {
  return resolve(process.env.AGENT_HUB_DB_PATH || "./data/agent_hub.db");
}

export class AgentHubDb {
  readonly path: string;
  private readonly db: Database.Database;

  constructor(path: string = resolveDbPath()) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });

    this.db = new Database(path, { timeout: 5000 });
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  registerAgent(agent_id: string, role: Role): Agent {
    this.db
      .prepare(
        `INSERT INTO agents (agent_id, role) VALUES (?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET role = excluded.role, last_seen = datetime('now')`,
      )
      .run(agent_id, role);
    return this.requireAgent(agent_id);
  }

  listAgents(): Agent[] {
    return this.db.prepare("SELECT * FROM agents ORDER BY agent_id").all() as Agent[];
  }

  /** Devolve o agente registrado e marca que ele está ativo. */
  requireAgent(agent_id: string): Agent {
    const agent = this.db
      .prepare("UPDATE agents SET last_seen = datetime('now') WHERE agent_id = ? RETURNING *")
      .get(agent_id) as Agent | undefined;
    if (!agent) {
      throw new Error(`Agente "${agent_id}" não registrado. Chame register_agent primeiro.`);
    }
    return agent;
  }

  sendMessage(msg: NewMessage): number {
    this.requireAgent(msg.from_agent);
    this.requireRecipient(msg.to_agent);
    const result = this.db
      .prepare(
        `INSERT INTO messages (from_agent, to_agent, issue_number, message_type, content)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        msg.from_agent,
        msg.to_agent,
        msg.issue_number ?? null,
        msg.message_type ?? "info",
        msg.content,
      );
    return Number(result.lastInsertRowid);
  }

  readMessages({ agent_id, issue_number, only_unread = true, limit = 20 }: ReadOptions): Message[] {
    const agent = this.requireAgent(agent_id);
    const conditions = [
      "m.to_agent IN (@agent_id, @group, 'all')",
      "m.from_agent != @agent_id",
      "m.created_at >= datetime(@registered_at, @window)",
    ];
    const params: Record<string, string | number> = {
      agent_id,
      group: GROUP_OF[agent.role],
      registered_at: agent.registered_at,
      window: HISTORY_WINDOW,
      limit,
    };

    if (issue_number !== undefined) {
      conditions.push("m.issue_number = @issue_number");
      params.issue_number = issue_number;
    }
    if (only_unread) {
      conditions.push(
        `NOT EXISTS (SELECT 1 FROM message_acks a WHERE a.message_id = m.id AND a.agent_id = @agent_id)`,
      );
    }

    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m
         WHERE ${conditions.join(" AND ")}
         ORDER BY m.id ASC
         LIMIT @limit`,
      )
      .all(params) as Message[];
  }

  /** Returns how many acks were newly created by this call. */
  ackMessages(agent_id: string, message_ids: number[]): number {
    this.requireAgent(agent_id);
    const exists = this.db.prepare("SELECT 1 FROM messages WHERE id = ?");
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO message_acks (message_id, agent_id) VALUES (?, ?)",
    );

    return this.db
      .transaction(() => {
        const missing = [...new Set(message_ids)].filter((id) => !exists.get(id));
        if (missing.length > 0) {
          throw new Error(`Mensagens inexistentes: ${missing.join(", ")}`);
        }
        let acked = 0;
        for (const id of message_ids) {
          acked += insert.run(id, agent_id).changes;
        }
        return acked;
      })
      .immediate();
  }

  listIssueThread(issue_number: number, limit = 50): Message[] {
    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m
         WHERE m.issue_number = ?
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT ?`,
      )
      .all(issue_number, limit) as Message[];
  }

  private requireRecipient(to_agent: string): void {
    if (GROUPS.includes(to_agent)) return;
    const known = this.listAgents().map((agent) => agent.agent_id);
    if (!known.includes(to_agent)) {
      const options = [...GROUPS, ...known].join(", ");
      throw new Error(`Destinatário "${to_agent}" desconhecido. Use um destes: ${options}.`);
    }
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
