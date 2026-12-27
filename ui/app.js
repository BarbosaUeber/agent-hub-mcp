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

const GROUPS = new Set(["all", "devs", "revisor"]);
const AGENT_ID = /^[a-z]+-\d+$/;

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
  previousHash: "",
};

const bubbles = new Map();
const items = new Map();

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

const shortTime = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const shortDay = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit" });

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

function formatShort(value) {
  const date = parseUtc(value);
  if (!date) return String(value);
  const today = new Date().toDateString() === date.toDateString();
  return today ? shortTime.format(date) : `${shortDay.format(date)} ${shortTime.format(date)}`;
}

function timeEl(value, short = false) {
  const date = parseUtc(value);
  return el("time", {
    datetime: date ? date.toISOString() : String(value),
    title: short ? formatDate(value) : `${value} UTC`,
    text: short ? formatShort(value) : formatDate(value),
  });
}

function typeLabel(type) {
  return TYPE_LABELS[type] ? `${TYPE_LABELS[type]} (${type})` : type;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function colorOf(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) % 997;
  return `c${hash % 8}`;
}

function isGroupMessage(m) {
  return GROUPS.has(m.to_agent) || !AGENT_ID.test(m.to_agent) || m.from_agent === m.to_agent;
}

function conversationOf(m) {
  if (isGroupMessage(m)) {
    return {
      key: `group/${encodeURIComponent(m.to_agent)}`,
      kind: "group",
      title: `Grupo ${m.to_agent}`,
      initials: "#",
      color: colorOf(`group:${m.to_agent}`),
    };
  }
  const [left, right] = [m.from_agent, m.to_agent].sort();
  return {
    key: `chat/${encodeURIComponent(left)}/${encodeURIComponent(right)}`,
    kind: "direct",
    title: `${left} ↔ ${right}`,
    left,
    right,
    initials: `${left[0]}${right[0]}`.toUpperCase(),
    color: colorOf(`${left}|${right}`),
  };
}

function allConversation() {
  return { key: "all", kind: "all", title: "Todas as mensagens", initials: "≡", color: "c0" };
}

function issueConversation(n) {
  return { key: `issue/${n}`, kind: "issue", title: `Issue #${n}`, initials: "#", color: colorOf(`issue:${n}`), issue: n };
}

function groupConversations(messages) {
  const map = new Map();
  for (const m of messages) {
    const conv = conversationOf(m);
    let entry = map.get(conv.key);
    if (!entry) {
      entry = { ...conv, messages: [] };
      map.set(conv.key, entry);
    }
    entry.messages.push(m);
  }
  return map;
}

function byRecency(a, b) {
  const x = a.messages.at(-1);
  const y = b.messages.at(-1);
  return y.created_at.localeCompare(x.created_at) || y.id - x.id;
}

function setOptions(select, options) {
  const signature = JSON.stringify(options);
  if (select.dataset.signature === signature) return;
  const previous = select.value;
  select.replaceChildren(...options.map(([value, label]) => el("option", { value, text: label })));
  select.dataset.signature = signature;
  if (options.some(([value]) => value === previous)) select.value = previous;
}

function updateFilters() {
  const issues = new Set();
  const agents = new Set();
  const types = new Set();
  let withoutIssue = false;
  for (const m of state.messages) {
    if (m.issue_number === null) withoutIssue = true;
    else issues.add(m.issue_number);
    agents.add(m.from_agent);
    agents.add(m.to_agent);
    types.add(m.message_type);
  }
  const issueOptions = [["", "Todas"], ...[...issues].sort((a, b) => b - a).map((n) => [String(n), `#${n}`])];
  if (withoutIssue) issueOptions.push(["none", "Sem issue"]);
  setOptions($("filter-issue"), issueOptions);
  setOptions($("filter-agent"), [["", "Todos"], ...[...agents].sort().map((a) => [a, a])]);
  setOptions($("filter-type"), [["", "Todos"], ...[...types].sort().map((t) => [t, typeLabel(t)])]);
}

function filteredMessages() {
  const issue = $("filter-issue").value;
  const agent = $("filter-agent").value;
  const type = $("filter-type").value;
  $("clear-filters").hidden = !(issue || agent || type);
  return state.messages.filter((m) => {
    if (issue === "none" && m.issue_number !== null) return false;
    if (issue && issue !== "none" && String(m.issue_number) !== issue) return false;
    if (agent && m.from_agent !== agent && m.to_agent !== agent) return false;
    if (type && m.message_type !== type) return false;
    return true;
  });
}

function syncChildren(list, wanted) {
  wanted.forEach((node, index) => {
    if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
  });
  while (list.children.length > wanted.length) list.lastElementChild.remove();
}

function itemNode(conv, active) {
  const last = conv.messages.at(-1);
  const signature = JSON.stringify([last.id, last.content, conv.messages.length, formatShort(last.created_at)]);
  let cached = items.get(conv.key);
  if (cached?.signature !== signature) {
    const preview = conv.kind === "all" ? `${last.from_agent} → ${last.to_agent}: ` : `${last.from_agent}: `;
    const link = el(
      "a",
      { class: "conv", href: `#${conv.key}`, "data-key": conv.key, "data-kind": conv.kind },
      el("span", { class: `avatar ${conv.color}`, "aria-hidden": "true", text: conv.initials }),
      el(
        "span",
        { class: "conv-body" },
        el(
          "span",
          { class: "conv-top" },
          el("span", { class: "conv-name", text: conv.title }),
          timeEl(last.created_at, true),
        ),
        el(
          "span",
          { class: "conv-bottom" },
          el("span", { class: "conv-preview", text: preview + last.content.replace(/\s+/g, " ") }),
          el("span", {
            class: "conv-count",
            title: plural(conv.messages.length, "mensagem", "mensagens"),
            text: String(conv.messages.length),
          }),
        ),
      ),
    );
    const node = el("li", {}, link);
    const hadFocus = cached?.node.contains(document.activeElement);
    cached = { signature, node, link };
    items.set(conv.key, cached);
    if (hadFocus) queueMicrotask(() => link.focus({ preventScroll: true }));
  }
  if (active) cached.link.setAttribute("aria-current", "page");
  else cached.link.removeAttribute("aria-current");
  return cached.node;
}

function readStatus(m, direct) {
  if (direct) {
    const ack = m.acks.find((a) => a.agent_id === m.to_agent);
    return ack
      ? el("span", {
          class: "read yes",
          title: `Lida por ${m.to_agent} em ${formatDate(ack.read_at)}`,
          text: `✓✓ Lida por ${m.to_agent}`,
        })
      : el("span", { class: "read", text: `Ainda não lida por ${m.to_agent}` });
  }
  if (m.acks.length === 0) return el("span", { class: "read", text: "Ninguém confirmou a leitura" });
  return el("span", {
    class: "read yes",
    title: m.acks.map((a) => `${a.agent_id}: ${formatDate(a.read_at)}`).join("\n"),
    text: `✓✓ Lida por ${m.acks.map((a) => a.agent_id).join(", ")}`,
  });
}

function bubbleNode(m, conv) {
  const cacheKey = `${conv.kind}:${m.id}`;
  const signature = JSON.stringify(m);
  const cached = bubbles.get(cacheKey);
  if (cached?.signature === signature) return cached.node;

  const direct = !isGroupMessage(m);
  const showRoute = conv.kind === "all" || conv.kind === "issue";
  const side = conv.kind === "direct" && m.from_agent === conv.right ? "right" : "left";

  const tags = el(
    "div",
    { class: "bubble-tags" },
    el("span", { class: `type type-${m.message_type}`, text: typeLabel(m.message_type) }),
  );
  if (m.issue_number !== null && conv.kind !== "issue") {
    tags.append(
      el("a", {
        class: "issue",
        href: `#issue/${m.issue_number}`,
        title: "Abrir a thread desta issue",
        text: `Issue #${m.issue_number}`,
      }),
    );
  }

  const node = el(
    "li",
    {
      class: `bubble ${side}${state.newIds.has(m.id) ? " new" : ""}`,
      "data-id": String(m.id),
      "data-from": m.from_agent,
      "data-to": m.to_agent,
    },
    el(
      "div",
      { class: "bubble-head" },
      el("span", {
        class: `bubble-from ${colorOf(m.from_agent)}`,
        text: showRoute ? `${m.from_agent} → ${m.to_agent}` : m.from_agent,
      }),
      el("span", { class: "id", title: "ID da mensagem", text: `#${m.id}` }),
    ),
    tags,
    el("p", { class: "content", text: m.content }),
    el("div", { class: "bubble-foot" }, timeEl(m.created_at), readStatus(m, direct)),
  );
  bubbles.set(cacheKey, { signature, node, id: m.id });
  return node;
}

function currentRoute(all) {
  const hash = location.hash.slice(1);
  if (!hash) return null;
  if (hash === "all") return allConversation();
  const issue = /^issue\/(-?\d+)$/.exec(hash);
  if (issue) return issueConversation(Number(issue[1]));
  const parts = hash.split("/");
  if (parts[0] === "chat" && parts.length === 3) {
    try {
      const [a, b] = [decodeURIComponent(parts[1]), decodeURIComponent(parts[2])].sort();
      return all.get(`chat/${encodeURIComponent(a)}/${encodeURIComponent(b)}`) ?? null;
    } catch {
      return null;
    }
  }
  return all.get(hash) ?? null;
}

function renderChat(conv, messages) {
  $("chat-title").textContent = conv.title;
  const avatar = $("chat-avatar");
  avatar.className = `avatar ${conv.color}`;
  avatar.textContent = conv.initials;

  const kind = { direct: "Conversa 1:1", group: "Conversa em grupo", all: "Histórico completo", issue: "Thread da issue" }[conv.kind];
  let subtitle = `${kind} · ${plural(messages.length, "mensagem", "mensagens")}`;
  if (conv.kind === "group" || conv.kind === "issue") {
    const senders = [...new Set(messages.map((m) => m.from_agent))].sort();
    if (senders.length) subtitle += ` · ${senders.join(", ")}`;
  }
  $("chat-subtitle").textContent = subtitle;

  $("chat-sides").hidden = conv.kind !== "direct";
  if (conv.kind === "direct") {
    $("chat-left").textContent = conv.left;
    $("chat-right").textContent = conv.right;
  }

  const back = $("back");
  const toPrevious = conv.kind === "issue" && state.previousHash;
  back.setAttribute("href", toPrevious ? `#${state.previousHash}` : "#");
  back.setAttribute("aria-label", toPrevious ? "Voltar para a conversa anterior" : "Voltar para a lista de conversas");
  back.classList.toggle("always", Boolean(toPrevious));

  const log = $("chat-log");
  const viewKey = [conv.key, $("filter-issue").value, $("filter-agent").value, $("filter-type").value].join("|");
  const switched = log.dataset.view !== viewKey;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const grew = messages.length > log.children.length;
  log.dataset.view = viewKey;
  log.dataset.key = conv.key;
  $("chat-none").hidden = messages.length > 0;
  syncChildren(log, messages.map((m) => bubbleNode(m, conv)));
  if (switched || (grew && nearBottom)) log.scrollTop = log.scrollHeight;
}

function render() {
  if (!state.loaded) return;
  const hasMessages = state.messages.length > 0;
  $("db-path").textContent = `Banco: ${state.dbPath}`;
  $("app").hidden = !hasMessages;
  $("empty").hidden = hasMessages;

  if (!hasMessages) {
    document.title = "Mensagens dos agentes";
    if (state.status === "missing") {
      $("empty-title").textContent = "Banco de dados não encontrado";
      $("empty-text").textContent = `Ainda não existe um banco em ${state.dbPath}. As mensagens aparecem aqui assim que ele for criado.`;
    } else {
      $("empty-title").textContent = "Nenhuma mensagem ainda";
      $("empty-text").textContent = "Quando os agentes começarem a conversar, as mensagens aparecem aqui automaticamente.";
    }
    return;
  }

  const visible = filteredMessages();
  const all = groupConversations(state.messages);
  const shown = groupConversations(visible);
  const route = currentRoute(all);

  const entries = [...shown.values()].sort(byRecency);
  if (visible.length) entries.unshift({ ...allConversation(), messages: visible });
  for (const key of items.keys()) if (key !== "all" && !all.has(key)) items.delete(key);
  syncChildren($("conv-list"), entries.map((c) => itemNode(c, c.key === route?.key)));
  $("sidebar-empty").hidden = entries.length > 0;

  $("app").classList.toggle("open", route !== null);
  $("pane-empty").hidden = route !== null;
  $("chat").hidden = route === null;
  if (!route) {
    delete $("chat-log").dataset.view;
    document.title = "Mensagens dos agentes";
    return;
  }

  let messages;
  if (route.kind === "all") messages = visible;
  else if (route.kind === "issue") messages = state.messages.filter((m) => m.issue_number === route.issue);
  else messages = shown.get(route.key)?.messages ?? [];
  document.title = `${route.title} · Mensagens dos agentes`;
  renderChat(route, messages);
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
            for (const b of bubbles.values()) if (b.id === id) b.node.classList.remove("new");
          }, 8000);
        }
      }
      state.knownIds = ids;
      for (const [key, b] of bubbles) if (!ids.has(b.id)) bubbles.delete(key);

      state.loaded = true;
      state.status = data.status;
      state.dbPath = data.dbPath;
      state.messages = data.messages;
      state.etag = response.headers.get("ETag");
      updateFilters();
      render();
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
  const log = $("chat-log");
  log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
});
$("toggle-live").addEventListener("click", () => {
  state.live = !state.live;
  $("toggle-live").textContent = state.live ? "Pausar" : "Retomar";
  renderStatus();
  if (state.live) refresh().then(schedule);
  else clearTimeout(state.timer);
});
window.addEventListener("hashchange", (event) => {
  const from = new URL(event.oldURL).hash.slice(1);
  if (location.hash.startsWith("#issue/") && !from.startsWith("issue/")) state.previousHash = from;
  render();
  if (!$("chat").hidden) $("chat-title").focus({ preventScroll: true });
  else items.get(from)?.link.focus({ preventScroll: true });
});

refresh().then(schedule);
