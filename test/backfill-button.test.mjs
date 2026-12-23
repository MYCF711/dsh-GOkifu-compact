/**
 * backfill-button.test.mjs —— 「补折」按钮：一次点击只派一个子代理，模型可随本次选择。
 *
 * 子代理与模型结果全是夹具；真实执行选人、离线 fold、graph 写回与读回。
 * 不启动 DSH、不启动后台定时器、不访问网络、不调真模型。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";
import nodeOs from "node:os";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEFAULT_TREE } from "./panel-layout.test.mjs";
import { load, makeCtx } from "./engine-harness.test.mjs";
import { encodeDeltaFrame, sha } from "./graph-fixtures.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const CLIENT = nodePath.join(HERE, "..", "lib", "client.js");
const ENGINE_KEY = Symbol.for("dsh-gokifu.engine");
const ENV_KEYS = [
  "DSH_HOME", "DSH_PROFILE", "DSH_GOKIFU_NO_HEAL", "DSH_GOKIFU_AUTO_BACKFILL_MAX",
  "DSH_GOKIFU_AUTO_BACKFILL_ROUNDS", "DSH_GOKIFU_AUTO_BACKFILL_BUDGET_SEC",
];

function childrenOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (Array.isArray(node)) return node.flatMap(childrenOf);
  return typeof node === "object" ? node.children ?? [] : [];
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of childrenOf(node)) findAll(child, predicate, out);
  return out;
}

function clientTestables() {
  const source = nodeFs.readFileSync(CLIENT, "utf8");
  let loaded = null;
  const fakeWindow = { __ModuleLoader__: { load: (row) => (loaded = row) } };
  new Function("window", source)(fakeWindow);
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useEffect() {},
    useCallback: (callback) => callback,
    useMemo: (factory) => factory(),
  };
  return loaded.factory((spec) => {
    if (spec === "react") return react;
    throw new Error(`意外 require(${spec})`);
  }).__testables;
}

function parentFixture() {
  return {
    id: "session-parent",
    options: { provider: "current-provider", model: "current-model" },
    session: {
      id: "session-parent",
      requestHeader: () => ({ config: { provider: "current-provider", model: "current-model" } }),
    },
  };
}

function summaryResult(text = `## 目标\n- 归档补折\n\n## 已建立事实\n- ${"已完成。".repeat(120)}`) {
  return { stopReason: "completed", structured: { text } };
}

/**
 * 假宿主按**真实形状**造：`0.2.2-rc.2` 与 `0.3.0-rc.1` / `rc.3` 的 `SubagentService`
 * 都没有 `list()`，注册表是类字段 `providers: Map<string, provider>`；
 * `startActivation(spec)` 从**顶层**取 `parent` / `prompt` / `outputSchema`。
 *
 * 早先这个 fixture 给了 `list: () => ["spawn"]` 且 `startActivation` 只把 spec 存起来，
 * 于是「枚举不到后端」「spec 多包了一层 request」两个真缺口都被它盖住 ——
 * 用户点按钮才看见「宿主没有可用的子代理后端」。这里按宿主真会做的事校验一遍。
 */
function runtimeFixture(calls, result = summaryResult()) {
  const providers = new Map([
    ["spawn", { name: "spawn", continuable: false }],
    ["fork", { name: "fork", continuable: false }],
  ]);
  return {
    providers,
    getProvider(name) {
      return providers.get(name);
    },
    async startActivation(spec) {
      // 宿主侧的同款取值：`manager.startExternal` 里 `const { delivery, name, parent } = spec`，
      // 随后 `agents.get(spec.parent.id)` 必须对得上同一个活对象。
      if (spec === null || typeof spec !== "object") throw new Error("startActivation: spec 不是对象");
      if (typeof spec.provider !== "string" || spec.provider === "") throw new Error("startActivation: spec.provider 缺失");
      // ★ 把「枚举后端」与「构造 spec」两道真正串起来：宿主就是这样拿 spec.provider 去注册表查的。
      // 枚举一旦给出一个不存在的名字（例如拿包名当 provider 名），这里立刻炸 —— 不必等真派发。
      if (providers.get(spec.provider) === undefined) throw new Error(`startActivation: 注册表里没有 provider "${spec.provider}"（枚举与派发用了两套名字）`);
      if (spec.parent === null || typeof spec.parent !== "object") throw new Error("startActivation: spec.parent 缺失（宿主从顶层取，不读 spec.request）");
      if (!Array.isArray(spec.prompt) || spec.prompt.length === 0) throw new Error("startActivation: spec.prompt 缺失");
      if (spec.outputSchema === undefined) throw new Error("startActivation: spec.outputSchema 缺失");
      if (spec.request !== undefined) throw new Error("startActivation: spec.request 是旧形状，宿主不读它");
      calls.push(spec);
      return { childId: "session-child-backfill", result: Promise.resolve(result), dispose: async () => {} };
    },
  };
}

function writeDebt(home, id, events = 60) {
  const logDir = nodePath.join(home, "sessions", "--ws--", `session-${id}`);
  nodeFs.mkdirSync(logDir, { recursive: true });
  const rows = [{ type: "session", version: 4, id: `session-${id}` }];
  for (let seq = 1; seq <= events; seq += 1) {
    rows.push({
      seq,
      type: seq % 2 === 1 ? "user/message" : "assistant/message",
      data: { message: { content: [{ type: "text", text: `goal-${id}：第 ${seq} 步` }] } },
    });
  }
  const logFile = nodePath.join(logDir, "session.v4.jsonl.zstd");
  nodeFs.writeFileSync(logFile, zlib.zstdCompressSync(Buffer.from(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)));
  const old = (Date.now() - 600_000) / 1000;
  nodeFs.utimesSync(logFile, old, old);

  const sessionDir = nodePath.join(home, "chess-context", "sessions", id);
  nodeFs.mkdirSync(sessionDir, { recursive: true });
  const now = Date.now();
  nodeFs.writeFileSync(nodePath.join(sessionDir, "graph.json"), JSON.stringify({
    version: 1,
    sessionId: id,
    cwd: home,
    rootUserNodeIds: ["n1"],
    nodes: {
      n1: { id: "n1", kind: "user", seq: 1, text: `goal-${id}`, constraints: [], ts: now },
      n2: { id: "n2", kind: "agent", seq: events, text: "末", ts: now },
    },
    edges: {},
    order: ["n1", "n2"],
    stateIndex: {},
    foldMarks: [],
    createdAt: now,
    updatedAt: now,
  }));
  return sessionDir;
}

async function withFixture(prefix, fn, { debts = ["debt"], config = {}, ctxServices = {} } = {}) {
  const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix));
  const previousEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const previousBridge = globalThis[ENGINE_KEY];
  process.env.DSH_HOME = home;
  // 每个夹具实例都从默认 desktop 起步；需要切换 profile 的用例自己保存/还原，finally 兜底恢复。
  process.env.DSH_PROFILE = "desktop";
  process.env.DSH_GOKIFU_NO_HEAL = "1";
  // 故意给自动路径更大的值；按钮仍必须严格限 1 会话 1 段。
  process.env.DSH_GOKIFU_AUTO_BACKFILL_MAX = "5";
  process.env.DSH_GOKIFU_AUTO_BACKFILL_ROUNDS = "8";
  process.env.DSH_GOKIFU_AUTO_BACKFILL_BUDGET_SEC = "240";
  try {
    const profile = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profile, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profile, "cordis.patch.yml"), "- id: agent-default-model\n  provider: fixture-provider\n  model: fixture-model\n");
    for (const id of debts) writeDebt(home, id);
    const { Engine } = await load();
    const ctx = makeCtx({ services: ctxServices });
    const graphDir = nodePath.join(home, "chess-context");
    const engine = new Engine(ctx, { graphDir, auto: false, closeoutMinEvents: 1, offlineMaxChars: 600, offlineFoldTimeoutMs: 5000, ...config });
    engine.chess.offlineMaxChars = 600;
    engine.chess.offlineFoldTimeoutMs = 5000;
    return await fn({ home, graphDir, engine, ctx, Engine });
  } finally {
    if (previousBridge === undefined) delete globalThis[ENGINE_KEY];
    else globalThis[ENGINE_KEY] = previousBridge;
    for (const key of ENV_KEYS) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
}

function diskMarks(home, id) {
  const file = nodePath.join(home, "chess-context", "sessions", id, "graph.json");
  return JSON.parse(nodeFs.readFileSync(file, "utf8")).foldMarks ?? [];
}

function callRoute(handler, body) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = {
      method: "POST",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(event, callback) {
        if (event === "data") callback(Buffer.from(text, "utf8"));
        if (event === "end") callback();
        return req;
      },
    };
    const res = {
      status: 0,
      writeHead(status) { this.status = status; },
      end(chunk) {
        try {
          resolve({ status: this.status, json: JSON.parse(chunk ?? "") });
        } catch (error) {
          reject(error);
        }
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

export const tests = {};

tests["① 真实总览按钮只发 backfill-subagent；模型可选手填回退与半路由继承"] = async (t) => {
  const T = clientTestables();
  t.eq(T.backfillSubagentRequest({ summarizationProvider: "free-provider", summarizationModel: "free-model" }), {
    action: "backfill-subagent", summarizationProvider: "free-provider", summarizationModel: "free-model",
  });
  t.eq(T.backfillSubagentRequest({ summarizationProvider: "free-provider", summarizationModel: "" }), {
    action: "backfill-subagent", summarizationProvider: "", summarizationModel: "",
  }, "只填一半必须完整继承，不能拼出半个路由");
  t.eq(T.backfillCatalogAvailable({ providers: [{ provider: "empty", models: [] }] }), false, "有 provider、零 model 必须回退到手填");
  t.eq(T.backfillCatalogAvailable({ providers: [{ provider: "ok", models: [{ id: "free" }] }] }), true);

  const buttons = findAll(DEFAULT_TREE, (node) => node.type === "button" && node.props?.["data-backfill-subagent"] === "true");
  t.eq(buttons.length, 1, "总览必须恰好有一个补折子代理按钮");
  t.eq(findAll(DEFAULT_TREE, (node) => node.props?.["data-backfill-provider"] === "summarizationProvider").length, 1);
  t.eq(findAll(DEFAULT_TREE, (node) => node.props?.["data-backfill-model"] === "summarizationModel").length, 1);
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, subagent: true, dispatched: true, childId: "child-ui" }) };
  };
  try {
    buttons[0].props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    t.eq(calls.length, 1, "点一下只能打一次 host 请求");
    t.eq(calls[0].url, "/gokifu/api");
    t.eq(calls[0].body, { action: "backfill-subagent", summarizationProvider: "", summarizationModel: "" });
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
};

tests["② 子代理直接生成真实离线 prompt；免费路由与落盘 foldMark 同源"] = async (t) => {
  await withFixture("gokifu-backfill-button-", async ({ home, engine, ctx }) => {
    const calls = [];
    const report = await globalThis[ENGINE_KEY].runBackfillWithModel({
      parent: parentFixture(), subagents: runtimeFixture(calls),
      summarizationProvider: "free-provider", summarizationModel: "free-model",
    });
    t.eq(report.ok, true, report.error ?? "真实写回必须成功");
    t.eq(report.dispatched, true);
    t.eq(report.persisted, true, "必须重新 load 验证磁盘折痕");
    t.eq(report.segments, 1);
    t.eq(calls.length, 1, "一次点击只能 startActivation 一次");
    t.eq(calls[0].delivery, "caller");
    t.eq(calls[0].agentOptions.provider, "free-provider");
    t.eq(calls[0].agentOptions.model, "free-model");
    const prompt = calls[0].prompt[0].text;
    t.includes(prompt, "goal-debt", "子代理必须拿到真实离线折叠 prompt，不是 CLI 任务书");
    t.includes(prompt, "全是待压缩数据", "归档内容不得变成子代理的新任务");
    t.includes(prompt, "不读写文件", "摘要子代理不得借工具执行归档里的行动请求");
    t.includes(prompt, "structured_output");
    t.notIncludes(prompt, "archive-fold.mjs", "不得绕到固定 magpie 的 CLI");
    const marks = diskMarks(home, "debt");
    t.eq(marks.length, 1);
    t.eq(marks[0].route, { provider: "free-provider", model: "free-model" }, "实际摘要路由必须写进 foldMark");
    t.eq(engine._autoBackfill, undefined, "按钮路径不得创建后台 timeout/interval");
    t.eq(ctx.streamCalls.length, 0, "不得意外走旧 llm.stream 路径");
  });
};

tests["③ 留空使用已保存摘要路由，不继承无关父 agent 当前路由且不改全局配置"] = async (t) => {
  await withFixture("gokifu-backfill-route-saved-", async ({ home, engine }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, true, report.error);
    t.eq(report.inheritedRoute, true);
    t.eq(report.provider, "saved-provider");
    t.eq(report.model, "saved-model");
    t.eq(calls[0].agentOptions.provider, "saved-provider");
    t.eq(calls[0].agentOptions.model, "saved-model");
    t.eq(diskMarks(home, "debt")[0].route, { provider: "saved-provider", model: "saved-model" });
    t.eq(engine.chess.summarizationProvider, "saved-provider", "按钮不得改写已保存 provider");
    t.eq(engine.chess.summarizationModel, "saved-model", "按钮不得改写已保存 model");
    t.eq(engine._autoBackfill, undefined);
  }, { config: { summarizationProvider: "saved-provider", summarizationModel: "saved-model" } });
};

tests["④ 启动失败、空摘要、异常结束、并发第二次都真红且不回退旧模型"] = async (t) => {
  await withFixture("gokifu-backfill-failure-", async ({ engine, ctx }) => {
    const startup = await engine.runBackfillSubagentOnce({
      parent: parentFixture(),
      subagents: { list: () => ["spawn"], startActivation: async () => { throw new Error("spawn denied"); } },
    });
    t.eq(startup.ok, false);
    t.eq(startup.dispatched, false);
    t.includes(startup.error, "spawn denied");

    const empty = await engine.runBackfillSubagentOnce({
      parent: parentFixture(), subagents: runtimeFixture([], { stopReason: "completed", structured: { text: "" } }),
    });
    t.eq(empty.ok, false, "空摘要必须真红");
    t.includes(empty.error, "没有产出摘要");
    t.eq(diskMarks(process.env.DSH_HOME, "debt").length, 0, "失败不得写出折痕");

    let settle;
    const calls = [];
    const pendingRuntime = {
      list: () => ["spawn"],
      async startActivation(spec) {
        calls.push(spec);
        return { childId: "child-pending", result: new Promise((resolve) => (settle = resolve)), dispose: async () => {} };
      },
    };
    const first = engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: pendingRuntime });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: pendingRuntime });
    t.eq(second.ok, false);
    t.eq(second.busy, true, "第一个子代理未结束时第二次必须返回 busy");
    t.eq(calls.length, 1, "并发点击不得派出第二个子代理");
    settle(summaryResult());
    t.eq((await first).ok, true);

    const { mod } = await load();
    t.eq(mod.backfillSubagentOutcome({ stopReason: "error", structured: { text: "late text" } }).ok, false, "异常结束即使带正文也不能算成功");
    t.eq(mod.backfillSubagentOutcome({ stopReason: "completed", structured: { text: "summary" } }).ok, true);
    t.eq(mod.backfillSubagentOutcome({ stopReason: "completed" }).ok, false, "缺 structured_output 不能算成功");
    t.eq(ctx.streamCalls.length, 0, "任何失败分支都不得退回旧同步模型调用");
  });
};

tests["⑤ host 真路由把两个模型键交给同一个引擎桥；缺引擎必须 503"] = async (t) => {
  const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-backfill-route-"));
  const previousHome = process.env.DSH_HOME;
  const previousHeal = process.env.DSH_GOKIFU_NO_HEAL;
  const previousBridge = globalThis[ENGINE_KEY];
  process.env.DSH_HOME = home;
  process.env.DSH_GOKIFU_NO_HEAL = "1";
  try {
    const ui = await import(`${pathToFileURL(nodePath.join(HERE, "..", "src", "ui.mjs")).href}?backfill-button=${Math.random()}`);
    const routes = [];
    ui.apply({
      webServer: { register: (route) => (routes.push(route), () => {}), host: "127.0.0.1" },
      effect: (fn) => fn(),
      get: () => undefined,
    });
    t.eq(routes.length, 1);
    const calls = [];
    globalThis[ENGINE_KEY] = {
      runBackfillWithModel: async (options) => {
        calls.push(options);
        return { ok: true, subagent: true, dispatched: true, childId: "child-route", provider: options.provider, model: options.model };
      },
    };
    const response = await callRoute(routes[0].handler, {
      action: "backfill-subagent", summarizationProvider: "free-provider", summarizationModel: "free-model",
    });
    t.eq(response.status, 200);
    t.eq(response.json.ok, true);
    t.eq(calls, [{ provider: "free-provider", model: "free-model" }]);
    delete globalThis[ENGINE_KEY];
    const missing = await callRoute(routes[0].handler, { action: "backfill-subagent", summarizationProvider: "", summarizationModel: "" });
    t.eq(missing.status, 503);
    t.eq(missing.json.code, "engine-missing");
    t.eq(calls.length, 1, "缺引擎不得退回旧 backfill/closeout 路径");
  } finally {
    if (previousBridge === undefined) delete globalThis[ENGINE_KEY];
    else globalThis[ENGINE_KEY] = previousBridge;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    if (previousHeal === undefined) delete process.env.DSH_GOKIFU_NO_HEAL;
    else process.env.DSH_GOKIFU_NO_HEAL = previousHeal;
    nodeFs.rmSync(home, { recursive: true, force: true });
  }
};

tests["⑥ 落盘提交点：提交前失败保持欠账，提交后清 delta 失败按磁盘真值判成功"] = async (t) => {
  for (const mode of ["return", "throw"]) {
    await withFixture(`gokifu-backfill-flush-${mode}-`, async ({ home, engine }) => {
      engine.persist.flush = () => {
        if (mode === "throw") throw new Error("disk explode");
        return { ok: false, error: "disk full", dirtyKept: true };
      };
      const calls = [];
      const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
      t.eq(report.segments, 0, `${mode}：未提交不得计入产出/完成`);
      t.eq(report.persisted, false, `${mode}：磁盘读回不得承认新折痕`);
      t.eq(report.ok, false, `${mode}：提交前失败必须真红`);
      t.includes(report.error, mode === "throw" ? "离线补折落盘异常" : "离线补折落盘失败");
      t.eq(calls.length, 1);
      t.eq(diskMarks(home, "debt").length, 0, `${mode}：磁盘原图必须仍是零折痕`);
      t.eq((engine.graphs.get("debt")?.foldMarks ?? []).length, 0, `${mode}：常驻图不得提前推进，欠账仍待重试`);
      t.eq(calls.length, 1, `${mode}：夹具确实调用过模型`);
    });
  }
  // graph rename 已提交、后段 delta 清理才失败：磁盘可读 mark 就是已提交，按钮按真实状态报成功。
  // 故障注入落到底层 fs：只在 graph.json rename 之后的 `writeFileSync(deltaFile, "")` 抛错，
  // 证明引擎确实是靠「基线 rename 已发生」判提交，而不是先完整成功再伪造失败。
  for (const mode of ["return", "throw"]) {
    await withFixture(`gokifu-backfill-post-commit-${mode}-`, async ({ home, engine }) => {
      const sessionDir = nodePath.join(home, "chess-context", "sessions", "debt");
      const graphFile = nodePath.join(sessionDir, "graph.json");
      const deltaFile = `${graphFile}.delta.jsonl`;
      const beforeText = nodeFs.readFileSync(graphFile, "utf8");
      const base = sha(beforeText).slice(0, 16);
      const oldDelta = `${encodeDeltaFrame(base, { v: 1, nodes: {}, edges: {}, scalars: { foldMarks: [] } })}\n`;
      nodeFs.writeFileSync(deltaFile, oldDelta, "utf8");
      const originalWrite = nodeFs.writeFileSync;
      let deltaClearFailures = 0;
      nodeFs.writeFileSync = function injectedWrite(file, data, ...args) {
        if (String(file) === deltaFile && data === "") {
          deltaClearFailures += 1;
          const error = new Error("post-commit delta explode");
          error.code = "EIO";
          throw error;
        }
        return originalWrite.call(this, file, data, ...args);
      };
      const realFlush = engine.persist.flush.bind(engine.persist);
      let __flushThrows = 0;
      engine.persist.flush = (...args) => {
        const result = realFlush(...args);
        // throw 模式模拟 engine 调用层异常：底层 flush 已经真实返回 baselineReplaced=true。
        if (mode === "throw" && result?.baselineReplaced === true) { __flushThrows += 1; throw new Error("post-commit delta explode"); }
        return result;
      };
      let report;
      try {
        report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture([]) });
      } finally {
        nodeFs.writeFileSync = originalWrite;
      }
      t.eq(deltaClearFailures, 1, `${mode}：故障必须恰好发生在 graph.json rename 之后的 delta 清理`);
      t.eq(__flushThrows, mode === "throw" ? 1 : 0, `${mode}：要确认提交后异常注入确实抛到了引擎调用层`);
      t.eq(nodeFs.existsSync(deltaFile), true, `${mode}：旧 delta 文件仍存在（提交后清理失败的真实状态）`);
      t.eq(nodeFs.readFileSync(deltaFile, "utf8"), oldDelta, `${mode}：旧 delta 内容未被失败清理截断`);
      t.eq(report.segments, 1, `${mode}：post-commit 夹具必须先生成折痕`);
      t.eq(report.persisted, true, `${mode}：post-commit 后磁盘确实能回读 mark`);
      t.eq(report.ok, true, `${mode}：折痕已可读不得误报失败`);
      t.eq((engine.graphs.get("debt")?.foldMarks ?? []).length, 1, `${mode}：常驻图与磁盘提交状态一致`);
      t.eq(diskMarks(home, "debt").length, 1, `${mode}：夹具必须证明失败发生在提交之后`);
    });
  }
};

tests["⑦ 两个欠账会话且环境允许 5×8 时，一次按钮仍只派一个子代理、只写一段"] = async (t) => {
  await withFixture("gokifu-backfill-two-debts-", async ({ home, engine }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, true, report.error);
    t.eq(calls.length, 1, "补位队列不得派第二个子代理");
    t.eq(report.results.length, 1, "单段模式不得尝试补位会话");
    t.eq(report.segments, 1);
    t.eq(report.persisted, true);
    t.eq(diskMarks(home, "first").length + diskMarks(home, "second").length, 1, "两个会话合计只能新增一段");
    t.eq(engine._autoBackfill, undefined);
  }, { debts: ["first", "second"] });
};

tests["⑧ 发布后取消必须 dispose 同一 activation，收尾前不得释放 busy"] = async (t) => {
  await withFixture("gokifu-backfill-cancel-", async ({ engine, ctx }) => {
    const controller = new AbortController();
    const calls = [];
    let settle;
    let disposeCalls = 0;
    const runtime = {
      list: () => ["spawn"],
      async startActivation(spec) {
        calls.push(spec);
        return {
          childId: "child-cancel",
          result: new Promise((resolve) => { settle = resolve; }),
          dispose: async () => {
            disposeCalls += 1;
            settle({ stopReason: "cancelled", structured: { text: "" } });
          },
        };
      },
    };
    const running = engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtime, signal: controller.signal });
    for (let i = 0; i < 20 && calls.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    t.eq(calls.length, 1, "夹具必须先发布子代理");
    controller.abort();
    let timer;
    const report = await Promise.race([
      running,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("取消后 2 秒仍未收尾")), 2000); }),
    ]).finally(() => clearTimeout(timer));
    t.eq(report.ok, false);
    t.eq(disposeCalls, 1, "取消必须真正 dispose 子代理，不能只 abort 启动信号");
    t.eq(engine._backfillSubagentBusy, false, "dispose/result 收尾后才允许释放 busy");
    t.eq(ctx.streamCalls.length, 0);
  });
};

tests["⑨ tick 异常没有报告时不得被当成零欠账假绿"] = async (t) => {
  await withFixture("gokifu-backfill-missing-report-", async ({ engine }) => {
    // 让 tick 在 listDebts 之前抛错（不是可被单图 loadGraph 捕获的普通坏图）。
    engine.chess.graphDir = { length: 1 };
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, false);
    t.eq(report.error, "补折执行没有返回报告");
    t.eq(report.dispatched, false);
    t.eq(calls.length, 0);
  });
};

tests["⑩ 真正零欠账时不派子代理、不调模型，也不创建后台定时器"] = async (t) => {
  await withFixture("gokifu-backfill-no-debt-", async ({ engine }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, true, report.error);
    t.eq(report.due, 0);
    t.eq(report.dispatched, false);
    t.eq(report.report, "没有待补折会话");
    t.eq(calls.length, 0);
    t.eq(engine._autoBackfill, undefined);
  }, { debts: [] });
};

tests["⑪ 生产服务发现优先使用 registry 中同一个最近活跃 parent，而不是其它 root"] = async (t) => {
  await withFixture("gokifu-backfill-parent-discovery-", async ({ engine, ctx }) => {
    const parent = parentFixture();
    const other = { ...parentFixture(), id: "session-other", options: { provider: "other", model: "other" } };
    const calls = [];
    const runtime = runtimeFixture(calls);
    const registry = {
      get: (id) => id === parent.session.id ? parent : other,
      roots: () => [other],
      list: () => [other, parent],
    };
    ctx.agents = registry;
    ctx.subagents = runtime;
    engine._lastActiveAgent = parent;
    const report = await engine.runBackfillSubagentOnce({});
    t.eq(report.ok, true, report.error);
    t.eq(calls.length, 1);
    t.eq(calls[0].parent === parent, true, "startActivation 必须收到 registry 中的同一个对象");
    t.eq(calls[0].parent === other, false, "不得退回其它 root");
    t.eq(calls[0].agentOptions.provider, "fixture-provider", "路由取 DSH 默认模型，不取父 agent 当前路由");
    t.eq(calls[0].agentOptions.model, "fixture-model");
  });
};

tests["⑫ 后端枚举按宿主真实形状：服务没有 list()，注册表是 providers Map"] = async (t) => {
  const { mod } = await load();
  const { listSubagentBackends } = mod;

  // 真实形状（0.2.2-rc.2 / 0.3.0-rc.1 / rc.3 都长这样）：没有 list，只有 providers。
  // 只认 list 的实现会返回 []，按钮于是恒报「没有可用的子代理后端」。
  const real = { providers: new Map([["spawn", {}], ["fork", {}]]), getProvider: (n) => (n === "spawn" ? {} : undefined) };
  t.eq(listSubagentBackends(real).join(","), "spawn,fork", "必须从 providers 注册表读出后端名");

  // 将来宿主补上 list() 就用它，不多依赖内部字段。
  t.eq(listSubagentBackends({ list: () => ["spawn"], providers: new Map([["fork", {}]]) }).join(","), "spawn", "list() 存在时优先");

  // list() 抛错或返回非字符串，不许把它当「没有后端」，要落到下一路。
  t.eq(listSubagentBackends({ list: () => { throw new Error("boom"); }, providers: new Map([["fork", {}]]) }).join(","), "fork", "list 坏掉要降级而不是归零");
  t.eq(listSubagentBackends({ list: () => [{ name: "spawn" }], getProvider: (n) => (n === "fork" ? {} : undefined) }).join(","), "fork", "list 返回对象数组时不许直接当名字用");

  // 连注册表字段都改名了，还能靠 getProvider 探到已知名。
  t.eq(listSubagentBackends({ getProvider: (n) => (n === "spawn" ? {} : undefined) }).join(","), "spawn", "getProvider 兜底");

  // 什么都没有就是空，调用方负责报错；不许在这里编一个后端出来。
  t.eq(listSubagentBackends({}).length, 0);
  t.eq(listSubagentBackends(null).length, 0);
};

tests["⑬ 派发 spec 必须是扁平的：宿主从顶层取 parent/prompt/outputSchema"] = async (t) => {
  await withFixture("gokifu-backfill-flat-spec-", async ({ engine }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, true, report.error);
    t.eq(calls.length, 1);
    const spec = calls[0];
    // runtimeFixture 的 startActivation 已经按宿主语义读过一遍；这里再把形状写死一次，
    // 让「多包一层 request」在测试名上就看得见，而不是等用户点按钮才发现。
    t.eq(spec.request, undefined, "不许再出现 spec.request 这层包装");
    t.eq(typeof spec.provider, "string", "provider 在顶层");
    t.eq(typeof spec.label, "string", "label 在顶层");
    t.eq(spec.delivery, "caller", "delivery 在顶层");
    t.eq(spec.parent === undefined, false, "parent 在顶层");
    t.eq(Array.isArray(spec.prompt), true, "prompt 在顶层");
    t.eq(spec.outputSchema?.type, "object", "outputSchema 在顶层（宿主用它校验 structured 回传）");
    t.eq(spec.agentOptions?.provider, "fixture-provider", "agentOptions 在顶层");
    // 串联：runtimeFixture 的 startActivation 已按写死宿主的方式查过注册表，
    // 走到这里说明「枚举出的名字」与「派发用的名字」是同一个。
    t.eq(spec.provider, "spawn", "首选 spawn，且必须是注册表里真有的名字（不是包名 subagent-spawn-in-process）");
  });
};

tests["⑭ 日志有坏帧：离线补折不调模型、不提交折痕，回报 incomplete-log 保留欠账"] = async (t) => {
  await withFixture("gokifu-backfill-incomplete-log-", async ({ home, engine }) => {
    const logFile = nodePath.join(home, "sessions", "--ws--", "session-debt", "session.v4.jsonl.zstd");
    nodeFs.appendFileSync(logFile, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]));
    const stale = (Date.now() - 600_000) / 1000;
    nodeFs.utimesSync(logFile, stale, stale);
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(calls.length, 0, "日志不完整不得派子代理调模型");
    t.eq(report.ok, false, "不完整日志不能假装补折成功");
    t.eq(report.persisted, false, "磁盘不得出现新折痕");
    t.eq(report.segments, 0, "不得计入产出");
    t.eq(report.results?.[0]?.stopped, "incomplete-log", `明确回报 incomplete-log：${JSON.stringify(report)}`);
    t.eq(diskMarks(home, "debt").length, 0, "磁盘零折痕");
    t.eq((engine.graphs.get("debt")?.foldMarks ?? []).length, 0, "常驻图零折痕，欠账保留");
  });
};

tests["⑮ 模型等待期间会话恢复活跃：放弃提交旧结果，回报 session-active"] = async (t) => {
  await withFixture("gokifu-backfill-session-active-", async ({ home, engine }) => {
    const calls = [];
    let settle;
    const runtime = {
      providers: new Map([["spawn", {}]]),
      getProvider(name) { return this.providers.get(name); },
      async startActivation(spec) {
        calls.push(spec);
        return { childId: "child-active", result: new Promise((resolve) => { settle = resolve; }), dispose: async () => {} };
      },
    };
    const running = engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtime });
    for (let i = 0; i < 40 && calls.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    t.eq(calls.length, 1, "模型阶段已开始");
    engine.activeSessions.add("debt");
    settle(summaryResult());
    const report = await running;
    engine.activeSessions.delete("debt");
    t.eq(report.ok, false, "活跃会话不得提交离线结果");
    t.eq(report.results?.[0]?.stopped, "session-active", "回报 session-active");
    t.eq(report.segments, 0, "不得计入产出");
    t.eq(report.persisted, false, "磁盘不得出现折痕");
    t.eq(diskMarks(home, "debt").length, 0, "磁盘仍零折痕");
    t.eq((engine.graphs.get("debt")?.foldMarks ?? []).length, 0, "常驻图仍零折痕");
  });
};

tests["⑯ 模型等待期间常驻图被替换：放弃提交旧结果，回报 graph-changed"] = async (t) => {
  await withFixture("gokifu-backfill-graph-changed-", async ({ home, engine }) => {
    const { fromJSON, toJSON, clearDirty } = await import("../src/rooms/kifu-model.mjs");
    const calls = [];
    let settle;
    const runtime = {
      providers: new Map([["spawn", {}]]),
      getProvider(name) { return this.providers.get(name); },
      async startActivation(spec) {
        calls.push(spec);
        return { childId: "child-changed", result: new Promise((resolve) => { settle = resolve; }), dispose: async () => {} };
      },
    };
    const running = engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtime });
    for (let i = 0; i < 40 && calls.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    t.eq(calls.length, 1, "模型阶段已开始");
    const oldGraph = engine.graphs.get("debt");
    t.ok(oldGraph !== undefined, "离线补折开始时常驻图存在");
    const replacement = fromJSON(toJSON(oldGraph));
    clearDirty(replacement);
    engine.graphs.set("debt", replacement);
    settle(summaryResult());
    const report = await running;
    t.eq(report.ok, false, "常驻图被替换后不得提交旧结果");
    t.eq(report.results?.[0]?.stopped, "graph-changed", "回报 graph-changed");
    t.eq(report.segments, 0, "不得计入产出");
    t.eq(diskMarks(home, "debt").length, 0, "磁盘仍零折痕");
    t.eq((engine.graphs.get("debt")?.foldMarks ?? []).length, 0, "新常驻图不沾旧结果");
    t.eq((oldGraph?.foldMarks ?? []).length, 0, "旧图对象也未被提交污染");
  });
};

tests["⑰ 补折候选继承常驻图 dirty：全量补折后未刷盘的节点变更写入 Markdown，常驻图清 dirty"] = async (t) => {
  await withFixture("gokifu-backfill-dirty-transfer-", async ({ home, engine }) => {
    const { markNodeDirty, peekDirty } = await import("../src/rooms/kifu-model.mjs");
    const sid = "debt";
    const loaded = engine.persist.load({ id: sid, cwd: "" });
    const resident = loaded.graph;
    engine.graphs.set(sid, resident);
    const seed = engine.persist.flush({ id: sid, cwd: resident.cwd ?? "" }, resident, { tree: true });
    t.eq(seed.ok, true, "先写入基线并标记树已写过");
    resident.nodes.n1.text = "dirty-pending-marker";
    markNodeDirty(resident, "n1");
    t.eq(peekDirty(resident).empty, false, "常驻图有未刷盘 dirty");
    const nodeDoc = nodePath.join(home, "chess-context", "sessions", sid, "nodes", "n1.md");
    t.includes(nodeFs.readFileSync(nodeDoc, "utf8").includes("dirty-pending-marker"), false, "基线 md 还未包含 pending 变更");

    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture([]) });
    t.eq(report.ok, true, report.error);
    t.eq(report.segments, 1);
    const residentAfter = engine.graphs.get(sid);
    t.eq(residentAfter === resident, true, "常驻图保持原对象身份");
    t.eq(peekDirty(residentAfter).empty, true, "提交成功后常驻图 dirty 清空");
    const indexDoc = nodeFs.readFileSync(nodePath.join(home, "chess-context", "sessions", sid, "index.md"), "utf8");
    t.includes(indexDoc, "dirty-pending-marker", "候选继承的 dirty 节点必须进入索引追加");
    // 普通 full 落盘按既有节流只把 dirty 节点排入 Markdown 写入队列，下一次落盘要把它写出来。
    t.eq(nodeFs.readFileSync(nodeDoc, "utf8").includes("dirty-pending-marker"), false, "普通 full 不立即补写 Markdown（既有节流）");
    const followUp = engine.persist.flush({ id: sid, cwd: residentAfter.cwd ?? "" }, residentAfter);
    t.eq(followUp.ok, true, followUp.error);
    t.includes(nodeFs.readFileSync(nodeDoc, "utf8"), "dirty-pending-marker", "候选继承的 dirty 节点必须进入 Markdown 写入队列并在下次落盘写出");
    const disk = JSON.parse(nodeFs.readFileSync(nodePath.join(home, "chess-context", "sessions", sid, "graph.json"), "utf8"));
    t.eq(disk.nodes.n1.text, "dirty-pending-marker", "磁盘基线也包含旧的 dirty 变更");
    t.eq(disk.foldMarks.length, 1, "磁盘含本轮补折折痕");
  });
};

tests["⑱ 补折提交前失败：常驻图 dirty 保留、不写脏节点 Markdown、不落折痕"] = async (t) => {
  await withFixture("gokifu-backfill-dirty-keep-on-fail-", async ({ home, engine }) => {
    const { markNodeDirty, peekDirty } = await import("../src/rooms/kifu-model.mjs");
    const sid = "debt";
    const loaded = engine.persist.load({ id: sid, cwd: "" });
    const resident = loaded.graph;
    engine.graphs.set(sid, resident);
    const seed = engine.persist.flush({ id: sid, cwd: resident.cwd ?? "" }, resident, { tree: true });
    t.eq(seed.ok, true, "先写入基线");
    resident.nodes.n1.text = "dirty-keep-marker";
    markNodeDirty(resident, "n1");
    engine.persist.flush = () => ({ ok: false, error: "injected pre-commit failure", dirtyKept: true });
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture([]) });
    t.eq(report.ok, false, "未提交必须失败");
    t.eq(report.persisted, false, "磁盘没有折痕");
    t.eq(diskMarks(home, "debt").length, 0, "磁盘仍零折痕");
    t.eq(peekDirty(resident).empty, false, "失败后常驻图 dirty 仍保留");
    const nodeDoc = nodePath.join(home, "chess-context", "sessions", sid, "nodes", "n1.md");
    t.includes(nodeFs.readFileSync(nodeDoc, "utf8").includes("dirty-keep-marker"), false, "失败时不写候选 Markdown");
    t.eq((resident.foldMarks ?? []).length, 0, "常驻图不提前推进折痕");
  });
};

tests["⑲ 补折默认模型只读当前实例 DSH_PROFILE，不读其他 profile；非法值回落 desktop"] = async (t) => {
  await withFixture("gokifu-backfill-profile-default-", async ({ home, engine }) => {
    const webDir = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(webDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(webDir, "cordis.patch.yml"), "- id: agent-default-model\n  provider: web-provider\n  model: web-model\n");
    const previous = process.env.DSH_PROFILE;
    try {
      process.env.DSH_PROFILE = "web";
      const calls = [];
      const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
      t.eq(report.ok, true, report.error);
      t.eq(calls[0].agentOptions.provider, "web-provider", "必须读取当前实例 profile=web 的默认模型");
      t.eq(calls[0].agentOptions.model, "web-model");
      const { readDefaultModel } = await import("../src/rooms/offline-fold.mjs");
      const fallback = readDefaultModel(home, "../web/../other");
      t.eq(fallback.provider, "fixture-provider", "非法 profile 名必须回落 desktop，不能遍历其它 profile");
      t.eq(fallback.model, "fixture-model");
    } finally {
      if (previous === undefined) delete process.env.DSH_PROFILE;
      else process.env.DSH_PROFILE = previous;
    }
  }, { debts: ["debt", "web-debt"] });
};

tests["⑳ 安全：补折子代理固定到独立无工具 preset；宿主不支持独立 preset 时拒绝派发"] = async (t) => {
  await withFixture("gokifu-backfill-preset-", async ({ engine, ctx }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, true, report.error);
    t.eq(calls.length, 1, "应派发一次");
    t.eq(calls[0].agentPreset, "gokifu-offline-summary", "必须把子代理固定到独立 preset，不能继承父代理工具集");
    t.eq(ctx.registeredPresets.length, 1, "应动态注册一次独立 preset");
    const def = ctx.registeredPresets[0];
    t.eq(def.id, "gokifu-offline-summary");
    t.eq(def.plugins.length, 1, "preset 不允许挂任何工具插件，只留工具守卫");
    t.eq(def.plugins[0].name, "dsh-gokifu-compact/offline-guard", "preset 唯一成员必须是 offline-guard");
  });
  await withFixture("gokifu-backfill-preset-missing-", async ({ engine }) => {
    const calls = [];
    const report = await engine.runBackfillSubagentOnce({ parent: parentFixture(), subagents: runtimeFixture(calls) });
    t.eq(report.ok, false, "缺少 agentPresets 服务时必须拒绝派发");
    t.includes(report.error, "无法限制补折子代理的工具权限", "错误需说明无法限制工具权限");
    t.eq(calls.length, 0, "安全拒绝时不得调用 startActivation");
  }, { ctxServices: { agentPresets: null } });
};

tests["㉑ 安全：offline-guard 只保留 structured_output；宿主无 restrict 时 fail-closed"] = async (t) => {
  const guard = await import("../src/rooms/offline-tool-guard.mjs");
  const restricted = [];
  const tools = {
    definitions: () => [
      { name: "bash" },
      { name: "read_file" },
      { name: "structured_output" },
      { name: "bash" },
    ],
    restrict(filter) { restricted.push(filter); },
  };
  guard.apply({ tools });
  t.eq(restricted.length, 1, "应调用一次 tools.restrict");
  t.eq(JSON.stringify(restricted[0]), JSON.stringify({ allow: [] }), "统一用 allow:[] 遮蔽全部继承工具（含晚注册），子代理自带 structured_output 仍可用");
  let threw = false;
  try {
    guard.apply({ tools: { definitions: () => [] } });
  } catch (error) {
    threw = /restrict is unavailable/.test(String(error?.message ?? error));
  }
  t.eq(threw, true, "宿主无 tools.restrict 时守卫必须 fail-closed 抛错");
};
