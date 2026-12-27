import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const uiDir = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.AGENT_HUB_DB_PATH
  ? resolve(process.env.AGENT_HUB_DB_PATH)
  : resolve(uiDir, "..", "data", "agent_hub.db");
const port = Number(process.env.AGENT_HUB_UI_PORT || 4317);
const host = "127.0.0.1";

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

const securityHeaders = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

/**
 * Lê mensagens e confirmações. A conexão é somente leitura e dura só a consulta,
 * para não segurar o arquivo nem atrapalhar os processos MCP.
 */
function readSnapshot() {
  if (!existsSync(dbPath)) {
    return { status: "missing", dbPath, messages: [] };
  }

  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 2000 });
  try {
    db.pragma("query_only = ON");
    return db.transaction(() => {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      );
      if (!tables.has("messages")) {
        return { status: "ok", dbPath, messages: [] };
      }

      const messages = db
        .prepare(
          `SELECT id, from_agent, to_agent, issue_number, message_type, content, created_at
           FROM messages
           ORDER BY created_at ASC, id ASC`,
        )
        .all();

      const acksByMessage = new Map();
      if (tables.has("message_acks")) {
        const acks = db
          .prepare("SELECT message_id, agent_id, read_at FROM message_acks ORDER BY read_at, agent_id")
          .all();
        for (const { message_id, agent_id, read_at } of acks) {
          if (!acksByMessage.has(message_id)) acksByMessage.set(message_id, []);
          acksByMessage.get(message_id).push({ agent_id, read_at });
        }
      }

      return {
        status: "ok",
        dbPath,
        messages: messages.map((m) => ({ ...m, acks: acksByMessage.get(m.id) ?? [] })),
      };
    })();
  } finally {
    db.close();
  }
}

function send(req, res, status, type, body, extra = {}) {
  res.writeHead(status, { ...securityHeaders, "Content-Type": type, ...extra });
  res.end(req.method === "HEAD" ? undefined : body);
}

const server = createServer((req, res) => {
  const actualPort = server.address().port;
  const allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
  if (!allowedHosts.includes(req.headers.host)) {
    return send(req, res, 403, "text/plain; charset=utf-8", "Host não permitido.");
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(req, res, 405, "text/plain; charset=utf-8", "Método não permitido.", {
      Allow: "GET, HEAD",
    });
  }

  const path = (req.url ?? "/").split("?")[0];

  if (path === "/api/messages") {
    try {
      const body = JSON.stringify(readSnapshot());
      const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ...securityHeaders, ETag: etag });
        return res.end();
      }
      return send(req, res, 200, "application/json; charset=utf-8", body, { ETag: etag });
    } catch (error) {
      console.error(`Falha ao ler o banco: ${error.message}`);
      return send(
        req,
        res,
        503,
        "application/json; charset=utf-8",
        JSON.stringify({ status: "error", dbPath, error: error.message }),
      );
    }
  }

  if (Object.hasOwn(assets, path)) {
    const [file, type] = assets[path];
    return send(req, res, 200, type, readFileSync(join(uiDir, file)));
  }

  send(req, res, 404, "text/plain; charset=utf-8", "Não encontrado.");
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`A porta ${port} já está em uso. Defina outra com AGENT_HUB_UI_PORT.`);
  } else {
    console.error(error.message);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Página de mensagens em http://${host}:${server.address().port}`);
  console.log(`Banco (somente leitura): ${dbPath}`);
  if (!existsSync(dbPath)) {
    console.log("O banco ainda não existe. A página vai mostrar as mensagens quando ele for criado.");
  }
  console.log("Pressione Ctrl+C para encerrar.");
});
