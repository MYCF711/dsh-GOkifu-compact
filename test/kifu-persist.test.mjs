/**
 * kifu-persist.test.mjs —— R01 落盘房间的直测（A2-2，2026-10-30）
 *
 * 为什么必须单开一个文件：`persist-incremental` 是**经 engine 间接覆盖**的，它证明不了
 * 「写序 / 失败注入 / 字节等价」这三件事 —— 而这三件正是 R01 的契约本体。
 *
 * 本文件用**假 port**（记录每次 fs 调用，并能在指定点注入异常）+ 临时目录，钉住：
 *   ① 写序：`_ORDER` 逐项（index → nodes → graphTmp → rename → delta → clearDirty）；
 *   ② 三个失败注入点：rename 之前 / rename 之后清 delta 之前 / 半写帧；
 *   ③ 字节等价：`store.flush` 的产物 vs R00 纯函数（toJSON/renderIndexMd/renderNodeMd/encodeDeltaFrame）
 *      逐字节相同 —— 把落盘字节钉在 R00 上，任何漂移都红；
 *   ④ `load` 遇坏 JSON / 版本不符 ⇒ `{repaired:true, repairedReason}` + 空图，**不静默**。
 */

import nodeFs from "node:fs";
import os from "node:os";
import nodePath from "node:path";

import {
  _ORDER,
  createFsPort,
  createPersistStore,
  graphRoot,
  safeSessionId,
  sessionPaths,
  LEDGER_BUDGET_FILE,
  INDEX_APPEND_LIMIT,
  DELTA_COMPACT_MIN,
  DELTA_COMPACT_RATIO,
} from "../src/rooms/kifu-persist.mjs";
import {
  addAgentNode,
  addEdge,
  addUserNodeId,
  clearDirty,
  createGraph,
  deltaFromDirty,
  encodeDeltaFrame,
  peekDirty,
  renderIndexMd,
  renderNodeMd,
  settleEdge,
  sha,
  toJSON,
} from "./graph-fixtures.mjs";

/* ───────────────────────────── 夹具 ───────────────────────────── */

function tmpRoot() {
  return nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "gokifu-r01-"));
}

/**
 * 假 port：包真实 fs，记录调用序列，并可在指定点注入异常。
 * @param {{failWhen?: (op: string, args: any[]) => boolean}} [opts]
 */
function makePort(opts = {}) {
  const ops = [];
  const failWhen = opts.failWhen ?? (() => false);
  const wrap = (name) => (...args) => {
    ops.push({ op: name, args });
    if (failWhen(name, args)) throw new Error(`injected-${name}`);
    return nodeFs[name](...args);
  };
  return {
    ops,
    port: {
      readFileSync: wrap("readFileSync"),
      writeFileSync: wrap("writeFileSync"),
      appendFileSync: wrap("appendFileSync"),
      renameSync: wrap("renameSync"),
      statSync: wrap("statSync"),
      existsSync: wrap("existsSync"),
      mkdirSync: wrap("mkdirSync"),
      rmSync: wrap("rmSync"),
      readdirSync: wrap("readdirSync"),
    },
    /** 只看写类操作（读/探测过滤掉），用于写序断言。 */
    writes() {
      return ops.filter((o) => ["writeFileSync", "appendFileSync", "renameSync", "mkdirSync", "rmSync"].includes(o.op));
    },
  };
}

/** 造一张小图：1 个用户节点 + 1 个 agent 节点 + 1 条边（不走 keeper，直接建）。 */
function buildGraph(sessionId = "s1") {
  const g = createGraph({ sessionId, cwd: "D:/tmp/proj" });
  addUserNodeId(g, { seq: 1, turn: 1, text: "用户目标：把落盘房间抽出来" });
  return g;
}

function withTmp(fn) {
  const root = tmpRoot();
  try {
    return fn(root);
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────────────────────────── 用例 ───────────────────────────── */

export const tests = {
  "常量与路径：LEDGER_BUDGET_FILE / INDEX_APPEND_LIMIT / DELTA_COMPACT_* / safeSessionId / graphRoot / sessionPaths"(t) {
    t.eq(LEDGER_BUDGET_FILE, "ledger-budget.json", "预算文件名");
    t.eq(INDEX_APPEND_LIMIT, 256 * 1024, "index.md 追加上限");
    t.eq(DELTA_COMPACT_MIN, 64 * 1024, "delta 压缩下限");
    t.eq(DELTA_COMPACT_RATIO, 0.2, "delta 压缩比例");
    t.eq(safeSessionId("a/b:c d"), "a_b_c_d", "会话 id 净化");
    t.eq(safeSessionId(undefined), "session", "缺省会话 id");
    t.eq(graphRoot({ graphDir: "D:/g", dshHome: "D:/h" }), "D:/g", "graphDir 非空优先");
    t.eq(graphRoot({ graphDir: "", dshHome: "D:/h" }), nodePath.join("D:/h", "chess-context"), "否则 <dshHome>/chess-context");
    const p = sessionPaths("/root", "sid");
    t.eq(p.dir, nodePath.join("/root", "sessions", "sid"), "dir");
    t.eq(p.graphFile, nodePath.join(p.dir, "graph.json"), "graphFile");
    t.eq(p.deltaFile, `${p.graphFile}.delta.jsonl`, "deltaFile");
    t.eq(p.indexFile, nodePath.join(p.dir, "index.md"), "indexFile");
    t.eq(p.nodesDir, nodePath.join(p.dir, "nodes"), "nodesDir");
    t.eq(p.budgetFile, nodePath.join("/root", "ledger-budget.json"), "budgetFile");
  },

  "写序：首次 flush 的 onStep 序列必须逐项等于 _ORDER"(t) {
    withTmp((root) => {
      const steps = [];
      const { port } = makePort();
      const store = createPersistStore({ port, root, onStep: (s) => steps.push(s) });
      const g = buildGraph();
      const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      t.eq(r.ok, true, "首次 flush 应成功");
      t.eq(steps, _ORDER, "写序必须逐项相同（index→nodes→graphTmp→rename→delta→clearDirty）");
      t.eq(r.wroteBaseline, true, "首次必须写基线");
      t.eq(peekDirty(g).empty, true, "flush 成功后 dirty 必须清空");
    });
  },

  "写序（稳态）：追加帧只走 index→delta→clearDirty，且顺序是 _ORDER 的子序列"(t) {
    withTmp((root) => {
      const steps = [];
      const { port } = makePort();
      const store = createPersistStore({ port, root, onStep: (s) => steps.push(s) });
      const g = buildGraph();
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      steps.length = 0;
      addUserNodeId(g, { seq: 2, turn: 2, text: "第二条" });
      const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      t.eq(r.ok, true, "稳态 flush 应成功");
      t.eq(r.wroteDelta, true, "稳态必须写 delta 帧");
      t.eq(steps, ["index", "delta", "clearDirty"], "稳态写序：追加 index → 追加 delta → 清 dirty");
      // 子序列校验（顺序不许乱）
      let i = 0;
      for (const s of steps) {
        while (i < _ORDER.length && _ORDER[i] !== s) i += 1;
        t.ok(i < _ORDER.length, `步 ${s} 必须是 _ORDER 的子序列（顺序不许乱）`);
        i += 1;
      }
    });
  },

  "失败注入①：rename 之前抛（graph.json.tmp 写失败）⇒ {ok:false} 且 dirty 保留，下次 flush 补齐"(t) {
    withTmp((root) => {
      const { port } = makePort({ failWhen: (op, args) => op === "writeFileSync" && String(args[0]).endsWith(".tmp") });
      const store = createPersistStore({ port, root });
      const g = buildGraph();
      const bad = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      t.eq(bad.ok, false, "注入失败必须返回 ok:false");
      t.eq(bad.dirtyKept, true, "必须声明 dirty 保留");
      t.eq(peekDirty(g).empty, false, "图上的 dirty 必须没被清（宁可重复写，不可丢变更）");
      t.eq(nodeFs.existsSync(sessionPaths(root, "s1").graphFile), false, "基线不该被写出来");

      // 换健康的 port 重试：这一轮的变更必须全部落地
      const healthy = makePort();
      const store2 = createPersistStore({ port: healthy.port, root });
      const ok = store2.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      t.eq(ok.ok, true, "重试必须成功");
      t.eq(peekDirty(g).empty, true, "重试后 dirty 清空");
      const text = nodeFs.readFileSync(sessionPaths(root, "s1").graphFile, "utf8");
      t.includes(text, "s1", "基线内容含会话 id");
    });
  },

  "失败注入②：rename 之后、清 delta 之前抛 ⇒ dirty 保留；旧帧 baseHash 不符被整体忽略"(t) {
    withTmp((root) => {
      // 第一次正常落盘 + 追加一帧
      const { port } = makePort();
      const store = createPersistStore({ port, root });
      const g = buildGraph();
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      addUserNodeId(g, { seq: 2, turn: 2, text: "稳态帧" });
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      const p = sessionPaths(root, "s1");
      const deltaBefore = nodeFs.readFileSync(p.deltaFile, "utf8");
      t.ok(deltaBefore.length > 0, "稳态后 delta 必须非空");

      // 强制全量重写，并让「清 delta」这一步抛
      addUserNodeId(g, { seq: 3, turn: 3, text: "强写帧" });
      const badPort = makePort({ failWhen: (op, args) => op === "writeFileSync" && String(args[0]).endsWith(".delta.jsonl") });
      const store2 = createPersistStore({ port: badPort.port, root });
      const bad = store2.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { full: true });
      t.eq(bad.ok, false, "清 delta 失败必须 ok:false");
      t.eq(peekDirty(g).empty, false, "dirty 必须保留");
      // 基线已被 rename（提交点已过），delta 里是旧帧
      const deltaAfter = nodeFs.readFileSync(p.deltaFile, "utf8");
      t.eq(deltaAfter, deltaBefore, "清 delta 失败 ⇒ 旧帧仍在（这正是崩溃场景）");

      // 加载：旧帧的 baseHash 与新基线不符 ⇒ 整体忽略，图仍正确（含强写帧）
      const store3 = createPersistStore({ port: makePort().port, root });
      const loaded = store3.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(loaded.repaired, false, "基线本身可读，不算 repaired");
      const ids = Object.keys(loaded.graph.nodes);
      t.eq(ids.length, Object.keys(g.nodes).length, "节点数必须与写入的一致（旧帧被忽略）");
      t.eq(peekDirty(loaded.graph).empty, true, "从磁盘读回的图 dirty 应为空");
    });
  },

  "失败注入③：半写帧 ⇒ load 截断到最后一个好帧并报 truncatedFrames"(t) {
    withTmp((root) => {
      const { port } = makePort();
      const store = createPersistStore({ port, root });
      const g = buildGraph();
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      addUserNodeId(g, { seq: 2, turn: 2, text: "好帧" });
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);

      const p = sessionPaths(root, "s1");
      const good = nodeFs.readFileSync(p.deltaFile, "utf8");
      nodeFs.writeFileSync(p.deltaFile, `${good}0123456789abcdef\tdeadbeef\t{"v":1,"ops":[`, "utf8");

      const warns = [];
      const store2 = createPersistStore({ port: makePort().port, root, onWarn: (lvl, line) => warns.push([lvl, line]) });
      const loaded = store2.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(loaded.repaired, false, "半写帧不算 repaired（好帧仍可用）");
      t.eq(loaded.truncatedFrames, 1, "必须报 truncatedFrames=1");
      t.eq(Object.keys(loaded.graph.nodes).length, Object.keys(g.nodes).length, "好帧必须全部应用");
      t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), good, "delta 文件必须被截回最后一个好帧");
      t.eq(warns.length, 1, "必须 warn 一行");
      t.includes(warns[0][1], "坏帧", "warn 文案要说明坏帧");
    });
  },

  "字节等价：store.flush 的产物与 R00 纯函数逐字节相同（index / nodes / graph.json / delta）"(t) {
    withTmp((root) => {
      // 两张图必须逐字节同源：把 Date.now 钉死，否则 createdAt/ts 差 1ms 就永远不可能等价。
      const realNow = Date.now;
      Date.now = () => 1700000000000;
      try {
      const p = sessionPaths(root, "s1");
      // A 路：store
      const store = createPersistStore({ port: makePort().port, root });
      const gA = buildGraph();
      t.eq(store.flush({ id: "s1", cwd: "D:/tmp/proj" }, gA).ok, true, "store flush");

      // B 路：直接调 R00 的纯函数（同样的图，另一份副本）
      const gB = buildGraph();
      nodeFs.mkdirSync(p.nodesDir, { recursive: true });
      nodeFs.writeFileSync(p.indexFile.replace("index.md", "index.direct.md"), renderIndexMd(gB), "utf8");
      for (const id of Object.keys(gB.nodes)) nodeFs.writeFileSync(nodePath.join(p.nodesDir, `${id}.direct.md`), renderNodeMd(gB, id), "utf8");
      const directGraph = toJSON(gB);
      nodeFs.writeFileSync(`${p.graphFile}.direct`, directGraph, "utf8");

      // index.md
      t.eq(nodeFs.readFileSync(p.indexFile, "utf8"), nodeFs.readFileSync(p.indexFile.replace("index.md", "index.direct.md"), "utf8"), "index.md 逐字节相同");
      // nodes/*.md
      for (const id of Object.keys(gA.nodes)) {
        const a = nodeFs.readFileSync(nodePath.join(p.nodesDir, `${id}.md`), "utf8");
        const b = nodeFs.readFileSync(nodePath.join(p.nodesDir, `${id}.direct.md`), "utf8");
        t.eq(a, b, `nodes/${id}.md 逐字节相同`);
      }
      // graph.json
      const storeGraph = nodeFs.readFileSync(p.graphFile, "utf8");
      t.eq(storeGraph, directGraph, "graph.json 逐字节相同（toJSON）");
      t.eq(storeGraph, toJSON(gA), "store 落盘的就是 toJSON(g)");

      // delta：稳态追加一帧，与 encodeDeltaFrame(base, deltaFromDirty(...)) 逐字节比较
      clearDirty(gB); // store.flush 已经把 gA 的初始 dirty 清掉，B 路要同步到「稳态起点」
      addUserNodeId(gA, { seq: 2, turn: 2, text: "稳态帧" });
      addUserNodeId(gB, { seq: 2, turn: 2, text: "稳态帧" });
      const dirtyB = peekDirty(gB);
      const base = sha(directGraph).slice(0, 16);
      const frameB = encodeDeltaFrame(base, deltaFromDirty(gB, dirtyB));
      t.eq(store.flush({ id: "s1", cwd: "D:/tmp/proj" }, gA).ok, true, "store 稳态 flush");
      const deltaA = nodeFs.readFileSync(p.deltaFile, "utf8");
      t.eq(deltaA, frameB, "delta 帧逐字节相同（编码器是 R00 的）");
      } finally {
        Date.now = realNow;
      }
    });
  },

  "load：坏 JSON ⇒ {repaired:true, repairedReason} 且得到空图（不得静默）"(t) {
    withTmp((root) => {
      const p = sessionPaths(root, "s1");
      nodeFs.mkdirSync(p.dir, { recursive: true });
      nodeFs.writeFileSync(p.graphFile, "{ 这不是 JSON", "utf8");
      const store = createPersistStore({ port: makePort().port, root });
      const r = store.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(r.repaired, true, "必须报 repaired");
      t.ok(typeof r.repairedReason === "string" && r.repairedReason.length > 0, "必须给原因");
      t.eq(Object.keys(r.graph.nodes).length, 0, "必须得到空图");
      t.eq(r.graph.sessionId, "s1", "空图仍带会话 id");
    });
  },

  "load：版本不符 ⇒ repaired 且原因点名版本（不得静默降级）"(t) {
    withTmp((root) => {
      const p = sessionPaths(root, "s1");
      nodeFs.mkdirSync(p.dir, { recursive: true });
      nodeFs.writeFileSync(p.graphFile, JSON.stringify({ version: 99, nodes: {}, edges: {}, order: [] }), "utf8");
      const store = createPersistStore({ port: makePort().port, root });
      const r = store.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(r.repaired, true, "版本不符必须 repaired");
      t.includes(String(r.repairedReason).toLowerCase(), "version", "原因必须点名版本");
    });
  },

  "C695 load：delta 坏了不许把基线丢成空图（基线是基线的事，delta 是 delta 的事）"(t) {
    withTmp((root) => {
      const p = sessionPaths(root, "s1");
      nodeFs.mkdirSync(p.dir, { recursive: true });
      const g = createGraph({ sessionId: "s1", cwd: "D:/tmp/proj" });
      addUserNodeId(g, { seq: 1, text: "根目标" });
      const base = sha(JSON.stringify(g, null, 1)).slice(0, 16);
      nodeFs.writeFileSync(p.graphFile, JSON.stringify(g, null, 1), "utf8");
      // 坏 delta：版本不符的帧（applyDelta 会抛）
      nodeFs.writeFileSync(p.deltaFile, encodeDeltaFrame(base, { v: 99 }) + "\n", "utf8");
      const store = createPersistStore({ port: makePort().port, root });
      const r = store.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(r.repaired, false, "基线本身是好的 ⇒ 不是 repaired");
      t.eq(Object.keys(r.graph.nodes).length, 1, "基线里的节点必须还在（旧代码会整份丢成空图）");
      t.ok(typeof r.deltaDropped === "string" && r.deltaDropped.length > 0, "必须如实报出 delta 为什么被丢掉");
    });
  },

  "C693 load：坏图必须留 .bak 备份（不许静默覆盖成空图且无备份）"(t) {
    withTmp((root) => {
      const p = sessionPaths(root, "s1");
      nodeFs.mkdirSync(p.dir, { recursive: true });
      nodeFs.writeFileSync(p.graphFile, "{ 坏掉的图", "utf8");
      const store = createPersistStore({ port: makePort().port, root });
      const r = store.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(r.repaired, true, "坏图必须 repaired");
      t.ok(typeof r.repairedBackup === "string", "必须给出备份路径");
      t.eq(nodeFs.existsSync(r.repairedBackup), true, "备份文件必须真的存在");
      t.eq(nodeFs.readFileSync(r.repairedBackup, "utf8"), "{ 坏掉的图", "备份必须是原文件逐字");
    });
  },

  "persistBudget：原子写并回 {ok:true}；失败回 {ok:false,error} 不抛"(t) {
    withTmp((root) => {
      const store = createPersistStore({ port: makePort().port, root });
      const ok = store.persistBudget({ none: 3, samples: 3 });
      t.eq(ok.ok, true, "正常应 ok");
      const text = nodeFs.readFileSync(nodePath.join(root, LEDGER_BUDGET_FILE), "utf8");
      t.includes(text, "\"samples\": 3", "落盘内容");
      const badPort = makePort({ failWhen: (op) => op === "renameSync" });
      const bad = createPersistStore({ port: badPort.port, root }).persistBudget({ samples: 1 });
      t.eq(bad.ok, false, "失败应回 ok:false");
      t.ok(typeof bad.error === "string" && bad.error.length > 0, "必须带 error");
    });
  },

  "forget：清掉三张表后，同一会话重新从磁盘加载（不残留内存态）"(t) {
    withTmp((root) => {
      const store = createPersistStore({ port: makePort().port, root });
      const g = buildGraph();
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      addUserNodeId(g, { seq: 2, turn: 2, text: "第二" });
      store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
      store.forget("s1");
      const again = store.load({ id: "s1", cwd: "D:/tmp/proj" });
      t.eq(Object.keys(again.graph.nodes).length, Object.keys(g.nodes).length, "重载后节点数一致");
      t.eq(again.truncatedFrames, 0, "不该有坏帧");
    });
  },
};

tests["C111 tree 落盘自愈陈旧节点文档（回滚/合并留下的 md 必须清掉）"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    // 自建最小图（不借 buildGraph：那条夹具的节点集合不适合断言「删一个留一个」）
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "把测试跑绿" });
    const eid = addEdge(g, { from: u, intent: "跑测试", action: "bash(npm test)", evidence: { start: 2, end: 3 } });
    const n = addAgentNode(g, { seq: 4, goal: "跑测试", worldHash: "W1", constraintHash: "C1", via: eid }).id;
    settleEdge(g, eid, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
    const paths = sessionPaths(root, "s1");
    const md = (id) => nodePath.join(paths.nodesDir, id + ".md");
    t.eq(nodeFs.existsSync(md(u)), true, "首次 flush 必须写出用户节点 md");
    t.eq(nodeFs.existsSync(md(n)), true, "首次 flush 必须写出 agent 节点 md");

    // 模拟「写了又回滚」：agent 节点从图里消失，再走一次 tree 落盘
    delete g.nodes[n];
    g.order = g.order.filter((id) => id !== n);
    nodeFs.writeFileSync(nodePath.join(paths.nodesDir, "keep-me.txt"), "x", "utf8");
    const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    t.eq(r.ok, true, "tree 落盘应成功");
    t.eq(nodeFs.existsSync(md(n)), false, `已不在图里的 ${n}.md 必须被清掉`);
    t.eq(nodeFs.existsSync(md(u)), true, "仍在图里的节点文档不许删");
    t.eq(nodeFs.existsSync(nodePath.join(paths.nodesDir, "keep-me.txt")), true, "非节点文件一律不碰");
  });
};

tests["C111-2 假 port 必须与 createFsPort 的接口一致（缺方法会被 try/catch 静默吞掉）"] = (t) => {
  // 真实教训：C111 的清理逻辑用 `port.readdirSync`，而假 port 没有该方法
  // ⇒ 清理抛错、被 catch 吞掉、测试看到「没清理」却以为是实现问题。
  const real = createFsPort();
  const fake = makePort().port;
  for (const key of Object.keys(real)) {
    t.eq(typeof fake[key], "function", `假 port 缺少 createFsPort 的方法 "${key}" —— 注入方与真实实现接口必须一致`);
  }
};

tests["C112 回滚后 index.md 必须跟着图重渲染（不许残留已删节点）"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "把测试跑绿" });
    const eid = addEdge(g, { from: u, intent: "跑测试", action: "bash(npm test)", evidence: { start: 2, end: 3 } });
    const n = addAgentNode(g, { seq: 4, goal: "跑测试", worldHash: "W1", constraintHash: "C1", via: eid }).id;
    settleEdge(g, eid, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    const paths = sessionPaths(root, "s1");
    t.eq(nodeFs.readFileSync(paths.indexFile, "utf8").includes(n), true, "首次渲染必须包含 agent 节点");

    // 模拟回滚：agent 节点从图里消失
    delete g.nodes[n];
    g.order = g.order.filter((x) => x !== n);
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    const index = nodeFs.readFileSync(paths.indexFile, "utf8");
    t.eq(index.includes(n), false, `回滚后 index.md 不许还写着 ${n}（否则人看索引 = 看旧状态）`);
    t.eq(index.includes(u), true, "仍存在的节点必须还在索引里");
  });
};

tests["C133 任意写序点失败：磁盘上的图必须仍可解析，且节点集只会是「旧」或「新」"] = (t) => {
  // 泛化 C111 那三个手挑注入点：把失败打到稳态落盘的**每一个** fs 操作上，
  // 不允许出现「既不是旧图也不是新图」的第三种状态（那意味着半写/丢数据）。
  let checked = 0;
  for (let failIndex = 1; failIndex <= 8; failIndex += 1) {
    withTmp((root) => {
      // 先正常落一版基线
      const okStore = createPersistStore({ port: makePort().port, root });
      const base = buildGraph();
      okStore.flush({ id: "s1", cwd: "D:/tmp/proj" }, base);
      const beforeIds = Object.keys(base.nodes).sort();

      // 再加一个节点，然后在第 failIndex 次 fs 操作上失败
      let ops = 0;
      const badPort = makePort({
        failWhen: () => {
          ops += 1;
          return ops === failIndex;
        },
      });
      const badStore = createPersistStore({ port: badPort.port, root });
      addUserNodeId(base, { seq: 777, turn: 77, text: `第 ${failIndex} 次注入` });
      const afterIds = Object.keys(base.nodes).sort();
      const bad = badStore.flush({ id: "s1", cwd: "D:/tmp/proj" }, base);

      // 失败之后必须能用新 store 读回来，且节点集是两者之一
      const reload = createPersistStore({ port: makePort().port, root }).load({ id: "s1", cwd: "D:/tmp/proj" });
      const loadedIds = Object.keys(reload.graph.nodes).sort();
      const asBefore = JSON.stringify(loadedIds) === JSON.stringify(beforeIds);
      const asAfter = JSON.stringify(loadedIds) === JSON.stringify(afterIds);
      t.eq(asBefore || asAfter, true, `failIndex=${failIndex}（ok=${bad.ok}）读回的节点集既不是旧图也不是新图：${loadedIds.join(",")}`);
      if (!bad.ok) {
        t.eq(peekDirty(base).empty, false, `failIndex=${failIndex} 失败后 dirty 必须保留（下次重试还要写）`);
        checked += 1;
      }
    });
  }
  t.eq(checked >= 4, true, `至少要有 4 个注入点真的失败（否则判据空转），实际 ${checked}`);
};

tests["C142-3 内存图为空（graph.json 读不出时的兜底）绝不许清 nodes/"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    // 先正常写出一版（3 个文档）：
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "a" });
    const e1 = addEdge(g, { from: u, intent: "i", action: "bash(x)", evidence: { start: 2, end: 3 } });
    const n1 = addAgentNode(g, { seq: 4, goal: "g1", worldHash: "W1", constraintHash: "C", via: e1 }).id;
    settleEdge(g, e1, { to: n1, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    const paths = sessionPaths(root, "s1");
    const before = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).sort();
    t.eq(before.length, 2, `基线应写出 2 个节点文档，实际 ${before.join(",")}`);

    // 模拟「graph.json 读不出 ⇒ engine 建空图」：用空图做 tree 落盘
    const empty = createGraph({ sessionId: "s1" });
    const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, empty, { tree: true });
    t.eq(r.ok, true, "空图落盘本身不应失败");
    const after = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).sort();
    t.eq(after.join(","), before.join(","), `空图不许清 nodes/（C142 审查 P1-1）：${before.join(",")} → ${after.join(",")}`);
  });
};

tests["C145 重启后**第一次** tree 落盘也必须自愈（firstWrite 分支此前跳过清理）"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    // 造一个「上次运行留下的」陈旧文档（此时 store 还没写过任何东西 = firstWrite 路径）
    const paths = sessionPaths(root, "s1");
    nodeFs.mkdirSync(paths.nodesDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(paths.nodesDir, "n999.md"), "陈旧", "utf8");

    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "a" });
    const e = addEdge(g, { from: u, intent: "i", action: "bash(x)", evidence: { start: 2, end: 3 } });
    const n = addAgentNode(g, { seq: 4, goal: "g", worldHash: "W", constraintHash: "C", via: e }).id;
    settleEdge(g, e, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });

    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    t.eq(nodeFs.existsSync(nodePath.join(paths.nodesDir, "n999.md")), false, "firstWrite + tree 也必须清掉陈旧 md");
    t.eq(nodeFs.existsSync(nodePath.join(paths.nodesDir, `${u}.md`)), true, "真实节点必须写出");
  });
};

tests["C145-2 非 tree 的 firstWrite 不许清理（避免误删影响性能与安全边界）"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    const paths = sessionPaths(root, "s1");
    nodeFs.mkdirSync(paths.nodesDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(paths.nodesDir, "n999.md"), "陈旧", "utf8");
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "a" });
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g); // 非 tree
    t.eq(nodeFs.existsSync(nodePath.join(paths.nodesDir, "n999.md")), true, "非 tree 落盘不做清理（清理只在 tree 时）");
    void u;
  });
};

tests["C149 图是「重建」出来的（repaired）时，tree 落盘绝不许按图清理（会删旧图真实文档）"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    // 先落一版真实图：n1(user) + n2(agent) —— 两个文档
    const real = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(real, { seq: 1, text: "a" });
    const e = addEdge(real, { from: u, intent: "i", action: "bash(x)", evidence: { start: 2, end: 3 } });
    const n = addAgentNode(real, { seq: 4, goal: "g", worldHash: "W", constraintHash: "C", via: e }).id;
    settleEdge(real, e, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    store.flush({ id: "s1", cwd: "D:/tmp/proj" }, real, { tree: true });
    const paths = sessionPaths(root, "s1");
    const before = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).sort();
    t.eq(before.length, 2, `夹具前提：两个节点文档，实际 ${before.join(",")}`);

    // 重建图只有 n1（新图从 n1 开始编号）；旧图的 n2 必须在 repaired 落盘时不被动
    const rebuilt = createGraph({ sessionId: "s1" });
    addUserNodeId(rebuilt, { seq: 9, text: "重建后的第一个节点" });
    const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, rebuilt, { tree: true, repaired: true });
    t.eq(r.ok, true, "落盘本身应成功");
    const after = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).sort();
    t.eq(after.includes("n2.md"), true, `repaired 落盘不许删旧图的 n2.md（实际剩：${after.join(",")}）`);

    // 反向：非 repaired 的 tree 落盘必须清理（否则自愈功能失效）
    const cleaned = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, rebuilt, { tree: true });
    t.eq(cleaned.ok, true, "正常落盘应成功");
    const final = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).sort();
    t.eq(final.includes("n2.md"), false, `非 repaired 时必须清理不在图里的文档，实际 ${final.join(",")}`);
  });
};

tests["C173 大规模图（600 节点）在三种损坏下的自愈：不抛错、repaired 或可解析、且不误删文档"] = (t) => {
  withTmp((root) => {
    const { port } = makePort();
    const store = createPersistStore({ port, root });
    // 造 600 个节点 + 599 条边（接近真实会话的量级：live 平均 ~180、最大 ~1.4k）
    const g = createGraph({ sessionId: "s1" });
    let prev = addUserNodeId(g, { seq: 1, text: "起点" });
    for (let i = 2; i <= 600; i += 1) {
      const e = addEdge(g, { from: prev, intent: `步骤 ${i}`, action: `bash(cmd${i})`, evidence: { start: i * 2, end: i * 2 + 1 } });
      const n = addAgentNode(g, { seq: i * 2 + 1, goal: `目标 ${i}`, worldHash: `W${i}`, constraintHash: `C${i}`, via: e }).id;
      settleEdge(g, e, { to: n, result: i % 7 === 0 ? "failure" : "success", verify: { kind: "exit", summary: i % 7 === 0 ? "exit 1" : "exit 0" }, ...(i % 7 === 0 ? { errorSnippet: `第 ${i} 步失败` } : {}) });
      prev = n;
    }
    t.eq(Object.keys(g.nodes).length, 600, "夹具前提：600 个节点");
    const started = Date.now();
    const first = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { tree: true });
    const msTree = Date.now() - started;
    t.eq(first.ok, true, "首次 tree 落盘必须成功");
    t.eq(msTree < 15000, true, `600 节点 tree 落盘耗时 ${msTree}ms，异常偏慢`);

    const paths = sessionPaths(root, "s1");
    const docsBefore = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).length;
    t.eq(docsBefore, 600, `应写出 600 个文档，实际 ${docsBefore}`);

    // 损坏 ①：delta 尾部塞半帧 ⇒ load 必须忽略坏尾，图仍可解析
    nodeFs.appendFileSync(paths.deltaFile, "deadbeef	000000	{\"v\":1", "utf8");
    const a = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(Object.keys(a.graph.nodes).length >= 600, true, `坏尾后 load 仍应有 ≥600 节点，实际 ${Object.keys(a.graph.nodes).length}`);

    // 损坏 ②：graph.json 改成版本不符 ⇒ repaired=true，且**不许**因此清掉 600 个文档
    const base = JSON.parse(nodeFs.readFileSync(paths.graphFile, "utf8"));
    base.version = 999;
    nodeFs.writeFileSync(paths.graphFile, JSON.stringify(base), "utf8");
    const b = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(b.repaired, true, "版本不符必须 repaired");
    const rebuilt = createGraph({ sessionId: "s1" });
    addUserNodeId(rebuilt, { seq: 1, text: "重建后的节点" });
    const r = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, rebuilt, { tree: true, repaired: true });
    t.eq(r.ok, true, "repaired 落盘必须成功");
    const docsAfter = nodeFs.readdirSync(paths.nodesDir).filter((f) => f.endsWith(".md")).length;
    t.eq(docsAfter >= 600, true, `repaired 落盘不许把 600 个文档清掉，实际剩 ${docsAfter}`);
  });
};

tests["C176 规模 × 失败：300 节点图上任意写序点失败，读回只可能是「旧图」或「新图」"] = (t) => {
  const N = 300;
  const buildBig = () => {
    const g = createGraph({ sessionId: "s1" });
    let prev = addUserNodeId(g, { seq: 1, text: "起点" });
    for (let i = 2; i <= N; i += 1) {
      const e = addEdge(g, { from: prev, intent: `步骤 ${i}`, action: `bash(cmd${i})`, evidence: { start: i * 2, end: i * 2 + 1 } });
      const n = addAgentNode(g, { seq: i * 2 + 1, goal: `目标 ${i}`, worldHash: `W${i}`, constraintHash: `C${i}`, via: e }).id;
      settleEdge(g, e, { to: n, result: "success", verify: { kind: "exit", summary: "exit 0" } });
      prev = n;
    }
    return g;
  };

  for (const failAt of [1, 120, 420]) {
    withTmp((root) => {
      // 基线：完整落一版（先写盘，之后才是「增量失败」的场景）
      const okStore = createPersistStore({ port: makePort().port, root });
      const base = buildBig();
      const first = okStore.flush({ id: "s1", cwd: "D:/tmp/proj" }, base, { tree: true });
      t.eq(first.ok, true, `failAt=${failAt} 基线落盘必须成功`);
      const beforeIds = Object.keys(base.nodes).sort();

      // 再加一个节点，然后在**第 failAt 次** fs 操作上失败
      let ops = 0;
      const badPort = makePort({ failWhen: () => { ops += 1; return ops === failAt; } });
      const badStore = createPersistStore({ port: badPort.port, root });
      const extra = addUserNodeId(base, { seq: 9000, text: "增量节点" });
      const afterIds = Object.keys(base.nodes).sort();
      const bad = badStore.flush({ id: "s1", cwd: "D:/tmp/proj" }, base, { tree: true });

      const loaded = createPersistStore({ port: makePort().port, root }).load({ id: "s1", cwd: "D:/tmp/proj" });
      const gotIds = Object.keys(loaded.graph.nodes).sort();
      const asBefore = JSON.stringify(gotIds) === JSON.stringify(beforeIds);
      const asAfter = JSON.stringify(gotIds) === JSON.stringify(afterIds);
      t.eq(asBefore || asAfter, true, `failAt=${failAt}（ok=${bad.ok}）读回 ${gotIds.length} 个节点，既不是旧图(${beforeIds.length})也不是新图(${afterIds.length})`);
      if (!bad.ok) {
        t.eq(peekDirty(base).empty, false, `failAt=${failAt} 失败后 dirty 必须保留`);
        // 失败后必须还能重试成功
        const retry = createPersistStore({ port: makePort().port, root }).flush({ id: "s1", cwd: "D:/tmp/proj" }, base, { tree: true });
        t.eq(retry.ok, true, `failAt=${failAt} 重试落盘必须成功`);
        const again = createPersistStore({ port: makePort().port, root }).load({ id: "s1", cwd: "D:/tmp/proj" });
        t.eq(Object.keys(again.graph.nodes).includes(extra), true, `failAt=${failAt} 重试后增量节点必须落盘`);
      }
    });
  }
};

/* ───── C674：持久化面的契约快照（P3 第二张对外面） ───── */

tests["C674 graph.json 顶层形状是契约：键集精确相等 + version 必须 1"] = async (t) => {
  const { createGraph, addUserNode, toJSON } = await import("../src/rooms/kifu-model.mjs");
  const g = createGraph({ sessionId: "s1", cwd: "D:/x" });
  addUserNode(g, { seq: 1, text: "你好" });
  const obj = JSON.parse(toJSON(g));
  t.eq(obj.version, 1, "graph.json 的 version 必须是 1（不认识的版本必须显式拒绝，不许静默降级）");
  // 记忆侧/外部工具直接读这个文件 ⇒ 键集就是契约。加键必须同步改这里（这就是"改字段必须登记"）。
  t.eq(
    JSON.stringify(Object.keys(obj).sort()),
    JSON.stringify([
      "checkpointSeq", "createdAt", "cwd", "edges", "foldCount", "foldMarks", "lastFoldTotalTokens",
      "lastFoldUsage", "nextEdge", "nextNode", "nodes", "order", "rootUserNodeIds", "sessionId",
      "stateIndex", "updatedAt", "version",
    ]),
    "graph.json 顶层形状变了：必须改快照（这是对外契约，不是实现细节）",
  );
};

tests["C674 不认识的 graph 版本必须抛错（不许静默降级）"] = async (t) => {
  const { fromJSON } = await import("../src/rooms/kifu-model.mjs");
  let err = null;
  try {
    fromJSON(JSON.stringify({ version: 2, nodes: {}, edges: {}, order: [] }));
  } catch (error) {
    err = error;
  }
  t.ok(err !== null, "version:2 必须抛错");
  t.includes(String(err.message), "unsupported version", "错误信息要点名版本问题");
};

tests["C674 delta 帧格式是契约：<16位baseHash> TAB <31位校验> TAB <json>"] = async (t) => {
  const { checksum31, encodeDeltaFrame } = await import("../src/rooms/kifu-model.mjs");
  const baseHash = "0123456789abcdef";
  const line = encodeDeltaFrame(baseHash, { v: 1, set: {} });
  // 必须先去掉行尾换行：帧体不含换行符，带着它算 checksum 一定对不上（自己踩过这个坑）
  const parts = line.replace(/\n$/, "").split("\t");
  t.eq(parts.length, 3, `帧必须是三列（收到 ${parts.length} 列）`);
  t.eq(parts[0].length, 16, "baseHash 必须 16 位");
  // `checksum31` 是**函数名**（乘数 31），不是"31 位校验"——实测就是十进制整数，
  // 之前这条断言按名字想当然写成 31 位，被自己的契约测试当场抓出来。
  t.eq(/^-?\d+$/.test(parts[1]), true, `校验列必须是十进制整数：${parts[1]}`);
  t.eq(Number(parts[1]), checksum31(parts[2]), "校验值必须等于 json 的 checksum31");
  t.eq(line.endsWith("\n"), true, "一帧一行，必须换行结尾");
  t.eq(/^[0-9a-f]{16}$/.test(parts[0]), true, `baseHash 必须是 16 位小写十六进制：${parts[0]}`);
  t.ok(JSON.parse(parts[2]) !== null, "第三列必须是可解析 JSON");
};

/* ───── C702（AB 甲组 P1/P2）：坏基线必须被挪走；毒 delta 帧必须被挪走 ───── */

tests["C702 坏图降级后：备份逐字节 + 坏文件被挪走 + 下次 flush 写基线 + 重启不再 repaired"] = (t) => {
  withTmp((root) => {
    const p = sessionPaths(root, "s1");
    nodeFs.mkdirSync(p.dir, { recursive: true });
    // 故意放非法字节：文本回退复制会把它换成 U+FFFD（旧实现的 bug）
    const raw = Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0xff, 0xfe, 0xc3, 0x28, 0x7d]);
    nodeFs.writeFileSync(p.graphFile, raw);
    const store = createPersistStore({ port: makePort().port, root });
    const r = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(r.repaired, true, "坏图必须 repaired");
    t.eq(nodeFs.existsSync(r.repairedBackup), true, "备份必须存在");
    t.eq(Buffer.compare(nodeFs.readFileSync(r.repairedBackup), raw), 0, "备份必须**逐字节**等于原文件（不是被换过非法字节的文本）");
    t.eq(nodeFs.existsSync(p.graphFile), false, "坏文件必须被挪走 —— 留着它下次 flush 会继续拿它当基线");
    const g = createGraph({ sessionId: "s1", cwd: "D:/tmp/proj" });
    addUserNodeId(g, { seq: 1, text: "修复后记的第一笔账" });
    const f = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
    t.eq(f.wroteBaseline, true, "基座不存在 ⇒ flush 必须写基线（旧实现写的是 delta，重启即丢）");
    const again = createPersistStore({ port: makePort().port, root }).load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(again.repaired, false, "重启后不该再报 repaired");
    t.eq(Object.keys(again.graph.nodes).length >= 1, true, "重启后账必须还在");
  });
};

tests["C702 毒 delta 帧必须被挪走（否则它永久挡住其后的好帧）"] = (t) => {
  withTmp((root) => {
    const p = sessionPaths(root, "s1");
    nodeFs.mkdirSync(p.dir, { recursive: true });
    const g = createGraph({ sessionId: "s1", cwd: "D:/tmp/proj" });
    addUserNodeId(g, { seq: 1, text: "基线里的原话" });
    const text = JSON.stringify(g, null, 1);
    nodeFs.writeFileSync(p.graphFile, text, "utf8");
    const base = sha(text).slice(0, 16);
    nodeFs.writeFileSync(p.deltaFile, encodeDeltaFrame(base, { v: 99 }) + "\n", "utf8");
    const store = createPersistStore({ port: makePort().port, root });
    const r1 = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(Object.keys(r1.graph.nodes).length, 1, "基线节点保留");
    t.ok(typeof r1.deltaDropped === "string", "必须报出 delta 被丢的原因");
    t.eq(nodeFs.existsSync(p.deltaFile), false, "毒帧文件必须被挪走（留着头帧永远挡住后面的好帧）");
    t.eq(nodeFs.readdirSync(p.dir).some((n) => n.includes(".bad-")), true, "挪走的文件要留在目录里（不静默丢证据）");
  });
};

/* ───── C703（AB 甲乙两组）：会话 id 不许穿出目录；新会话不算"损坏图" ───── */

tests["C703 safeSessionId 必须拦住 `..`（否则 graph.json 写到棋谱根上，跨会话互相覆盖）"] = (t) => {
  const bad = safeSessionId("..");
  t.eq(bad.includes(".."), false, `".." 不许原样保留（实际 "${bad}"）`);
  const p = sessionPaths("D:/root/chess-context", "..");
  t.eq(p.dir.includes(`${nodePath.sep}..`) || p.dir.endsWith(nodePath.sep + "chess-context"), false,
    `目录不许落到棋谱根（实际 ${p.dir}）`);
  t.eq(safeSessionId("session-abc-123"), "session-abc-123", "正常 id 必须逐字不变");
};

tests["C703 新会话（graph.json 不存在）不许被标成 repaired（否则引擎永久拉黑 + 陈旧 md 自愈不跑）"] = (t) => {
  withTmp((root) => {
    const store = createPersistStore({ port: makePort().port, root });
    const r = store.load({ id: "brand-new", cwd: "D:/tmp/proj" });
    t.eq(r.repaired, false, "新会话是 fresh，不是 repaired");
    t.eq(r.fresh, true, "必须显式标 fresh（调用方据此区分「没图」与「图坏了」）");
    t.eq(r.graph.sessionId, "brand-new", "仍返回带会话 id 的空图");
  });
};

tests["C717 基线 rename 后清 delta 失败：保留旧 delta/dirty，重试全量落盘后可恢复仅重试写入的节点"] = (t) => {
  withTmp((root) => {
    let failClearDelta = false;
    const p = sessionPaths(root, "s1");
    const made = makePort({
      failWhen: (op, args) => failClearDelta && op === "writeFileSync" && args[0] === p.deltaFile && args[1] === "",
    });
    const store = createPersistStore({ port: made.port, root });
    const g = buildGraph();
    const first = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
    t.eq(first.ok, true, "首次基线写入成功");
    // 先在故障注入前写一个真实增量帧，避免用“空 delta 仍存在”冒充旧帧未清。
    addUserNodeId(g, { seq: 2, turn: 1, text: "基线之后的新节点" });
    const incremental = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
    t.eq(incremental.ok, true, "增量写入成功");
    t.eq(incremental.wroteDelta, true, "故障前 delta 必须含至少一帧");
    const oldDelta = nodeFs.readFileSync(p.deltaFile, "utf8");
    t.ok(oldDelta !== "", "故障前旧 delta 帧非空");
    addUserNodeId(g, { seq: 3, turn: 2, text: "触发全量重写的节点" });
    const nodeCount = Object.keys(JSON.parse(toJSON(g)).nodes).length;
    failClearDelta = true;
    const failed = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g, { full: true });
    t.eq(failed.ok, false, "清 delta 失败时 flush 不能报 ok");
    t.eq(failed.baselineReplaced, true, "必须明确告知基线已替换");
    t.eq(failed.dirtyKept, true, "dirty 保留等待重试");
    t.eq(failed.deltaCleared, false, "必须明确报告 delta 未清理");
    t.eq(nodeFs.existsSync(p.deltaFile), true, "旧 delta 文件确实仍在（故障已发生）");
    t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), oldDelta, "旧 delta 内容保持原样（未误截断）");
    const disk = JSON.parse(nodeFs.readFileSync(p.graphFile, "utf8"));
    t.eq(Object.keys(disk.nodes).length, nodeCount, "新基线已包含新增节点");
    t.eq(peekDirty(g).empty, false, "内存 dirty 未清空");
    failClearDelta = false;
    addUserNodeId(g, { seq: 4, turn: 3, text: "只在重试时写入的新节点" });
    const retry = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g);
    t.eq(retry.ok, true, "故障解除后可继续 flush");
    t.eq(retry.baselineReplaced, true, "残留旧 delta 时重试必须升级全量重写基线，不能把新帧接在失效旧帧后面");
    t.eq(retry.deltaCleared, true, "重试成功后 delta 清理完成");
    t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), "", "重载前 delta 文件必须确实已清空（不是仅标志位为 true）");
    const reloaded = createPersistStore({ port: makePort().port, root }).load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(
      Object.values(reloaded.graph.nodes).some((n) => String(n?.text ?? "").includes("只在重试时写入的新节点")),
      true,
      "独立存储重载后必须恢复只在重试中落盘的节点",
    );
  });
};

tests["C718 readBaseline 只读 graph.json：delta 不可读也不改名/写盘/返回空图"] = (t) => {
  withTmp((root) => {
    const p = sessionPaths(root, "s1");
    nodeFs.mkdirSync(p.dir, { recursive: true });
    const g = buildGraph();
    const text = JSON.stringify(g, null, 1);
    nodeFs.writeFileSync(p.graphFile, text, "utf8");
    nodeFs.writeFileSync(p.deltaFile, "not-a-valid-frame\n", "utf8");
    const made = makePort({
      failWhen: (op, args) => op === "readFileSync" && args[0] === p.deltaFile,
    });
    const store = createPersistStore({ port: made.port, root });
    const marker = p.historyIncompleteFile;
    nodeFs.writeFileSync(marker, JSON.stringify({ version: 1 }), "utf8");
    const assertReadBaselineContract = (ops, label) => {
      t.eq(ops.every((o) => o.args[0] === p.graphFile), true, `${label}只允许访问 graph.json：${JSON.stringify(ops.map((o) => [o.op, String(o.args[0])]))}`);
      t.eq(ops.every((o) => ["existsSync", "readFileSync", "statSync"].includes(o.op)), true, `${label}只允许只读探测/读取 graph.json`);
      t.eq(ops.some((o) => o.op === "readFileSync" && o.args[0] === p.deltaFile), false, `${label}完全不访问 delta 文件`);
      t.eq(ops.some((o) => ["writeFileSync", "renameSync", "rmSync", "mkdirSync"].includes(o.op)), false, `${label}不得写盘/改名/删除/创建目录`);
      t.eq(nodeFs.existsSync(p.graphFile), true, `${label}有效基线文件不得被挪走`);
      t.eq(nodeFs.existsSync(marker), true, `${label}不得删除已有 .history-incomplete 标记`);
      t.eq(nodeFs.readFileSync(marker, "utf8"), JSON.stringify({ version: 1 }), `${label}保留既有标记原字节`);
    };
    const beforeOk = made.ops.length;
    const rb = store.readBaseline({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(rb.exists, true, "基线存在");
    t.eq(rb.ok, true, "有效 graph.json 读取成功（即使 delta 不可读）");
    t.eq(Object.keys(rb.graph.nodes).length, Object.keys(JSON.parse(toJSON(g)).nodes).length, "返回完整节点");
    assertReadBaselineContract(made.ops.slice(beforeOk), "成功读取路径");
    t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), "not-a-valid-frame\n", "delta 文件保持原样");

    nodeFs.writeFileSync(p.graphFile, "{ 坏 json", "utf8");
    const beforeBad = made.ops.length;
    const bad = store.readBaseline({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(bad.exists, true, "坏基线文件仍存在");
    t.eq(bad.ok, false, "坏 JSON 返回 ok:false");
    t.ok(typeof bad.error === "string" && bad.error.length > 0, "带出错误原因");
    assertReadBaselineContract(made.ops.slice(beforeBad), "坏 JSON 路径");
    t.eq(made.writes().length, 0, "两次 readBaseline 均不触发任何修复写盘/删除");
  });
};

tests["C720 load 读 delta 失败：保留有效基线、不挪走/改写 delta"] = (t) => {
  withTmp((root) => {
    const p = sessionPaths(root, "s1");
    nodeFs.mkdirSync(p.dir, { recursive: true });
    const g = buildGraph();
    nodeFs.writeFileSync(p.graphFile, JSON.stringify(g, null, 1), "utf8");
    const deltaText = "unreadable-but-still-there\n";
    nodeFs.writeFileSync(p.deltaFile, deltaText, "utf8");
    let failDeltaRead = true;
    const made = makePort({
      failWhen: (op, args) => failDeltaRead && op === "readFileSync" && args[0] === p.deltaFile,
    });
    const store = createPersistStore({ port: made.port, root });
    const loaded = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(loaded.repaired, false, "delta 读失败不能把图标成损坏");
    t.eq(Object.keys(loaded.graph.nodes).length, Object.keys(g.nodes).length, "有效基线节点完整保留");
    t.includes(String(loaded.deltaDropped ?? ""), "读取 delta 失败", "报告 delta 读取失败原因");
    t.eq(nodeFs.readFileSync(p.deltaFile, "utf8"), deltaText, "delta 文件内容原样保留");
    t.eq(nodeFs.readdirSync(p.dir).some((n) => n.includes(".bad-")), false, "读取失败不得把 delta 挪成坏文件");
    t.eq(loaded.incomplete, true, "delta 未完整加载必须标记 incomplete");

    // 同会话第二次加载成功（G2）不得解除旧图 G1 的不完整保护；完整的 G2 仍可正常清理。
    failDeltaRead = false;
    nodeFs.writeFileSync(p.deltaFile, "", "utf8");
    const g2 = store.load({ id: "s1", cwd: "D:/tmp/proj" });
    t.eq(g2.incomplete, false, "健康 delta 加载为完整图 G2");
    t.eq(g2.graph === loaded.graph, false, "G1/G2 是不同图实例");

    // 两个 pruneStaleNodeDocs 入口（首次写树 / 稳态 tree 写）都不得按不完整图 G1 删除节点文档。
    const nodesDir = nodePath.join(p.dir, "nodes");
    nodeFs.mkdirSync(nodesDir, { recursive: true });
    const keep1 = nodePath.join(nodesDir, "n2.md");
    nodeFs.writeFileSync(keep1, "来自未加载 delta 的节点文档\n", "utf8");
    // 新语义：flush 会先尝试重新读取 delta 并合并；仍读失败时拒绝写盘并保留保护。
    const mutationOps = (from) => made.ops.slice(from).filter((o) => ["writeFileSync", "appendFileSync", "renameSync", "mkdirSync", "rmSync"].includes(o.op));
    failDeltaRead = true;
    const beforeFirstFlush = made.ops.length;
    const first = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, loaded.graph, { tree: true });
    t.eq(first.ok, false, "delta 仍读失败时 G1 flush 拒绝写盘");
    t.eq(first.deltaUnreadable, true, "拒绝结果仍带不可读标记");
    t.eq(mutationOps(beforeFirstFlush), [], "第一次恢复失败 flush 不得 write/rename/delete 任何文件");
    t.eq(nodeFs.existsSync(keep1), true, "加载 G2 不得解除 G1 保护；首次 tree 写仍不得删除文档");

    const keep2 = nodePath.join(nodesDir, "n3.md");
    nodeFs.writeFileSync(keep2, "稳态 tree 写前新增的旧节点文档\n", "utf8");
    failDeltaRead = false;
    nodeFs.writeFileSync(p.deltaFile, "unreadable-but-still-there\n", "utf8");
    failDeltaRead = true;
    const beforeSecondFlush = made.ops.length;
    const second = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, loaded.graph, { tree: true });
    t.eq(second.ok, false, "G1 未恢复前稳态 tree 写仍拒绝");
    t.eq(mutationOps(beforeSecondFlush), [], "第二次（稳态 tree）恢复失败 flush 也不得 write/rename/delete 任何文件");
    t.eq(nodeFs.existsSync(keep2), true, "G1 稳态 tree 写也不得按不完整图清理文档");

    // 完整 G2 不受 G1 不可读状态影响，仍可正常清理。
    failDeltaRead = false;
    nodeFs.writeFileSync(p.deltaFile, "", "utf8");
    const clean = store.flush({ id: "s1", cwd: "D:/tmp/proj" }, g2.graph, { tree: true });
    t.eq(clean.ok, true, "完整 G2 tree 写成功");
    t.eq(nodeFs.existsSync(keep1), false, "完整 G2 仍应按自己的图正常清理多余节点文档");
    t.eq(nodeFs.existsSync(keep2), false, "完整 G2 稳态清理正常");

    // 可写但仍标历史不完整的图：首次 tree 写与稳态 tree 写两条 pruneStaleNodeDocs 路径都必须保留多余文档。
    const p3 = sessionPaths(root, "s3");
    nodeFs.mkdirSync(p3.dir, { recursive: true });
    nodeFs.writeFileSync(p3.graphFile, JSON.stringify(buildGraph("s3"), null, 1), "utf8");
    nodeFs.writeFileSync(p3.deltaFile, "", "utf8");
    nodeFs.writeFileSync(p3.historyIncompleteFile, JSON.stringify({ version: 1 }), "utf8");
    const store3 = createPersistStore({ port: createFsPort(), root });
    const loaded3 = store3.load({ id: "s3", cwd: "D:/tmp/proj" });
    t.eq(loaded3.incomplete, true, "带 .history-incomplete 标记的图加载为历史不完整（但仍允许写盘）");
    const nodesDir3 = p3.nodesDir;
    nodeFs.mkdirSync(nodesDir3, { recursive: true });
    const stableDocA = nodePath.join(nodesDir3, "n901.md");
    nodeFs.writeFileSync(stableDocA, "首次 tree 写必须保留的旧节点文档\n", "utf8");
    const firstIncomplete = store3.flush({ id: "s3", cwd: "D:/tmp/proj" }, loaded3.graph, { tree: true });
    t.eq(firstIncomplete.ok, true, "历史不完整图首次 tree 写可正常落盘");
    t.eq(nodeFs.existsSync(stableDocA), true, "首次 tree 写不得按历史不完整图删除多余节点文档");
    const stableDocB = nodePath.join(nodesDir3, "n902.md");
    nodeFs.writeFileSync(stableDocB, "稳态 tree 写必须保留的旧节点文档\n", "utf8");
    const steadyIncomplete = store3.flush({ id: "s3", cwd: "D:/tmp/proj" }, loaded3.graph, { tree: true });
    t.eq(steadyIncomplete.ok, true, "历史不完整图稳态 tree 写可正常落盘");
    t.eq(nodeFs.existsSync(stableDocA), true, "稳态 tree 写仍保留旧文档 A");
    t.eq(nodeFs.existsSync(stableDocB), true, "稳态 tree 写不得按历史不完整图删除多余节点文档");

    // 对照：完整图在相同 tree 写路径下必须真的清理这些多余文档。
    const p4 = sessionPaths(root, "s4");
    nodeFs.mkdirSync(p4.dir, { recursive: true });
    nodeFs.writeFileSync(p4.graphFile, JSON.stringify(buildGraph("s4"), null, 1), "utf8");
    nodeFs.writeFileSync(p4.deltaFile, "", "utf8");
    const store4 = createPersistStore({ port: createFsPort(), root });
    const loaded4 = store4.load({ id: "s4", cwd: "D:/tmp/proj" });
    t.eq(loaded4.incomplete, false, "无标记完整图加载为完整图");
    nodeFs.mkdirSync(p4.nodesDir, { recursive: true });
    const controlDocA = nodePath.join(p4.nodesDir, "n901.md");
    const controlDocB = nodePath.join(p4.nodesDir, "n902.md");
    nodeFs.writeFileSync(controlDocA, "完整图应清理的旧文档 A\n", "utf8");
    nodeFs.writeFileSync(controlDocB, "完整图应清理的旧文档 B\n", "utf8");
    const cleanControl = store4.flush({ id: "s4", cwd: "D:/tmp/proj" }, loaded4.graph, { tree: true });
    t.eq(cleanControl.ok, true, "完整图对照 tree 写成功");
    t.eq(nodeFs.existsSync(controlDocA), false, "完整图首次/稳态 tree 写对照清理多余文档 A");
    t.eq(nodeFs.existsSync(controlDocB), false, "完整图首次/稳态 tree 写对照清理多余文档 B");
  });
};
