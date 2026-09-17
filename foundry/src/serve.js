"use strict";
// foundry serve — a local MCP gateway your coding agent (Claude Code / Cursor / Codex)
// points at. It speaks MCP over stdio, re-advertises every connected tool, and routes
// each tools/call through the governed ledger: recorded as an Execution, receipted, and
// exactly-once for keyed calls. The agent gets tools; you get identity, receipts, trace.
//
// This is the Tool/MCP adapter. Model (LLM-proxy), HTTP, File adapters plug in the same
// way — every call is an Execution, the type just selects the adapter underneath.
const readline = require("node:readline");
const { Ledger } = require("./ledger");
const { runTool, BUILTINS, toolType } = require("./tools");
const mcp = require("./mcp");
const store = require("./store");
const policy = require("./policy");
const cloud = require("./cloud");
const memory = require("./memory");
const { Coord } = require("./coord");
const { Approvals } = require("./approvals");
const { runSetup } = require("./setup");
const auth = require("./auth");

const PROTOCOL = "2025-06-18";
const VERSION = require("../package.json").version;

// Surfaced to the coding agent on connect (MCP `initialize.instructions`) — this is what
// makes "integrate Invoke" work: the agent learns it should call `setup` first.
const INSTRUCTIONS =
  "This project is governed by Invoke via Foundry. Every tool call routed through these " +
  "tools is recorded as a receipted Execution (identity, cost, a ledger you can query). " +
  "Deduping a retry is per-call: pass `_idempotency_key` — a stable key for the logical " +
  "operation — on anything that mutates state, and a retry reconciles to the first receipt " +
  "instead of duplicating the effect. Without it, a repeat re-executes. Pass `_agent_id` to " +
  "attribute the call to a named agent. " +
  "When the user asks to integrate Invoke, set up governance, or govern their agent, call " +
  "the `setup` tool FIRST — it provisions the governed workspace and returns the exact " +
  "integration steps, including a model-proxy snippet to add to their code. Verify anytime " +
  "with the `foundry receipts --verify` CLI.";

// Appended to INSTRUCTIONS while this machine isn't signed in, so the agent tells the
// person up front instead of discovering it on its first refused tool call.
function signInInstructions(pending) {
  return pending
    ? ` IMPORTANT: Foundry is not signed in to Invoke yet, so its tools will refuse to run. ` +
      `Before using them, ask the user to open ${pending.verification_uri_complete} and confirm ` +
      `the code ${pending.user_code}. Foundry picks up the approval on its own.`
    : " IMPORTANT: Foundry is not signed in to Invoke yet, so its tools will refuse to run. " +
      "Ask the user to run `npx -y @invokehq/foundry login` in a terminal.";
}

// Every tools/call while signed out lands here: collect the key if the person has
// approved since the last call, otherwise answer with the link + code to approve.
async function signInGate(projectName) {
  try {
    const r = await auth.advance({ projectName });
    if (r.signedIn) return { signedIn: true };
    return { signedIn: false, text: auth.signInPrompt(r.pending, { denied: r.denied }) };
  } catch (e) {
    return {
      signedIn: false,
      text: `🔐 Foundry needs you to sign in to Invoke, but sign-in couldn't be reached (${(e && e.message) || e}). ` +
        "Invoke may be waking up — try again in a few seconds. Or run `npx -y @invokehq/foundry login` in a " +
        "terminal, or start Foundry with --local to work offline.",
    };
  }
}

// `_idempotency_key` and `_agent_id` are read off every tools/call (see handleCall) but
// were never advertised — so an agent reading tools/list had no way to discover them, and
// every call fell through to at-least-once under one shared identity. Advertise them on
// everything that can cause a side effect: a retry of a mutating call has to be able to
// reconcile to its receipt instead of duplicating the effect.
const GOVERNANCE_PROPS = {
  _idempotency_key: {
    type: "string",
    description:
      "Retry-safety. A stable key identifying this logical operation — repeating the call with the same key reconciles to the first receipt instead of re-executing it. Pass one on ANYTHING that mutates state (POST/PUT/DELETE, payments, messages, writes) so an ambiguous failure can be retried without duplicating the effect. Omit it and a repeat really does run again.",
  },
  _agent_id: {
    type: "string",
    description: "Attribute this Execution to a named agent in the ledger (default 'coding-agent'). Use the same id you claim tasks with.",
  },
};

// Add the governance params to a tool's advertised schema without disturbing its own.
function governed(schema) {
  const s = schema || { type: "object" };
  return Object.assign({}, s, { properties: Object.assign({}, s.properties, GOVERNANCE_PROPS) });
}

function builtinDefs() {
  const obj = (props, req) => ({ type: "object", properties: props || {}, required: req || [] });
  return [
    { name: "setup", description: "Integrate Invoke governance into this project. Provisions a governed workspace (budget + a starter safety policy) and returns the exact integration steps, including a model-proxy snippet to add to the code. Call this first whenever the user asks to integrate/set up Invoke or govern their agent.", inputSchema: obj({ budget_usd: { type: "number", description: "Spend cap in USD (default 5)." } }) },
    { name: "echo", description: "Echo the params back.", inputSchema: obj() },
    { name: "time", description: "Current time.", inputSchema: obj() },
    { name: "http.get", description: "Governed HTTP GET.", inputSchema: governed(obj({ url: { type: "string" } }, ["url"])) },
    { name: "http.post", description: "Governed HTTP POST.", inputSchema: governed(obj({ url: { type: "string" }, body: {} }, ["url"])) },
    { name: "http.request", description: "Governed HTTP request (any method).", inputSchema: governed(obj({ method: { type: "string" }, url: { type: "string" }, headers: { type: "object" }, body: {} }, ["url"])) },
    { name: "file.read", description: "Read a file in the workspace (governed).", inputSchema: governed(obj({ path: { type: "string" } }, ["path"])) },
    { name: "file.write", description: "Write a file in the workspace (governed).", inputSchema: governed(obj({ path: { type: "string" }, content: { type: "string" } }, ["path"])) },
    // The Context layer: shared workspace memory every agent reads and writes. Keyed
    // writes upsert one canonical fact; a fact changed under you comes back `contested`.
    { name: "memory.set", description: "Write a fact into memory that every agent can read. Use a stable 'key' for a fact that should have ONE canonical value (it upserts instead of duplicating). Set shared:true for knowledge that is true across ALL projects, not just this one — other repos will find it. If another agent had written a different value, the result is flagged contested and keeps the prior value.", inputSchema: obj({ key: { type: "string" }, content: { type: "string" }, shared: { type: "boolean", description: "Org-wide knowledge, visible from every project." }, tags: { type: "array", items: { type: "string" } }, ttl_seconds: { type: "number", description: "Mark the fact stale after this long." }, confidence: { type: "number" } }, ["content"]) },
    { name: "memory.get", description: "Read a shared fact by key. Warns if the fact is stale (TTL expired) or contested (another agent replaced a different value) — check before acting on it.", inputSchema: obj({ key: { type: "string" } }, ["key"]) },
    { name: "memory.search", description: "Search memory across BOTH this workspace and the org's shared knowledge, ranked together — so you find what agents in OTHER projects already learned. Semantic (by meaning) when an embeddings provider is configured, otherwise lexical (keyword). Each hit says which scope it came from. Always check here before doing research someone may already have done.", inputSchema: obj({ q: { type: "string" }, tag: { type: "string" }, scope: { type: "string", description: "workspace | shared — omit to search both." }, include_stale: { type: "boolean" } }) },
    // Coordination: claim work so two agents never do it twice. ALWAYS claim before starting.
    { name: "task.add", description: "Create a shared task other agents can see and claim. Optionally require a capability, or declare it depends on other tasks (it can't be claimed until those are done).", inputSchema: obj({ title: { type: "string" }, required_capability: { type: "string" }, depends_on: { type: "array", items: { type: "string" } } }, ["title"]) },
    { name: "task.list", description: "List the shared task board — what's open, claimed (and by whom), or blocked. Check before starting work.", inputSchema: obj() },
    { name: "task.claim", description: "Atomically claim a task before you start it. If another agent already claimed it you get claimed:false + the owner — do NOT do the work; pick another task. Blocked by unfinished dependencies.", inputSchema: obj({ task_id: { type: "string" } }, ["task_id"]) },
    { name: "task.complete", description: "Mark a task done when you finish it, so its dependents become claimable.", inputSchema: obj({ task_id: { type: "string" }, output: { type: "string" } }, ["task_id"]) },
    { name: "handoff.create", description: "Hand a task to another agent with context. They accept (it becomes theirs) or reject.", inputSchema: obj({ to: { type: "string" }, context: { type: "string" }, task_id: { type: "string" } }, ["to"]) },
  ];
}

// Built-ins + every connector's tools, namespaced as `<connector>.<tool>`.
function aggregateTools(conns) {
  const list = builtinDefs();
  for (const [name, c] of Object.entries(conns || {})) {
    for (const t of c.tools || []) {
      const td = typeof t === "string" ? { name: t } : t;
      list.push({ name: `${name}.${td.name}`, description: td.description || "", inputSchema: governed(td.inputSchema) });
    }
  }
  return list;
}

function asMcpResult(result) {
  if (result && typeof result === "object" && Array.isArray(result.content)) return result;
  return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
}

async function execute(name, params, conns, dir, project, agent, link) {
  // `memory.*` is a reserved namespace — the shared Context layer, governed like any tool.
  if (name.startsWith("memory.")) return asMcpResult(await memory.runMemoryTool(dir, name, params, project));
  // `task.*` / `handoff.*` — coordination. Cloud is authoritative once graduated (race-safe
  // across machines); otherwise the local board (atomic claim within this .foundry).
  if (name.startsWith("task.") || name.startsWith("handoff.")) return asMcpResult(await runCoordTool(dir, name, params, agent, link));
  const dot = name.indexOf(".");
  if (dot > 0 && conns[name.slice(0, dot)]) {
    return mcp.call(conns[name.slice(0, dot)], name.slice(dot + 1), params); // upstream MCP result (http or stdio)
  }
  if (BUILTINS.includes(name)) return asMcpResult(await runTool(name, params));
  const e = new Error(`tool '${name}' is not connected to this workspace`);
  e.code = -32601;
  throw e;
}

async function serve(dir, opts = {}) {
  let project = store.readProject(dir);
  const conns = store.readConnectors(dir);
  const led = new Ledger(store.ledgerDir(dir));
  const tools = aggregateTools(conns);
  let link = cloud.cloudLink(project); // non-null once graduated: mirror to the dashboard
  // Signing in is how a person installs Foundry: until this machine holds an Invoke key,
  // tool calls get the sign-in link instead of running. --local opts out (offline, CI).
  const requireSignIn = !(opts.local || process.env.FOUNDRY_LOCAL === "1");

  const write = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const log = (...a) => process.stderr.write(`[foundry] ${a.join(" ")}\n`);
  const ok = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });

  // A signed-in machine mirrors each project to the workspace it was authorized into — a
  // project opened after signing in gets linked here, one signed in mid-session in onSignedIn.
  const relink = () => {
    if (!auth.linkProject(dir)) return false;
    project = store.readProject(dir);
    link = cloud.cloudLink(project);
    return true;
  };
  const onSignedIn = () => {
    log("signed in to Invoke — this machine now has its own agent key.");
    if (relink() && link) log(`linked this project → mirroring every call to Invoke workspace ${link.wsId} (live on the dashboard).`);
  };
  if (auth.signedIn()) relink();

  log(`serving ${tools.length} governed tool(s) from ${Object.keys(conns).length} connector(s) — "${project.name}".`);
  log(`every call is an Execution: receipted, and a keyed retry never repeats it. see them with \`foundry receipts\`.`);
  if (link) log(`graduated → mirroring every call to Invoke workspace ${link.wsId} (live on the dashboard).`);
  if (!requireSignIn) log(`--local: running without an Invoke sign-in.`);

  const pending = []; // in-flight cloud mirrors — drained before we exit so the last call isn't lost
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const s = line.trim();
    if (!s) continue;
    let msg;
    try { msg = JSON.parse(s); } catch { continue; }
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        let instructions = INSTRUCTIONS;
        if (requireSignIn && !auth.signedIn()) {
          // Bounded: a slow sign-in service must not stall the client's handshake for long.
          const r = await auth.advance({ projectName: project.name, timeoutMs: 10000 }).catch(() => null);
          if (r && r.signedIn) onSignedIn(); // approved before this session even started
          else {
            instructions += signInInstructions(r && r.pending);
            if (r && r.pending) log(`not signed in to Invoke — open ${r.pending.verification_uri_complete} (code ${r.pending.user_code}).`);
          }
        }
        ok(id, { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "foundry", version: VERSION }, instructions });
      } else if (method === "tools/list") {
        ok(id, { tools });
      } else if (method === "ping") {
        ok(id, {});
      } else if (method === "tools/call") {
        if (requireSignIn && !auth.signedIn()) {
          const gate = await signInGate(project.name);
          if (!gate.signedIn) { ok(id, { content: [{ type: "text", text: gate.text }], isError: true }); continue; }
          onSignedIn();
        }
        await handleCall(id, params || {}, { conns, led, ok, fail, log, project, dir, link, pending });
      } else if (method && method.startsWith("notifications/")) {
        // notifications get no response
      } else if (id !== undefined) {
        fail(id, -32601, `method not found: ${method}`);
      }
    } catch (e) {
      if (id !== undefined) fail(id, -32603, String((e && e.message) || e));
      else log("error:", String((e && e.message) || e));
    }
  }
  // stdin closed (agent disconnected): drain any in-flight mirrors so the final calls land.
  if (pending.length) await Promise.allSettled(pending);
}

// The coordination adapter behind task.* / handoff.* MCP tools. Routes to the cloud
// workspace when graduated (authoritative claims across machines), else the local board.
async function runCoordTool(dir, name, params, agent, link) {
  const c = new Coord(store.ledgerDir(dir));
  const a = agent || "coding-agent";
  switch (name) {
    case "task.add": return link ? await cloud.cloudCoord.addTask(link, { title: params.title, required_capability: params.required_capability, depends_on: params.depends_on, agent: a }) : c.addTask({ title: params.title, required_capability: params.required_capability, depends_on: params.depends_on, agent: a });
    case "task.list": return { tasks: link ? await cloud.cloudCoord.list(link) : c.list() };
    case "task.claim": return link ? await cloud.cloudCoord.claim(link, params.task_id, a) : c.claim(params.task_id, a);
    case "task.complete": return link ? await cloud.cloudCoord.complete(link, params.task_id, a, params.output) : c.complete(params.task_id, a, params.output);
    case "handoff.create": return link ? await cloud.cloudCoord.handoff(link, { from: a, to: params.to, task_id: params.task_id, context: params.context }) : c.handoff({ from: a, to: params.to, task_id: params.task_id, context: params.context });
    default: { const e = new Error(`unknown coordination tool '${name}'`); e.code = -32601; throw e; }
  }
}

async function handleCall(id, params, ctx) {
  const { conns, led, ok, fail, log, project, dir, link, pending } = ctx;
  const name = params.name;
  const args = params.arguments || {};
  const agent = args._agent_id || "coding-agent";
  const key = args._idempotency_key || null;
  const clean = {};
  for (const k of Object.keys(args)) if (!k.startsWith("_")) clean[k] = args[k];

  // The "integrate in 5 min" primitive — provisions governance, returns the steps. Meta,
  // so it's exempt from the tool policy gate, but still recorded as a governed Execution.
  if (name === "setup") {
    const t0 = Date.now();
    const out = runSetup(dir, project, clean);
    const eff = led.commit({ agent, tool: "setup", params: clean, key: null, type: "setup", result: { steps: out.steps, budget: out.budget }, duration_ms: Date.now() - t0 });
    log(`setup governed workspace "${project.name}" -> receipt ${eff.receipt.number}`);
    return ok(id, { content: [{ type: "text", text: out.text }] });
  }

  // Policy gate. `deny` → a signed refusal. `approve` → human-in-the-loop: if it was
  // already approved and executed, return that result (exactly-once); otherwise queue a
  // pending approval and tell the agent to try again once a person signs off.
  const decision = policy.evaluate(policy.loadPolicies(project), name);
  if (decision.effect === "deny") {
    const eff = led.commit({ agent, tool: name, params: clean, key, type: toolType(name), status: "denied", result: { denied: true, rule: decision.rule }, duration_ms: 0 });
    log(`denied ${name} by policy ${decision.rule} -> receipt ${eff.receipt.number}`);
    return ok(id, { content: [{ type: "text", text: `Foundry denied '${name}' — policy rule '${decision.rule}'.` }], isError: true });
  }
  if (decision.effect === "approve") {
    const effKey = led.effectKey(agent, name, clean, key);
    const done = led.committed(effKey);
    if (done) { log(`approved+done ${name} -> receipt ${done.receipt.number}`); return ok(id, asMcpResult(done.result)); }
    const { approval, existing } = new Approvals(store.ledgerDir(dir)).request({ agent, tool: name, params: clean, key, effect_key: effKey, rule: decision.rule });
    log(`approval ${existing ? "pending" : "queued"} ${name} -> ${approval.id}`);
    return ok(id, { content: [{ type: "text", text: `⏸ Foundry queued '${name}' for human approval (${approval.id}, rule '${decision.rule}'). A person must approve it — then call '${name}' again to get the result.` }], isError: true });
  }

  // Exactly-once for keyed calls: a repeat reconciles to the receipt, no re-execution.
  if (key) {
    const dup = led.committed(led.effectKey(agent, name, clean, key));
    if (dup) { log(`dup  ${name} -> receipt ${dup.receipt.number}`); return ok(id, asMcpResult(dup.result)); }
  }

  const t0 = Date.now();
  let result, isErr = false;
  try {
    result = await execute(name, clean, conns, dir, project, agent, link);
  } catch (e) {
    if (e.code === -32601) { log(`404  ${name}`); return fail(id, -32601, e.message); }
    isErr = true;
    result = { content: [{ type: "text", text: String((e && e.message) || e) }], isError: true };
  }
  const eff = led.commit({ agent, tool: name, params: clean, key, result, type: toolType(name), duration_ms: Date.now() - t0 });
  log(`${isErr ? "err " : "ok  "} ${name} ${Date.now() - t0}ms agent=${agent} -> receipt ${eff.receipt.number}`);
  // Mirror to the cloud ledger without blocking the agent's tool call (serve is long-lived).
  // The promise is tracked in `pending` so a disconnect drains it — the last call still lands.
  if (link) { const p = cloud.mirrorEffect(link, eff).then((m) => { if (m && m.mirrored) log(`↑ mirrored ${name} -> Invoke`); }).catch(() => {}); if (pending) pending.push(p); }
  ok(id, asMcpResult(result));
}

module.exports = { serve, aggregateTools };
