const REFRESH_MS = 3000;

const TYPE_LABELS = {
  info: "Informação",
  request_review: "Pedido de revisão",
  review_approved: "Revisão aprovada",
  changes_requested: "Mudanças solicitadas",
  question: "Pergunta",
  answer: "Resposta",
  handoff: "Passagem de tarefa",
};

const $ = (id) => document.getElementById(id);

const state = {
  loaded: false,
  status: "ok",
  dbPath: "",
  messages: [],
  etag: null,
  live: true,
  timer: null,
  inFlight: false,
  knownIds: null,
  newIds: new Set(),
  lastUpdate: null,
  failed: false,
};

const nodes = new Map();
const bubbles = new Map();

const BROADCAST = new Set(["all", "devs", "revisor"]);
let lastChat = "";

const dateFormat = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

const clockFormat = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

/** O SQLite grava datetime('now') em UTC, sem fuso. */
function parseUtc(value) {
  const text = String(value);
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)
    ? `${text.replace(" ", "T")}Z`
    : text;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDate(value) {
  const date = parseUtc(value);
  return date ? dateFormat.format(date) : String(value);
}

function timeEl(value) {
  const date = parseUtc(value);
  return el("time", {
    datetime: date ? date.toISOString() : String(value),
    title: `${value} UTC`,
    text: formatDate(value),
  });
}

function typeLabel(type) {
  return TYPE_LABELS[type] ? `${TYPE_LABELS[type]} (${type})` : type;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function currentThread() {
  const match = /^#issue\/(-?\d+)$/.exec(location.hash);
  return match ? Number(match[1]) : null;
}

function isDirect(m) {
  return m.from_agent !== m.to_agent && !BROADCAST.has(m.to_agent) && !BROADCAST.has(m.from_agent);
}

function pairKey(a, b) {
  return JSON.stringify([a, b].sort());
}

function chatHref(key) {
  const [a, b] = JSON.parse(key);
  return `#chat/${encodeURIComponent(a)}/${encodeURIComponent(b)}`;
}

function conversations() {
  const pairs = new Map();
  for (const m of state.messages) {
    if (!isDirect(m)) continue;
    const key = pairKey(m.from_agent, m.to_agent);
    const pair = pairs.get(key) ?? { key, count: 0, last: m };
    pair.count += 1;
    pair.last = m;
    pairs.set(key, pair);
  }
  return [...pairs.values()].sort(
    (x, y) => y.last.created_at.localeCompare(x.last.created_at) || y.last.id - x.last.id,
  );
}

/** Devolve null fora do chat; no chat, a chave do par escolhido ou "" se não houver. */
function currentChat(pairs) {
  const hash = location.hash;
  if (hash !== "#chat" && !hash.startsWith("#chat/")) return null;
  const parts = hash.split("/");
  if (parts.length === 3) {
    try {
      const key = pairKey(decodeURIComponent(parts[1]), decodeURIComponent(parts[2]));
      if (pairs.some((p) => p.key === key)) return key;
    } catch {
      // Endereço malformado: cai na conversa padrão.
    }
  }
  if (pairs.some((p) => p.key === lastChat)) return lastChat;
  return pairs[0]?.key ?? "";
}

function setOptions(select, options) {
  const signature = JSON.stringify(options);
  if (select.dataset.signature === signature) return;
  const previous = select.value;
  select.replaceChildren(...options.map(([value, label]) => el("option", { value, text: label })));
  select.dataset.signature = signature;
  if (options.some(([value]) => value === previous)) select.value = previous;
}

function issueCounts() {
  const counts = new Map();
  for (const m of state.messages) {
    if (m.issue_number !== null) counts.set(m.issue_number, (counts.get(m.issue_number) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[0] - a[0]);
}

function updateFilters() {
  const issues = issueCounts();
  const issueOptions = [["", "Todas as issues"], ...issues.map(([n]) => [String(n), `Issue #${n}`])];
  if (state.messages.some((m) => m.issue_number === null)) issueOptions.push(["none", "Sem issue"]);
  setOptions($("filter-issue"), issueOptions);

  const agents = new Set();
  const types = new Set();
  for (const m of state.messages) {
    agents.add(m.from_agent);
    agents.add(m.to_agent);
    types.add(m.message_type);
  }
  setOptions($("filter-agent"), [
    ["", "Todos os agentes"],
    ...[...agents].sort().map((a) => [a, a]),
  ]);
  setOptions($("filter-type"), [
    ["", "Todos os tipos"],
    ...[...types].sort().map((t) => [t, typeLabel(t)]),
  ]);

  const links = $("issue-links");
  const signature = JSON.stringify(issues);
  if (links.dataset.signature !== signature) {
    links.replaceChildren(
      ...issues.map(([n, count]) =>
        el("a", { class: "chip", href: `#issue/${n}` }, `Issue #${n} `, el("span", { text: `(${count})` })),
      ),
    );
    links.dataset.signature = signature;
  }
  $("issues").hidden = issues.length === 0;
}

function filteredMessages() {
  const issue = $("filter-issue").value;
  const agent = $("filter-agent").value;
  const type = $("filter-type").value;
  return state.messages.filter((m) => {
    if (issue === "none" && m.issue_number !== null) return false;
    if (issue && issue !== "none" && String(m.issue_number) !== issue) return false;
    if (agent && m.from_agent !== agent && m.to_agent !== agent) return false;
    if (type && m.message_type !== type) return false;
    return true;
  });
}

function messageNode(m) {
  const signature = JSON.stringify(m);
  const cached = nodes.get(m.id);
  if (cached?.signature === signature) return cached.node;

  const issue =
    m.issue_number === null
      ? el("span", { class: "issue none", text: "Sem issue" })
      : el("a", {
          class: "issue",
          href: `#issue/${m.issue_number}`,
          title: "Abrir a thread desta issue",
          text: `Issue #${m.issue_number}`,
        });

  const acks = el("div", { class: "acks" });
  if (m.acks.length === 0) {
    acks.textContent = "Nenhum agente confirmou a leitura";
  } else {
    acks.append(
      "Leitura confirmada por:",
      ...m.acks.map((a) =>
        el("span", {
          class: "ack",
          title: `Confirmada em ${formatDate(a.read_at)}`,
          text: `✓ ${a.agent_id} · ${formatDate(a.read_at)}`,
        }),
      ),
    );
  }

  const node = el(
    "li",
    { class: state.newIds.has(m.id) ? "message new" : "message", "data-id": String(m.id) },
    el(
      "div",
      { class: "meta" },
      el("span", { class: "id", title: "ID da mensagem", text: `#${m.id}` }),
      el(
        "span",
        { class: "route" },
        el("span", { title: "Remetente", text: m.from_agent }),
        el("span", { class: "arrow", "aria-label": "para", text: " → " }),
        el("span", { title: "Destinatário", text: m.to_agent }),
      ),
      el("span", { class: `type type-${m.message_type}`, text: typeLabel(m.message_type) }),
      issue,
      timeEl(m.created_at),
    ),
    el("p", { class: "content", text: m.content }),
    acks,
  );
  nodes.set(m.id, { signature, node });
  return node;
}

function bubbleNode(m, left) {
  const signature = JSON.stringify(m);
  const cached = bubbles.get(m.id);
  if (cached?.signature === signature) return cached.node;

  const ack = m.acks.find((a) => a.agent_id === m.to_agent);
  const read = ack
    ? el("span", {
        class: "read yes",
        title: `Lida por ${m.to_agent} em ${formatDate(ack.read_at)}`,
        text: `✓✓ Lida por ${m.to_agent}`,
      })
    : el("span", { class: "read", text: `Ainda não lida por ${m.to_agent}` });

  const tags = el(
    "div",
    { class: "bubble-tags" },
    el("span", { class: `type type-${m.message_type}`, text: typeLabel(m.message_type) }),
  );
  if (m.issue_number !== null) {
    tags.append(
      el("a", {
        class: "issue",
        href: `#issue/${m.issue_number}`,
        title: "Abrir a thread desta issue",
        text: `Issue #${m.issue_number}`,
      }),
    );
  }

  const side = m.from_agent === left ? "left" : "right";
  const node = el(
    "li",
    {
      class: `bubble ${side}${state.newIds.has(m.id) ? " new" : ""}`,
      "data-id": String(m.id),
      "data-from": m.from_agent,
      "data-to": m.to_agent,
    },
    el("span", { class: "bubble-from", text: m.from_agent }),
    tags,
    el("p", { class: "content", text: m.content }),
    el("div", { class: "bubble-foot" }, timeEl(m.created_at), read),
  );
  bubbles.set(m.id, { signature, node });
  return node;
}

function renderChat(pairs, key) {
  const select = $("chat-select");
  setOptions(
    select,
    pairs.map((p) => {
      const [a, b] = JSON.parse(p.key);
      return [p.key, `${a} ↔ ${b} (${plural(p.count, "mensagem", "mensagens")})`];
    }),
  );
  $("chat-view").querySelector(".chat-picker").hidden = !key;
  $("chat-window").hidden = !key;
  if (!key) {
    syncChildren($("chat-log"), []);
    return;
  }

  select.value = key;
  lastChat = key;
  $("view-chat").setAttribute("href", chatHref(key));
  const [left, right] = JSON.parse(key);
  const messages = state.messages.filter((m) => isDirect(m) && pairKey(m.from_agent, m.to_agent) === key);

  $("chat-title").textContent = `${left} ↔ ${right}`;
  $("chat-count").textContent = plural(messages.length, "mensagem", "mensagens");
  $("chat-left").textContent = left;
  $("chat-right").textContent = right;

  const log = $("chat-log");
  const switched = log.dataset.pair !== key;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const grew = messages.length > log.children.length;
  log.dataset.pair = key;
  syncChildren(log, messages.map((m) => bubbleNode(m, left)));
  if (switched || (grew && nearBottom)) log.scrollTop = log.scrollHeight;
}

function renderList(messages) {
  syncChildren($("messages"), messages.map(messageNode));
}

function syncChildren(list, wanted) {
  wanted.forEach((node, index) => {
    if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
  });
  while (list.children.length > wanted.length) list.lastElementChild.remove();
}

function showEmpty(title, text) {
  $("empty").hidden = false;
  $("empty-title").textContent = title;
  $("empty-text").textContent = text;
}

function renderThread(issue, messages) {
  $("thread-title").textContent = `Thread da issue #${issue}`;
  const meta = $("thread-meta");
  if (messages.length === 0) {
    meta.replaceChildren();
    return;
  }
  const participants = [...new Set(messages.flatMap((m) => [m.from_agent, m.to_agent]))];
  const acked = messages.filter((m) => m.acks.length > 0).length;
  const items = [
    ["Mensagens", String(messages.length)],
    ["Participantes", participants.join(", ")],
    ["Início", formatDate(messages[0].created_at)],
    ["Última atividade", formatDate(messages.at(-1).created_at)],
    ["Com leitura confirmada", `${acked} de ${messages.length}`],
  ];
  meta.replaceChildren(
    ...items.map(([label, value]) => el("div", {}, el("dt", { text: label }), el("dd", { text: value }))),
  );
}

function render() {
  if (!state.loaded) return;
  const thread = currentThread();
  const hasMessages = state.messages.length > 0;
  const pairs = conversations();
  const chat = currentChat(pairs);
  const inChat = chat !== null;

  $("db-path").textContent = `Banco: ${state.dbPath}`;
  $("views").hidden = !hasMessages;
  for (const [id, active] of [["view-list", !inChat], ["view-chat", inChat]]) {
    if (active) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
  if (!inChat) delete $("chat-log").dataset.pair;
  $("chat-view").hidden = !inChat || !hasMessages;
  $("messages").hidden = inChat;
  $("list-view").hidden = inChat || thread !== null || !hasMessages;
  $("thread-view").hidden = thread === null;
  $("messages").classList.toggle("in-thread", thread !== null);
  $("empty").hidden = true;
  document.title = thread === null ? "Mensagens dos agentes" : `Issue #${thread} · Mensagens dos agentes`;

  if (inChat && hasMessages) {
    renderChat(pairs, chat);
    if (chat) {
      document.title = `${$("chat-title").textContent} · Chat 1:1`;
    } else {
      showEmpty("Nenhuma conversa 1:1 ainda", "As conversas aparecem aqui quando um agente escrever diretamente para outro.");
    }
    return;
  }

  let visible;
  if (thread !== null) {
    visible = state.messages.filter((m) => m.issue_number === thread);
    renderThread(thread, visible);
  } else {
    visible = filteredMessages();
    $("list-head").hidden = visible.length === 0;
    $("count").textContent =
      visible.length === state.messages.length
        ? `${plural(visible.length, "mensagem", "mensagens")}, da mais antiga para a mais recente`
        : `${visible.length} de ${plural(state.messages.length, "mensagem", "mensagens")}`;
  }

  if (state.status === "missing") {
    showEmpty("Banco de dados não encontrado", `Ainda não existe um banco em ${state.dbPath}. As mensagens aparecem aqui assim que ele for criado.`);
  } else if (!hasMessages) {
    showEmpty("Nenhuma mensagem ainda", "Quando os agentes começarem a conversar, as mensagens aparecem aqui automaticamente.");
  } else if (visible.length === 0 && thread !== null) {
    showEmpty("Thread vazia", `Não há mensagens para a issue #${thread}.`);
  } else if (visible.length === 0) {
    showEmpty("Nenhum resultado", "Nenhuma mensagem corresponde aos filtros escolhidos.");
  }

  renderList(visible);
}

function renderStatus() {
  const status = $("status");
  const when = state.lastUpdate ? ` · atualizado às ${clockFormat.format(state.lastUpdate)}` : "";
  if (state.failed) {
    status.className = "status off";
    status.textContent = `Sem conexão${when}`;
  } else if (!state.live) {
    status.className = "status";
    status.textContent = `Atualização pausada${when}`;
  } else {
    status.className = "status on";
    status.textContent = `Ao vivo${when}`;
  }
}

async function refresh() {
  if (state.inFlight) return;
  state.inFlight = true;
  try {
    const headers = state.etag ? { "If-None-Match": state.etag } : {};
    const response = await fetch("/api/messages", { headers, cache: "no-store" });
    if (response.status !== 304) {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);

      const ids = new Set(data.messages.map((m) => m.id));
      if (state.knownIds) {
        for (const id of ids) {
          if (state.knownIds.has(id)) continue;
          state.newIds.add(id);
          setTimeout(() => {
            state.newIds.delete(id);
            nodes.get(id)?.node.classList.remove("new");
            bubbles.get(id)?.node.classList.remove("new");
          }, 8000);
        }
      }
      state.knownIds = ids;
      for (const id of nodes.keys()) if (!ids.has(id)) nodes.delete(id);
      for (const id of bubbles.keys()) if (!ids.has(id)) bubbles.delete(id);

      const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
      const grew = state.loaded && data.messages.length > state.messages.length;

      state.loaded = true;
      state.status = data.status;
      state.dbPath = data.dbPath;
      state.messages = data.messages;
      state.etag = response.headers.get("ETag");
      updateFilters();
      render();
      if (grew && nearBottom && state.messages.length > 1 && $("chat-view").hidden) {
        window.scrollTo({ top: document.documentElement.scrollHeight });
      }
    }
    state.failed = false;
    state.lastUpdate = new Date();
    $("error").hidden = true;
  } catch (error) {
    state.failed = true;
    $("error").hidden = false;
    $("error").textContent = `Não foi possível atualizar as mensagens: ${error.message}`;
    if (!state.loaded) $("db-path").textContent = "Sem dados";
  } finally {
    state.inFlight = false;
    renderStatus();
  }
}

function schedule() {
  clearTimeout(state.timer);
  if (!state.live) return;
  state.timer = setTimeout(async () => {
    await refresh();
    schedule();
  }, REFRESH_MS);
}

$("filters").addEventListener("submit", (event) => event.preventDefault());
$("filters").addEventListener("change", render);
$("clear-filters").addEventListener("click", () => {
  for (const id of ["filter-issue", "filter-agent", "filter-type"]) $(id).value = "";
  render();
});
$("jump-latest").addEventListener("click", () => {
  $("messages").lastElementChild?.scrollIntoView({ behavior: "smooth", block: "end" });
});
$("toggle-live").addEventListener("click", () => {
  state.live = !state.live;
  const button = $("toggle-live");
  button.textContent = state.live ? "Pausar" : "Retomar";
  renderStatus();
  if (state.live) refresh().then(schedule);
  else clearTimeout(state.timer);
});
$("chat-select").addEventListener("change", (event) => {
  location.hash = chatHref(event.target.value);
});
window.addEventListener("hashchange", () => {
  render();
  window.scrollTo(0, 0);
  if (currentThread() !== null) $("thread-title").focus({ preventScroll: true });
});

refresh().then(schedule);
