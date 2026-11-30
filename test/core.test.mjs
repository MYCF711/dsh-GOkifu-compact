import {
  createGraph,
  addUserNodeId,
  addAgentNode,
  addEdge,
  settleEdge,
  failureEdges,
  currentPath,
  validate,
  mergeNodeInto,
  extractConstraints,
  renderMd,
  fromJSON,
  toJSON,
  hashSet,
} from "./graph-fixtures.mjs";

export const tests = {
  "用户节点的原话逐字保存（不被 norm 改写）"() {
    const g = createGraph({ sessionId: "s1" });
    const text = "必须 用   两个空格\n\n\n不许改配色";
    const id = addUserNodeId(g, { seq: 1, text });
    if (g.nodes[id].text !== text) throw new Error(`原话被改写：${JSON.stringify(g.nodes[id].text)}`);
  },

  "约束抽取：必须/不许 留下，普通陈述不留"() {
    const text = "帮我把页面改一下。必须保留登录框。这个颜色不好看。不许动接口。";
    const got = extractConstraints(text);
    if (!got.some((s) => s.includes("必须保留登录框"))) throw new Error(`漏了 must：${JSON.stringify(got)}`);
    if (!got.some((s) => s.includes("不许动接口"))) throw new Error(`漏了 must-not：${JSON.stringify(got)}`);
    if (got.some((s) => s.includes("颜色不好看"))) throw new Error(`把普通陈述当约束：${JSON.stringify(got)}`);
    // 逐字：差一个「必须/最好」都不同
    if (!got[0].includes("必须")) throw new Error("约束句被改写了");
  },

  "C666 约束抽取：A-not-A 疑问式里的「不能/不要」是疑问，不是约束"() {
    // 「能不能」里嵌着「不能」—— 旧口径把整句抽成用户约束，热清单每步都在渲染它
    const asks = "调研一下最新资讯，看看能不能更进一步。这个能不能在插件运行时做好？";
    const got = extractConstraints(asks);
    if (got.length !== 0) throw new Error(`把疑问抽成了约束：${JSON.stringify(got)}`);
    // 摘掉疑问式后仍有真约束的，必须保留（不是一刀切掉所有含"不能"的句子）
    const real = extractConstraints("能不能不要用营销腔");
    if (real.length !== 1 || real[0] !== "能不能不要用营销腔") {
      throw new Error(`摘掉 A-not-A 后仍有「不要」，应保留原句逐字：${JSON.stringify(real)}`);
    }
    // 普通否定句不受影响
    const plain = extractConstraints("不能超过 300 行");
    if (plain.length !== 1) throw new Error(`普通否定句被误删：${JSON.stringify(plain)}`);
  },

  "状态哈希相同 ⇒ 置换：不新建节点，返回命中"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "目标：修好测试" });
    const e1 = addEdge(g, { from: u, intent: "先试 A", action: "bash(test)" });
    const n1 = addAgentNode(g, { seq: 5, goal: "A 完成", worldHash: "W1", constraintHash: "C1", via: e1 });
    settleEdge(g, e1, { to: n1.id, result: "failure", errorSnippet: "AssertionError: x" });

    const e2 = addEdge(g, { from: u, intent: "先试 B", action: "bash(test2)" });
    const n2 = addAgentNode(g, { seq: 9, goal: "B 完成", worldHash: "W1", constraintHash: "C1", via: e2 });
    if (n2.id !== n1.id) throw new Error(`同状态却新建了节点：${n1.id} vs ${n2.id}`);
    if (!n2.transposition) throw new Error("没有标记置换");
    if (n2.transposition.nodeId !== n1.id) throw new Error("置换命中节点不对");
    if (g.order.filter((id) => g.nodes[id].kind === "agent").length !== 1) throw new Error("节点数不对");
  },

  "不同状态 ⇒ 两个节点"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "x" });
    const e1 = addEdge(g, { from: u, action: "a" });
    const n1 = addAgentNode(g, { seq: 3, goal: "", worldHash: "W1", constraintHash: "C1", via: e1 });
    const e2 = addEdge(g, { from: u, action: "b" });
    const n2 = addAgentNode(g, { seq: 6, goal: "", worldHash: "W2", constraintHash: "C1", via: e2 });
    if (n1.id === n2.id) throw new Error("不同状态被合并了");
  },

  "pending 状态不入置换表（回填前不误判）"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "x" });
    const e1 = addEdge(g, { from: u, action: "a" });
    const n1 = addAgentNode(g, { seq: 3, goal: "", worldHash: "pending", constraintHash: "pending", via: e1 });
    const e2 = addEdge(g, { from: u, action: "b" });
    const n2 = addAgentNode(g, { seq: 6, goal: "", worldHash: "pending", constraintHash: "pending", via: e2 });
    if (n1.id === n2.id) throw new Error("两个 pending 节点被当成同一状态");
    if (Object.keys(g.stateIndex).length !== 0) throw new Error(`pending 不该进 stateIndex: ${JSON.stringify(g.stateIndex)}`);
  },

  "置换合并：from 节点的入边改指向 into，节点移除"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "x" });
    const e1 = addEdge(g, { from: u, action: "a" });
    const n1 = addAgentNode(g, { seq: 3, goal: "", worldHash: "pending", constraintHash: "pending", via: e1 });
    const e2 = addEdge(g, { from: n1.id, action: "b" });
    const n2 = addAgentNode(g, { seq: 6, goal: "", worldHash: "pending", constraintHash: "pending", via: e2 });
    const redirected = mergeNodeInto(g, n2.id, n1.id);
    if (!redirected.includes(e2)) throw new Error(`入边没被重定向：${JSON.stringify(redirected)}`);
    if (g.nodes[n2.id]) throw new Error("源节点未移除");
    if (g.edges[e2].to !== n1.id) throw new Error("边目标没改");
    if (g.edges[e2].transposition !== true) throw new Error("边没标置换");
    if (g.nodes[n1.id].transpositions !== 1) throw new Error("置换计数没加上");
  },

  "currentPath 沿 via 从根走到当前"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "root" });
    const e1 = addEdge(g, { from: u, action: "a" });
    const n1 = addAgentNode(g, { seq: 3, goal: "g1", worldHash: "W1", constraintHash: "C1", via: e1 });
    settleEdge(g, e1, { to: n1.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    const e2 = addEdge(g, { from: n1.id, action: "b" });
    const n2 = addAgentNode(g, { seq: 6, goal: "g2", worldHash: "W2", constraintHash: "C1", via: e2 });
    settleEdge(g, e2, { to: n2.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
    const path = currentPath(g, n2.id).map((n) => n.id);
    if (JSON.stringify(path) !== JSON.stringify([u, n1.id, n2.id])) throw new Error(`路径不对：${JSON.stringify(path)}`);
  },

  "failureEdges 只返回失败，按 id 数字序"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "x" });
    const ids = [];
    for (let i = 0; i < 12; i += 1) {
      const e = addEdge(g, { from: u, intent: `i${i}`, action: `a${i}` });
      settleEdge(g, e, { result: i % 3 === 0 ? "failure" : "success", errorSnippet: i % 3 === 0 ? "boom" : "" });
      ids.push(e);
    }
    const f = failureEdges(g).map((e) => e.id);
    if (f.length !== 4) throw new Error(`失败边数不对：${f.length}`);
    const nums = f.map((id) => Number(id.slice(1)));
    if (JSON.stringify(nums) !== JSON.stringify([...nums].sort((a, b) => a - b))) throw new Error("顺序不是 id 数字序");
  },

  "validate 抓到「失败边没有原因」与「user 原话为空」"() {
    const g = createGraph({ sessionId: "s1" });
    const u = addUserNodeId(g, { seq: 1, text: "" });
    const e = addEdge(g, { from: u, action: "x" });
    settleEdge(g, e, { result: "failure", verify: { kind: "none", summary: "" }, errorSnippet: "" });
    const problems = validate(g);
    if (!problems.some((p) => p.includes("失败边既无"))) throw new Error(`没抓到无原因失败边：${JSON.stringify(problems)}`);
    if (!problems.some((p) => p.includes("原话为空"))) throw new Error(`没抓到空 user：${JSON.stringify(problems)}`);
  },

  "序列化往返后图等价"() {
    const g = createGraph({ sessionId: "s1", cwd: "/tmp" });
    const u = addUserNodeId(g, { seq: 1, text: "必须保持" });
    const e = addEdge(g, { from: u, action: "bash(ls)" });
    settleEdge(g, e, { result: "success", verify: { kind: "exit", summary: "exit 0" } });
    const back = fromJSON(toJSON(g));
    if (JSON.stringify(back) !== JSON.stringify(g)) throw new Error("往返不等价");
  },

  "renderMd 出人读棋谱（含节点、边、结果、置换标记）"() {
    const g = createGraph({ sessionId: "s-demo" });
    const u = addUserNodeId(g, { seq: 1, text: "把压缩改成增量" });
    const e = addEdge(g, { from: u, intent: "先改范围选择", action: "edit(range.mjs)" });
    const n = addAgentNode(g, { seq: 4, goal: "改完范围", worldHash: "abc123", constraintHash: "def456", via: e });
    settleEdge(g, e, { to: n.id, result: "failure", errorSnippet: "TypeError: x is undefined" });
    const md = renderMd(g);
    for (const needle of ["# 棋谱 s-demo", "USER", "STATE", "先改范围选择", "failure", "TypeError"]) {
      if (!md.includes(needle)) throw new Error(`md 缺 ${needle}`);
    }
  },

  "hashSet 与顺序无关，且空集合也稳定"() {
    if (hashSet(["b", "a"]) !== hashSet(["a", "b"])) throw new Error("顺序敏感");
    if (hashSet([]) !== hashSet([])) throw new Error("空集合不稳定");
  },
};

// ── P0（审查发现）：合并非叶子节点时出边也要改指向 ──
tests["mergeNodeInto 合并非叶子节点：入边与出边都改指向，不留悬空"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, mergeNodeInto, validate } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "merge-mid" });
  const u = addUserNodeId(g, { seq: 1, text: "必须保持接口不变。" });
  const e1 = addEdge(g, { from: u, intent: "第一步", action: "bash(a)" });
  const mid = addAgentNode(g, { seq: 2, turn: 1, goal: "中间节点", worldHash: "W1", constraintHash: "C1", via: e1.id });
  settleEdge(g, e1, { to: mid.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  const e2 = addEdge(g, { from: mid.id, intent: "第二步", action: "bash(b)" });
  const leaf = addAgentNode(g, { seq: 3, turn: 1, goal: "叶子", worldHash: "W2", constraintHash: "C1", via: e2.id });
  settleEdge(g, e2, { to: leaf.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });

  // 合并中间节点（它有出边 e2）
  mergeNodeInto(g, mid.id, leaf.id);

  for (const [id, e] of Object.entries(g.edges)) {
    if (e.from && !g.nodes[e.from]) throw new Error(`边 ${id} 的 from 悬空：${e.from}`);
    if (e.to && !g.nodes[e.to]) throw new Error(`边 ${id} 的 to 悬空：${e.to}`);
  }
  if (g.order.some((id) => !g.nodes[id])) throw new Error("order 引用了已删除节点");
  if (g.nodes[mid.id]) throw new Error("被合并的节点还在");
};

// ── 手割分析（tewari）：判断一条失败边是不是纯亏 ──
tests["tewari：同型判定 —— 失败终点不在标准定式上 → different"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, tewariAnalysis } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tewari" });
  const u = addUserNodeId(g, { seq: 1, text: "把数据算出来" });
  const eBad = addEdge(g, { from: u, intent: "直接改 prod 配置", action: "edit(prod.yml)" });
  settleEdge(g, eBad, { result: "failure", verify: { kind: "host-error", summary: "EACCES" }, errorSnippet: "EACCES: permission denied" });
  const eGood = addEdge(g, { from: u, intent: "改测试环境配置", action: "edit(staging.yml)" });
  const nGood = addAgentNode(g, { seq: 2, turn: 1, goal: "改 staging", worldHash: "W1", constraintHash: "C1", via: eGood.id });
  settleEdge(g, eGood, { to: nGood.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });

  const r = tewariAnalysis(g, g.edges[eBad]);
  if (!r) throw new Error("应返回分析结果");
  if (r.kind !== "different") throw new Error(`应判 different，实际 ${r.kind}`);
  if (r.alternatives !== 1) throw new Error(`替代路径数应为 1，实际 ${r.alternatives}`);
  if (r.vsBaseline !== "unknown") throw new Error(`应 unknown，实际 ${r.vsBaseline}`);
};

tests["tewari：没有标准定式可比 → different(unknown)"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, tewariAnalysis } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tewari2" });
  const u = addUserNodeId(g, { seq: 1, text: "唯一尝试" });
  const e = addEdge(g, { from: u, intent: "唯一的路", action: "try()" });
  settleEdge(g, e, { result: "failure", verify: { kind: "exit", summary: "exit 1" }, errorSnippet: "boom" });
  const r = tewariAnalysis(g, g.edges[e]);
  if (r.kind !== "different") throw new Error(`应判 different，实际 ${r.kind}`);
  if (r.alternatives !== 0) throw new Error(`应 0 条替代，实际 ${r.alternatives}`);
};

tests["tewari：标准定式能到但绕路 → vsBaseline=longer"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, tewariAnalysis } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tewari3" });
  const u = addUserNodeId(g, { seq: 1, text: "目标 C" });
  // 失败路：u -> X -> C
  const eBad = addEdge(g, { from: u, intent: "绕路尝试", action: "x()" });
  const nX = addAgentNode(g, { seq: 2, turn: 1, goal: "X", worldHash: "WX", constraintHash: "C1", via: eBad.id });
  settleEdge(g, eBad, { to: nX.id, result: "failure", verify: { kind: "exit", summary: "exit 1" }, errorSnippet: "boom" });
  // 成功路：u -> B -> X（能到达 X）
  const eGood = addEdge(g, { from: u, intent: "正确尝试", action: "b()" });
  const nB = addAgentNode(g, { seq: 3, turn: 1, goal: "B", worldHash: "WB", constraintHash: "C1", via: eGood.id });
  settleEdge(g, eGood, { to: nB.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  const eBX = addEdge(g, { from: nB.id, intent: "B 到 X", action: "to_x()" });
  settleEdge(g, eBX, { to: nX.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });

  const r = tewariAnalysis(g, g.edges[eBad]);
  if (r.kind !== "different") throw new Error(`应判 different，实际 ${r.kind}`);
  if (r.vsBaseline !== "longer") throw new Error(`应 longer，实际 ${r.vsBaseline}`);
};

tests["tewari：探出标准定式没走过的节点 → probes 非空（有价值）"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, tewariAnalysis } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tewari4" });
  const u = addUserNodeId(g, { seq: 1, text: "目标" });
  const eBad = addEdge(g, { from: u, intent: "先试错的方案", action: "try_x()" });
  const nX = addAgentNode(g, { seq: 2, turn: 1, goal: "X", worldHash: "WX", constraintHash: "C1", via: eBad });
  settleEdge(g, eBad, { to: nX.id, result: "failure", verify: { kind: "exit", summary: "exit 1" }, errorSnippet: "boom" });
  const eGood = addEdge(g, { from: nX.id, intent: "改用另一条路", action: "try_y()" });
  const nY = addAgentNode(g, { seq: 3, turn: 1, goal: "Y", worldHash: "WY", constraintHash: "C1", via: eGood });
  settleEdge(g, eGood, { to: nY.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  const r = tewariAnalysis(g, g.edges[eBad]);
  if (r.kind !== "different") throw new Error(`应判 different，实际 ${r.kind}`);
  if (r.probes.length === 0) throw new Error("应探出新节点");
};

// ── 三层文件树（v1.2.0）：index / nodes / raw ──
tests["三层文件树：index.md 含所有节点链接与出边状态"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, renderIndexMd } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tree" });
  const u = addUserNodeId(g, { seq: 1, text: "目标" });
  const e1 = addEdge(g, { from: u, intent: "跑测试", action: "test()" });
  const n1 = addAgentNode(g, { seq: 2, turn: 1, goal: "跑测试", worldHash: "W1", constraintHash: "C1", via: e1 });
  settleEdge(g, e1, { to: n1.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  const md = renderIndexMd(g);
  if (!md.includes("[n1](./nodes/n1.md)")) throw new Error("缺 n1 链接");
  if (!md.includes("[n2](./nodes/n2.md)")) throw new Error("缺 n2 链接");
  if (!md.includes("e1 ✓")) throw new Error("缺出边状态");
};

tests["三层文件树：单节点 md 含评语 / 入边 / 出边 / raw 链接"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, renderNodeMd } = await import("./graph-fixtures.mjs");
  const g = createGraph({ sessionId: "tree2" });
  const u = addUserNodeId(g, { seq: 1, text: "目标" });
  const e1 = addEdge(g, { from: u, intent: "跑测试", action: "test()" });
  const n1 = addAgentNode(g, { seq: 2, turn: 1, goal: "跑测试这个目标", worldHash: "W1", constraintHash: "C1", via: e1 });
  settleEdge(g, e1, { to: n1.id, result: "success", verify: { kind: "exit", summary: "exit 0" } });
  const md = renderNodeMd(g, n1.id);
  if (!md.includes("跑测试这个目标")) throw new Error("缺评语");
  if (!md.includes("## 入边")) throw new Error("缺入边");
  if (!md.includes("e1 ← n1")) throw new Error("入边内容不对");
  if (!md.includes("## 出边")) throw new Error("缺出边");
  if (!md.includes("raw/ 已砍掉")) throw new Error("缺 raw 说明");
};

/* ─────────────── C132：随机合并后的图不变量 ─────────────── */

tests["C132 随机合并后：图不变量必须仍成立（悬空边 / stateIndex 悬空 / order 不一致全为 0）"] = async () => {
  const { createGraph, addUserNodeId, addEdge, settleEdge, addAgentNode, mergeNodeInto, validate } = await import("./graph-fixtures.mjs");
  // 确定性 PRNG（mulberry32）
  let seed = 909090;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let x = seed;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };

  for (let round = 1; round <= 8; round += 1) {
    const g = createGraph({ sessionId: `c132-${round}` });
    const u = addUserNodeId(g, { seq: 1, text: "把测试跑绿" });
    let last = u;
    const agents = [];
    const N = 5 + Math.floor(rand() * 6); // 5..10
    for (let i = 0; i < N; i += 1) {
      const seq = 10 + i * 4;
      const e = addEdge(g, { from: last, intent: `尝试 ${i}`, action: `bash(case${i})`, evidence: { start: seq, end: seq + 1 } });
      const n = addAgentNode(g, { seq: seq + 2, goal: `目标 ${i}`, worldHash: `W${i}`, constraintHash: `C${i % 3}`, via: e }).id;
      settleEdge(g, e, { to: n, result: "failure", verify: { kind: "exit", summary: `exit ${i}` }, errorSnippet: `ERR_${i}: boom` });
      agents.push(n);
      last = n;
    }
    // 随机合并 1..3 次（只合并 agent 节点）
    const merges = 1 + Math.floor(rand() * 3);
    for (let k = 0; k < merges; k += 1) {
      const alive = agents.filter((id) => g.nodes[id]);
      if (alive.length < 2) break;
      const from = alive[Math.floor(rand() * alive.length)];
      const into = alive[Math.floor(rand() * alive.length)];
      if (from !== into) mergeNodeInto(g, from, into);
    }

    const problems = validate(g);
    if (problems.length > 0) throw new Error(`第 ${round} 组合并后不变量被破坏：${problems.slice(0, 3).join("; ")}`);
    const danglingIdx = Object.entries(g.stateIndex ?? {}).filter(([, id]) => !g.nodes[id]);
    if (danglingIdx.length > 0) {
      throw new Error(`第 ${round} 组 stateIndex 有悬空项：${JSON.stringify(danglingIdx.slice(0, 3))}`);
    }
    const orderSet = new Set(g.order);
    const missingInOrder = Object.keys(g.nodes).filter((id) => !orderSet.has(id));
    if (missingInOrder.length > 0) throw new Error(`第 ${round} 组 order 缺节点：${missingInOrder.slice(0, 3).join(",")}`);
    const ghostsInOrder = g.order.filter((id) => !g.nodes[id]);
    if (ghostsInOrder.length > 0) throw new Error(`第 ${round} 组 order 有幽灵节点：${ghostsInOrder.slice(0, 3).join(",")}`);
  }
};

/* ───── C702（AB 甲组 P2）：foldBoundaryOf 反向区间必须逐字段一致 ───── */

tests["C702 foldBoundaryOf：{lo,hi} 与 {hi,lo} 结论必须逐字段相同（openAtEnd 曾漏归一）"] = async (t) => {
  const m = await import("../src/rooms/kifu-model.mjs");
  const g = m.createGraph({ sessionId: "c702b", cwd: "D:/tmp/c702b" });
  const a = m.addUserNode(g, { seq: 1, text: "目标" });
  const b = m.addAgentNode(g, { seq: 5, turn: 1, goal: "试", worldHash: "W", constraintHash: "C" });
  const eid = m.addEdge(g, { from: a, to: b, action: "跑测试", evidence: { start: 2, end: 8 } });
  m.settleEdge(g, eid, { result: "success", verify: { summary: "ok" } });
  const fwd = m.foldBoundaryOf(g, { start: 2, end: 6 });
  const rev = m.foldBoundaryOf(g, { start: 6, end: 2 });
  t.eq(JSON.stringify(rev), JSON.stringify(fwd), "同一区间写反正，结论必须完全一致（否则 openAtEnd 会稳定误报）");
};
