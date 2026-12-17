/**
 * graph.mjs —— 棋谱 DAG 的纯数据层
 *
 * 设计契约（写死，改动必须同步 test/core.test.mjs）：
 *   节点 = 状态（UserNode 原话 / AgentNode 目标 + 状态哈希）
 *   边   = 动作 + 结果（预想道路 → 执行 → 验证信号）
 *   置换 = 两条不同的入边指向同一个节点（stateKey 命中）
 *
 * 本模块零依赖（除 node:crypto），不触碰 DSH，可脱离宿主单测。
 */

import { createHash } from "node:crypto";

export const GRAPH_VERSION = 1;
/** 回滚兼容契约版本：只要基线包含待结算历史交接（historyHandoffs），写盘时提升到 3（2 仍保留为非法版本，沿用既有契约测试）。
 *  1.x 旧版 fromJSON 只认 version===1，因此会明确拒绝加载而不是“启动成功却漏结算/清空交接”。
 *  新版同时读取 1/2，内存统一回落到 GRAPH_VERSION，便于继续 1 版 delta。 */
export const GRAPH_COMPAT_VERSION = 3;

/* ────────────────────────────── 基础 ────────────────────────────── */

export function sha(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** 规范化文本：去首尾空白、压缩连续空白、统一换行。 */
export function norm(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 按「排序后的元素序列」算哈希 —— 与顺序无关的集合哈希。 */
export function hashSet(items) {
  const sorted = [...new Set(items.map((x) => norm(String(x))))].filter((x) => x.length > 0).sort();
  return sha(sorted.join("\u0000"));
}

/**
 * 把「哈希」收敛成字符串。worldstate.hash() 返回 { hash, mode, files }（含元数据），
 * 而节点字段的契约是字符串 —— 在边界统一归一化，兼容历史脏数据。
 */
export function hashText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.hash === "string") return value.hash;
  if (value === null || value === undefined) return "pending";
  return String(value);
}

export function createGraph({ sessionId, cwd = "" }) {
  const now = Date.now();
  return {
    version: GRAPH_VERSION,
    sessionId: String(sessionId ?? ""),
    cwd,
    createdAt: now,
    updatedAt: now,
    nextNode: 1,
    nextEdge: 1,
    nodes: {},          // id -> node
    edges: {},          // id -> edge
    order: [],          // 节点创建顺序（id 数组）
    stateIndex: {},     // stateKey -> 最早的 nodeId
    rootUserNodeIds: [],// 首个 user 节点（可多个：用户每次重申根目标会新建）
    checkpointSeq: null,// 最近一次 fold 产生的 checkpoint 消息 seq
    foldCount: 0,
    lastFoldTotalTokens: 0,
    foldMarks: [],      // 每次 fold 的 {at, seqStart, seqEnd, nodeIds, edgeIds}
    lastFoldUsage: null,// 最近一次摘要调用的真实 usage {inputTokens, outputTokens, provider, model, at}
  };
}

/* ────────────────────────────── 节点 ────────────────────────────── */

/**
 * 用户节点：原话逐字保存。★ 不可压缩、不可被后续节点覆盖（约束锚）。
 * @returns 新节点 id
 */
export function addUserNode(g, { seq, turn = null, text, constraints, manual, srcKind }) {
  const id = `n${g.nextNode++}`;
  const node = {
    id,
    kind: "user",
    seq,
    turn,
    text: String(text ?? ""),          // 逐字，不 norm
    constraints: Array.isArray(constraints) ? [...constraints] : extractConstraints(text),
    ts: Date.now(),
  };
  // ★ C667：只记「这条是不是使用者手动发送的」这个**事实**，以及来源 kind。
  //   不记 `rpcId` 本身 —— 那是运行时标识，不许落进用户可读的图文件。
  //   只有调用方显式给了才写，保证既有调用点的 graph.json 字节逐字不变（旧图无此字段 = 未知）。
  if (manual !== undefined) node.manual = manual === true;
  if (srcKind !== undefined) node.srcKind = String(srcKind);
  g.nodes[id] = node;
  g.order.push(id);
  if (g.rootUserNodeIds.length === 0) g.rootUserNodeIds.push(id);
  g.updatedAt = Date.now();
  bumpRev(g);
  markNodeDirty(g, id);
  markOrderAppend(g, id);
  return id;
}

/**
 * Agent 节点：一个状态快照。
 * @returns { id, transposition: null | { nodeId, hops } }
 *   若 stateKey 命中已有节点，则**不新建节点**，只返回命中信息（图上只多一条边）。
 */
export function addAgentNode(g, { seq, turn = null, goal, worldHash, constraintHash, via = null }) {
  // ★ P0：哈希字段只存字符串。历史实机里 keeper 把 worldstate.hash() 的返回对象
  //   （{ hash, mode, files }）直接写了进来，导致 ledger 的 `.slice()` 崩溃。
  worldHash = hashText(worldHash);
  constraintHash = hashText(constraintHash);
  // 落账阶段还没有真实状态哈希（要 stat 文件，成本高）——先占位，fold 前回填。
  const pending = worldHash === "pending" || constraintHash === "pending";
  const key = `${worldHash}/${constraintHash}`;
  // ★ 2026-10-29 修复（自环，全库 60.9%）：置换只应命中**更早的**状态，
  //   绝不该命中本步的起点。`via` 边的 from 就是本步起点；命中它 = 原地打转，
  //   不是「殊途同归」。旧版无条件复用 ⇒ `step/end` 把边的 to 指回起点 ⇒ `from === to`，
  //   图坍缩成自环（a0d03648: 530 边 / 23 节点），并让 tewari 的 dead 判定 109/109 全错。
  const originId = via && g.edges[via] ? g.edges[via].from ?? null : null;
  if (!pending) {
    const existing = g.stateIndex[key];
    if (existing !== undefined && existing !== originId && g.nodes[existing]) {
      return { id: existing, transposition: { nodeId: existing, hops: hopsBetween(g, via, existing) } };
    }
  }
  const id = `n${g.nextNode++}`;
  g.nodes[id] = {
    id,
    kind: "agent",
    seq,
    turn,
    goal: norm(goal).slice(0, 400),
    worldHash,
    constraintHash,
    via,
    ts: Date.now(),
  };
  g.order.push(id);
  if (!pending) g.stateIndex[key] = id;
  g.updatedAt = Date.now();
  bumpRev(g);
  markNodeDirty(g, id);
  markOrderAppend(g, id);
  return { id, transposition: null };
}

/**
 * 置换合并：把 fromId 并进 intoId（两条不同的路到达同一状态）。
 * 语义：fromId 的入边改指向 intoId 并标 transposition；fromId 从图中移除。
 * @returns 被重定向的边 id 列表
 */
/** 合并时保留多少条被吞节点的身份记录（C33）。太多会把 graph.json 撑大；8 条足够审计。 */
const SUPERSEDED_KEEP = 8;

export function mergeNodeInto(g, fromId, intoId) {
  if (fromId === intoId || !g.nodes[fromId] || !g.nodes[intoId]) return [];
  const node = g.nodes[fromId];
  const redirected = new Set();
  // 先处理入边（via 指向的那条），再扫全部边 —— 否则 via 边可能晚于扫描才被指过来
  if (node.via && g.edges[node.via]) {
    g.edges[node.via].to = intoId;
    g.edges[node.via].transposition = true;
    redirected.add(node.via);
  }
  for (const edge of Object.values(g.edges)) {
    // 出边也要改：旧版只改 edge.to，合并非叶子节点后它的所有出边 from 会指向已删除节点。
    // 实测（真实会话 graph.json）155 条边里 115 条 from 悬空 —— 图结构被悄悄破坏。
    if (edge.from === fromId) {
      edge.from = intoId;
      // C33：出边是从被吞节点转过来的 —— 记下来源，避免「这条边本来属于谁」永久丢失
      if (edge.retargetedFrom === undefined) edge.retargetedFrom = fromId;
    }
    if (edge.to === fromId) {
      edge.to = intoId;
      edge.transposition = true;
      redirected.add(edge.id);
    }
  }
  // 目标节点被别的边指回来 → 记录一次置换事实（人读视图用）
  const target = g.nodes[intoId];
  target.transpositions = (target.transpositions ?? 0) + 1;
  // ★ C33（2026-11-02）：非破坏合并 —— 被吞节点的身份（id/seq/目标/时间）保留在 into 上，
  //   只把图结构（节点与边）按原语义收拢。这样「谁被合并了、合并了几次」可审计，
  //   而不是只能从 transpositions 数字倒推。有界保留（SUPERSEDED_KEEP）避免 graph.json 膨胀。
  const history = Array.isArray(target.superseded) ? target.superseded : [];
  history.push({ id: fromId, seq: node.seq ?? null, goal: String(node.goal ?? "").slice(0, 200), ts: node.ts ?? null, at: Date.now() });
  target.superseded = history.slice(-SUPERSEDED_KEEP);
  target.supersededCount = (target.supersededCount ?? 0) + 1;
  delete g.nodes[fromId];
  g.order = g.order.filter((id) => id !== fromId);
  for (const [key, value] of Object.entries(g.stateIndex)) if (value === fromId) delete g.stateIndex[key];
  g.updatedAt = Date.now();
  bumpRev(g);
  // P3：合并动了目标节点、被重定向的边，以及所有 from 改向的边
  markNodeDirty(g, intoId);
  markNodeDeleted(g, fromId);
  for (const edge of Object.values(g.edges)) {
    if (edge.from === intoId || edge.to === intoId) markEdgeDirty(g, edge.id);
  }
  for (const id of redirected) markEdgeDirty(g, id);
  return [...redirected];
}

/** 从 via 边回溯到目标节点经过的边数；找不到返回 null。 */
function hopsBetween(g, viaEdgeId, nodeId) {
  let cursor = viaEdgeId;
  let hops = 0;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const edge = g.edges[cursor];
    if (!edge) break;
    hops += 1;
    if (edge.from === nodeId) return hops;
    cursor = predecessorEdge(g, edge.from);
  }
  return null;
}

function predecessorEdge(g, nodeId) {
  if (!nodeId) return null;
  const node = g.nodes[nodeId];
  return node && node.kind === "agent" ? node.via ?? null : null;
}

/* ────────────────────────────── 边 ────────────────────────────── */

export function addEdge(g, { from, intent = "", action = "", evidence = null, sig = "" }) {
  const id = `e${g.nextEdge++}`;
  g.edges[id] = {
    id,
    from,
    to: null,
    intent: norm(intent).slice(0, 200),
    action: norm(action).slice(0, 240),
    // ★ C446：动作指纹（工具名 + 完整参数）—— 循环判据的键。老边没有这个字段，判据回落 action。
    //   只在给了值时才写，避免把老图/夹具全刷一遍新字段。
    ...(typeof sig === "string" && sig !== "" ? { sig } : {}),
    result: "untested",       // untested | success | failure | unverified
    verify: { kind: "none", summary: "" },
    errorSnippet: "",
    evidence,
    transposition: false,
    ts: Date.now(),
  };
  g.updatedAt = Date.now();
  bumpRev(g);
  markEdgeDirty(g, id);
  return id;
}

/**
 * 结算一条边。
 *
 * `weak`（S2a, 2026-10-30）：只读工具的「弱成功」标记（当前只有 "read"）。
 * 它**不改 result**（仍是 unverified）—— 只给热清单的 WORKING 路径当锚点用。
 * 只有在值非空时写字段：非弱边保持磁盘上的旧形状（图 JSON 不因本切片多出 `weak: null`）。
 */
export function settleEdge(g, edgeId, { to = null, result, verify, errorSnippet = "", weak = null }) {
  const edge = g.edges[edgeId];
  if (!edge) throw new Error(`settleEdge: unknown edge ${edgeId}`);
  edge.to = to ?? edge.to;
  edge.result = result;
  edge.verify = verify ?? { kind: "none", summary: "" };
  edge.errorSnippet = String(errorSnippet ?? "").slice(0, 600);
  if (weak) edge.weak = weak;
  else delete edge.weak; // 重新结算成 success/failure 时清掉陈旧标记（弱成功只能挂在 unverified 上）
  if (to && edge.transposition === undefined) edge.transposition = false;
  g.updatedAt = Date.now();
  bumpRev(g);
  markEdgeDirty(g, edgeId);
  return edge;
}

/** 所有失败边（热上下文的核心资产），按创建顺序。 */
/**
 * ★ C300：**「已修正的失败」只在这里定义一次**。
 *
 * 由来：这段逻辑在 `src/ui.mjs`（面板卡片）和 `scripts/doctor.mjs`（抗干扰度）里**各写了一遍**，
 * 两边一模一样 —— 一模一样不等于永远一样：哪天一边改了 evidence 的读法，另一处会**静默分叉**，
 * 面板说"修好了 8 条"、doctor 说"修好了 5 条"，而且两个都不会报错。
 *
 * 语义：某条 failure 之后，**同一个 action** 又成功过（success 的 end > 失败的 end）⇒ 记一条已修正。
 * @param {object} g
 * @returns {number}
 */
/**
 * ★ C302：**边的证据位置只在这里读**。
 *
 * `evidence` 有两种历史形态：早先是数字（= 截止 seq），后来是 `{start,end}`。
 * 这个"两种形态都认"的读法在仓库里出现过 **四份**（kifu-model / ledger ×3），
 * 且默认值不一致（`NaN` vs `-Infinity`）—— 一模一样不等于永远一样，迟早分叉。
 *
 * @param {object} edge
 * @param {number} [fallback] 读不出来时的返回值（默认 NaN；比较场景传 -Infinity 更方便）
 * @returns {number}
 */
/**
 * ★ C303：把边的证据读成 `{start,end}`（读不出来返回 null）。
 *
 * 这个函数在 `rooms/fold-quality.mjs`（叫 `evidenceSpan`）和 `rooms/touched-files.mjs`
 * （叫 `evidenceSpanOf`）里**一模一样地写了两遍** —— 连名字都不一样，所以肉眼看不出重复。
 * 现在只留这一份：`evidenceEndSeq` / `evidenceStartSeq` 也都从它派生。
 *
 * @param {object} edge
 * @returns {{start:number,end:number}|null}
 */
/**
 * ★ C320：**「这次摘要是不是被截断了」只有一种判法**。
 *
 * 三层口径实测（2026-11-02，逐层从 app.asar 挖出）：
 *   - 宿主流式块：`assembler.finish.reason.kind ∈ {stop, tool-calls, "max-tokens", aborted, error}`（**连字符**）
 *   - 宿主终态联合：`zStopReason = end_turn | "max_tokens" | …`（**下划线**）
 *   - OpenAI 原始值：`finish_reason = "length"`
 *
 * 三种拼法指的是同一件事。所以判的时候**先归一化**（小写 + 去掉 `-` `_`），
 * 再和 `maxtokens` / `length` 比 —— 否则换一层口径，仪器就静默失灵（C317/C318 连续踩过两次）。
 *
 * @param {unknown} reason
 * @returns {boolean}
 */
export function isTruncatedFinish(reason) {
  if (typeof reason !== "string" || reason === "") return false;
  const normalized = reason.toLowerCase().replace(/[-_]/g, "");
  // ★ C649：`max(assumed)` 是 C535 在 `finish` 读不到、completion 顶到 98% 预算时**反推**出来的，
  //   语义逐字就是「撞满 max_tokens」—— 不认它，这条截断在 doctor / 面板里永远落进「不知道」。
  return normalized === "maxtokens" || normalized === "length" || normalized === "max(assumed)";
}

export function evidenceSpan(edge) {
  const evidence = edge?.evidence;
  if (typeof evidence === "number" && Number.isFinite(evidence)) return { start: evidence, end: evidence };
  if (evidence !== null && typeof evidence === "object" && Number.isFinite(evidence.start)) {
    return { start: evidence.start, end: Number.isFinite(evidence.end) ? evidence.end : evidence.start };
  }
  return null;
}

export function evidenceEndSeq(edge, fallback = Number.NaN) {
  const evidence = edge?.evidence;
  if (typeof evidence === "number" && Number.isFinite(evidence)) return evidence;
  if (Number.isFinite(evidence?.end)) return evidence.end;
  const span = evidenceSpan(edge);
  return span === null ? fallback : span.end;
}

/** ★ C302：证据的起始 seq（没有 start 时退回 end —— 与历史口径一致）。 */
export function evidenceStartSeq(edge, fallback = Number.NaN) {
  const evidence = edge?.evidence;
  if (Number.isFinite(evidence?.start)) return evidence.start;
  const end = evidenceEndSeq(edge, fallback);
  return Number.isFinite(end) ? end : fallback;
}

export function countResolvedFailures(g) {
  const edges = Object.values(g?.edges ?? {});
  const endOf = (e) => evidenceEndSeq(e);
  const okAt = new Map();
  for (const e of edges) {
    if (e?.result !== "success" || typeof e.action !== "string" || e.action === "") continue;
    const at = endOf(e);
    if (!Number.isFinite(at)) continue;
    const prev = okAt.get(e.action);
    if (prev === undefined || at > prev) okAt.set(e.action, at);
  }
  let resolved = 0;
  for (const e of edges) {
    if (e?.result !== "failure" || typeof e.action !== "string" || e.action === "") continue;
    const at = okAt.get(e.action);
    if (at !== undefined && Number.isFinite(endOf(e)) && at > endOf(e)) resolved += 1;
  }
  return resolved;
}

export function failureEdges(g) {
  return Object.values(g.edges)
    .filter((e) => e.result === "failure")
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

/**
 * 一次 fold 的「可寻址闭包」：本次被折叠的 seq 区间里，**图里有哪些节点/边**。
 *
 * 为什么（2026-11-02，C24；来源 04 §7-D1「派生件带闭包」+ 00 候选 #12「可寻址闭包」）：
 * 被遮蔽的原文在 append-only 日志里、按 seq 可回读；但从摘要/热清单里看到的 `n41`、`e88`
 * 属于**哪一次 fold**、原始 seq 落在哪，此前只能靠 `foldMarks` 的区间自己推。
 * 记下闭包后，「这条边是哪次折叠进来的」可以一步回答 —— 这是压缩产物可回溯的机器判据。
 *
 * 只存**计数 + 首尾 id**（不存全量 id 列表）：一个 fold 可能覆盖几百个实体，全存会让 graph.json 膨胀；
 * 首尾 id + seq 区间已经足够定位（区间内的实体按 id 顺序连续）。
 *
 * @param {{nodes:object, order:string[], edges:object}} graph
 * @param {{start:number,end:number}|null} range
 * @returns {{nodes:number, edges:number, firstNode:string|null, lastNode:string|null, firstEdge:string|null, lastEdge:string|null, preGraph:boolean, graphNodes:number}|null}
 */
export function foldClosureOf(graph, range) {
  if (graph === null || typeof graph !== "object") return null;
  if (range === null || range === undefined || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  // ★ C194：区间方向自愈（C187/C189 的同一类风险）。若传进来的区间是反的（`start > end`），
  //   旧的 `seq >= start && seq <= end` 恒为 false ⇒ 闭包会报「覆盖 0 个节点/边」，
  //   看起来像「折了个空区间」，而真相是**区间反了**。这里先归一再判断。
  const lo = Math.min(range.start, range.end);
  const hi = Math.max(range.start, range.end);
  const inRange = (seq) => Number.isFinite(seq) && seq >= lo && seq <= hi;
  const nodeIds = [];
  for (const id of graph.order ?? []) {
    const node = graph.nodes?.[id];
    if (node !== undefined && inRange(Number(node.seq))) nodeIds.push(id);
  }
  const edgeIds = [];
  for (const edge of Object.values(graph.edges ?? {})) {
    const ev = edge?.evidence;
    const start = typeof ev === "number" ? ev : Number(ev?.start);
    const end = typeof ev === "number" ? ev : Number.isFinite(ev?.end) ? ev.end : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end >= lo && start <= hi) edgeIds.push(edge.id);  // ★ C194：归一后的区间
  }
  const byId = (a, b) => Number(String(a).slice(1)) - Number(String(b).slice(1));
  nodeIds.sort(byId);
  edgeIds.sort(byId);
  // ★ C30（2026-11-02）：区分「区间里没有实体」与「区间早于本图」。
  //   重启后会话历史续跑时，fold 覆盖的 seq 段可能没有任何图节点（图是本次启动才建的）——
  //   此时摘要里的 nN/eN「可回查」承诺是空的，必须如实标注，而不是让人以为 0 就是「恰好没实体」。
  let minNodeSeq = null;
  for (const id of graph.order ?? []) {
    const seq = Number(graph.nodes?.[id]?.seq);
    if (Number.isFinite(seq) && (minNodeSeq === null || seq < minNodeSeq)) minNodeSeq = seq;
  }
  const graphNodes = (graph.order ?? []).filter((id) => graph.nodes?.[id] !== undefined).length;
  const preGraph = nodeIds.length === 0 && (minNodeSeq === null || hi < minNodeSeq);
  return {
    nodes: nodeIds.length,
    edges: edgeIds.length,
    firstNode: nodeIds[0] ?? null,
    lastNode: nodeIds.at(-1) ?? null,
    firstEdge: edgeIds[0] ?? null,
    lastEdge: edgeIds.at(-1) ?? null,
    preGraph,
    graphNodes,
  };
}

/**
 * 折叠边界完整性（C31，2026-11-02）：判断这次 fold 的切点有没有把「工具调用」切成两半。
 *
 * 为什么：fold 在 step 边界执行，正常不会切开一个 call（证据区间跨过切点）。一旦切开，
 * 摘要会引用一个结果落在区间外的调用 —— 模型回查时看到的是悬空的 attempt。
 * `unsettled` 记区间内**未拿到强验证**的边（result 是 unverified/untested —— live 里 bash 成功
 * 大多没有退出码标记，会落进 unverified，所以这个数通常很大；只作观测，不判错）。
 *
 * @param {{edges:object}} graph
 * @param {{start:number,end:number}|null} range
 * @returns {{overlapping:number, openAtEnd:number, unsettled:number}|null}
 */
export function foldBoundaryOf(graph, range) {
  if (graph === null || typeof graph !== "object") return null;
  if (range === null || range === undefined || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  // ★ C194：同上 —— 反向区间会让「重叠边统计」恒为 0，看起来像「切得完美」，必须归一。
  const rangeLo = Math.min(range.start, range.end);
  const rangeHi = Math.max(range.start, range.end);
  let overlapping = 0;
  let openAtEnd = 0;
  let unsettled = 0;
  for (const edge of Object.values(graph.edges ?? {})) {
    const ev = edge?.evidence;
    const start = typeof ev === "number" ? ev : Number(ev?.start);
    const end = typeof ev === "number" ? ev : Number.isFinite(ev?.end) ? ev.end : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end < rangeLo || start > rangeHi) continue;
    overlapping += 1;
    if (edge.result === "unverified" || edge.result === "untested") unsettled += 1;
    // 证据区间跨过 fold 终点 = 切点落在一次工具调用中间（正常应为 0）
    // ★ C702（AB 甲组 P2）：用**归一后**的上界 —— 同一函数里 `overlapping` 已归一、`openAtEnd` 漏了，
    //   导致反向区间下同一条边稳定误判成「跨过切点」（`openAtEnd>0` 是「fold 切断工具调用」的唯一机器判据）。
    if (start <= rangeHi && end > rangeHi) openAtEnd += 1;
  }
  return { overlapping, openAtEnd, unsettled };
}

/** 未验证 / 未结算的边。 *//** 未验证 / 未结算的边。 */
export function openEdges(g) {
  return Object.values(g.edges).filter((e) => e.result === "unverified" || e.result === "untested");
}

/** 沿 via 链回溯出当前主路径（节点数组，从根到当前）。 */
export function currentPath(g, nodeId) {
  const path = [];
  let id = nodeId;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const node = g.nodes[id];
    if (!node) break;
    path.push(node);
    if (node.kind === "user") break;
    const edge = node.via ? g.edges[node.via] : null;
    id = edge ? edge.from : null;
  }
  return path.reverse();
}

/** 图里最新的 agent 节点（= 当前状态）。 */
export function latestAgentNode(g) {
  for (let i = g.order.length - 1; i >= 0; i -= 1) {
    const node = g.nodes[g.order[i]];
    if (node && node.kind === "agent") return node;
  }
  return null;
}

/* ─────────────────────── 约束抽取（user 原话） ─────────────────────── */

const CONSTRAINT_RE =
  /(必须|不要|不能|不许|禁止|只能|一定要|务必|记得|注意|要求|永远|绝不|never|must|do not|don't|only|always|required?)/i;

/**
 * ★ C666：A-not-A 疑问式（`能不能`/`要不要`/`是不是`…）。
 *
 * 这些短语**里面**嵌着 `不能`/`不要`/`不是`，会被 `CONSTRAINT_RE` 当成约束命中：
 * 「看看**能不能**更进一步」「这个**能不能**在插件运行时做好」都被抽成了用户约束，
 * 而它们只是疑问。真机 400 张图实测这类纯误标占全部约束的 0.8%（13/1673）——
 * 比例不大，但 `collectConstraints` 会把它们逐字渲染进热清单的 CONSTRAINTS 段，
 * 等于每步都在告诉模型「用户禁止了这件事」。
 *
 * 只用于**判定**：抽出来的句子仍逐字保留原话（不做任何改写）。
 */
const A_NOT_A_RE = /(能不能够|能不能|要不要|可不可以|是不是|有没有|会不会|行不行|对不对|该不该|好不好)/g;

/**
 * 从用户原话里抽约束句。逐字保留原句（只去首尾空白），保证差一个「必须/最好」也不失真。
 * @returns string[]
 */
export function extractConstraints(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return [];
  const sentences = raw
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  // ★ C666：先摘掉 A-not-A 疑问式再判 —— 「能不能不要用营销腔」摘掉 `能不能` 后仍剩 `不要`，照样命中。
  const picked = sentences.filter((s) => CONSTRAINT_RE.test(s.replace(A_NOT_A_RE, "")));
  return picked.slice(0, 40);
}

/* ─────────────────────── 序列化 / 落盘视图 ─────────────────────── */

export function toJSON(g) {
  const handoffs = normalizeHistoryHandoffs(g?.historyHandoffs);
  if (handoffs.length > 0) {
    return JSON.stringify({ ...g, version: GRAPH_COMPAT_VERSION, historyHandoffs: handoffs }, null, 1);
  }
  if (Array.isArray(g?.historyHandoffs) && g.historyHandoffs.length === 0) {
    const { historyHandoffs: _ignored, ...rest } = g;
    return JSON.stringify(rest, null, 1);
  }
  return JSON.stringify(g, null, 1);
}

/** 只接受安全的十进制正截止序号；对象/自有 toString/NaN/负数/小数一律视为非法。 */
export function normalizeHistoryPending(raw) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!/^\d+$/.test(text)) return null;
    const value = Number(text);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  return null;
}

/** 清洗待补历史期间首个真实 step/end 边界的最小持久化形态（只留事件类型、seq 与可选 turn）。 */
export function normalizeHistoryBoundary(raw) {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.type !== undefined && raw.type !== "step/end") return null;
  const rawSeq = raw.seq;
  let seq;
  if (typeof rawSeq === "number") seq = rawSeq;
  else if (typeof rawSeq === "string" && /^\d+$/.test(rawSeq.trim())) seq = Number(rawSeq.trim());
  else return null;
  if (!Number.isSafeInteger(seq) || seq <= 0) return null;
  const rawTurn = raw.turn !== undefined ? raw.turn : raw.data?.turn;
  const out = { type: "step/end", seq };
  if (typeof rawTurn === "number" && Number.isFinite(rawTurn)) out.turn = rawTurn;
  return out;
}

/** 清洗交接给实时 keeper 的历史未结算调用/待收口边（只留恢复所需最小信息）。 */
export function normalizeHistoryHandoffs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.edgeId !== "string" || entry.edgeId.trim() === "") continue;
    const edgeId = entry.edgeId.trim().slice(0, 120);
    let callId = null;
    if (typeof entry.callId === "string" && entry.callId.trim() !== "") callId = entry.callId.trim().slice(0, 240);
    const key = `${edgeId}\u0000${callId ?? ""}`;
    if (seen.has(key)) continue;
    const item = { edgeId };
    if (callId !== null) {
      item.callId = callId;
      if (typeof entry.name === "string" && entry.name.trim() !== "") item.name = entry.name.trim().slice(0, 120);
      // 只保留结算/弱读判定所需的非敏感布尔形态，绝不把完整工具实参复制到棋谱文件。
      if (typeof entry.readShaped === "boolean") item.readShaped = entry.readShaped;
    }
    out.push(item);
    seen.add(key);
  }
  return out;
}

/** 清洗落盘的孤立工具结果：只接受最小结算证据，丢弃旧版完整事件/未知字段。 */
function sanitizeHistoryOrphans(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.callId !== "string" || entry.callId === "") continue;
    const rawSeq = entry.seq;
    let seq;
    if (typeof rawSeq === "number") seq = rawSeq;
    else if (typeof rawSeq === "string" && /^\d+$/.test(rawSeq.trim())) seq = Number(rawSeq.trim());
    else continue;
    if (!Number.isSafeInteger(seq) || seq < 0 || !entry.verdicts || typeof entry.verdicts !== "object" || Array.isArray(entry.verdicts)) continue;
    const verdicts = {};
    for (const bucket of ["shell", "write", "read", "local", "other"]) {
      const v = entry.verdicts[bucket];
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      if (v.result !== "success" && v.result !== "failure" && v.result !== "unverified") continue;
      const rawVerify = v.verify;
      let verify = { kind: "none", summary: "" };
      if (rawVerify !== null && rawVerify !== undefined) {
        if (typeof rawVerify !== "object" || Array.isArray(rawVerify)) continue;
        if (rawVerify.kind !== undefined && typeof rawVerify.kind !== "string") continue;
        if (rawVerify.summary !== undefined && typeof rawVerify.summary !== "string") continue;
        verify = { kind: (rawVerify.kind ?? "none").slice(0, 40), summary: (rawVerify.summary ?? "").slice(0, 200) };
      }
      const cleanVerdict = {
        result: v.result,
        verify,
        errorSnippet: typeof v.errorSnippet === "string" ? v.errorSnippet.slice(0, 600) : "",
      };
      if (typeof v.weak === "string" && v.weak !== "") cleanVerdict.weak = v.weak.slice(0, 40);
      verdicts[bucket] = cleanVerdict;
    }
    if (Object.keys(verdicts).length === 0) continue;
    // 旧版把含原文短值/引文的 valueFacts 写进图；加载边界直接丢弃，恢复时从原会话日志重新抽取。
    out.push({ callId: entry.callId, seq, verdicts });
  }
  return out.slice(-100);
}

export function fromJSON(text, { heal = false } = {}) {
  const obj = JSON.parse(text);
  if (obj.version !== GRAPH_VERSION && obj.version !== GRAPH_COMPAT_VERSION) {
    throw new Error(`graph: unsupported version ${obj.version}`);
  }
  const compatV3 = obj.version === GRAPH_COMPAT_VERSION;
  obj.version = GRAPH_VERSION;
  // ★ C693（AB 复核实测）：`{"version":1}` 这种"合法 JSON 但缺字段"的图能过版本检查，
  //   然后在 `[...g.order]` 处抛 `g.order is not iterable` —— 从 `summarize` 一路抛给宿主。
  //   加载边界必须把**形状**也校验掉：缺 facts 就明确报错，而不是让它在几十行之后炸。
  for (const key of ["nodes", "edges"]) {
    if (obj[key] === null || typeof obj[key] !== "object") throw new Error(`graph: corrupt ${key}`);
  }
  if (!Array.isArray(obj.order)) throw new Error("graph: corrupt order");
  if (Object.prototype.hasOwnProperty.call(obj, "historyPending")) {
    // 基线/恢复/flush 统一边界：对象（含 {"toString":null}）不是 Number() 可安全强转的值，
    // 不能用 Number() 触发 TypeError；非法类型直接丢弃待补标记，由调用方按无待补继续。
    const pending = normalizeHistoryPending(obj.historyPending);
    if (pending === null) delete obj.historyPending;
    else obj.historyPending = pending;
  }
  if (Object.prototype.hasOwnProperty.call(obj, "historyOrphans")) {
    const clean = sanitizeHistoryOrphans(obj.historyOrphans);
    if (clean.length > 0) obj.historyOrphans = clean;
    else delete obj.historyOrphans;
  }
  if (Object.prototype.hasOwnProperty.call(obj, "historyBoundary")) {
    const clean = normalizeHistoryBoundary(obj.historyBoundary);
    if (clean !== null) obj.historyBoundary = clean;
    else delete obj.historyBoundary;
  }
  if (Object.prototype.hasOwnProperty.call(obj, "historyHandoffs")) {
    const clean = normalizeHistoryHandoffs(obj.historyHandoffs);
    if (clean.length > 0) obj.historyHandoffs = clean;
    else delete obj.historyHandoffs;
  }
  if (compatV3 && (!Array.isArray(obj.historyHandoffs) || obj.historyHandoffs.length === 0)) {
    throw new Error("graph: corrupt v3 historyHandoffs compatibility contract");
  }
  // ★ P0 历史数据修复：v1.3.4 及以前，keeper 把 worldstate.hash() 返回的
  //   { hash, mode, files } 对象直接写进了节点字段。这里在加载边界统一收敛成字符串，
  //   否则 ledger 的 `.slice()` 会抛 "latest?.worldHash?.slice is not a function"，
  //   整个压缩链路失败（实机 session-example：187 次该错误 / 226 次压缩仅 3 次成功）。
  let pendingConstraint = 0;
  for (const node of Object.values(obj.nodes ?? {})) {
    if (!node || node.kind !== "agent") continue;
    node.worldHash = hashText(node.worldHash);
    node.constraintHash = hashText(node.constraintHash);
    if (node.constraintHash === "pending") pendingConstraint += 1;
  }
  // ★ 第二处历史修复：旧版 st.constraints 从未赋值 ⇒ 所有节点 constraintHash 都是
  //   "pending" ⇒ stateIndex 永远为空、置换检测形同虚设（全库 1,440 节点只有 5 条索引）。
  //   按时序累积回填（节点创建时只看到它之前的约束），与运行期 constraintHashOf 的语义一致。
  if (pendingConstraint > 0) {
    const seen = [];
    for (const id of obj.order ?? []) {
      const n = obj.nodes?.[id];
      if (!n) continue;
      if (n.kind === "user" && Array.isArray(n.constraints)) {
        seen.push(...n.constraints);
      } else if (n.kind === "agent" && n.constraintHash === "pending") {
        n.constraintHash = hashSet(seen);
      }
    }
  }
  // stateIndex 是**派生数据**，不是权威数据：不论本次是否修复过字段，都在加载边界
  // 按节点真实字段重建一遍。旧 index 里可能有 "[object Object]/…" 这类脏 key，
  // 也可能因为 constraintHash 恒为 pending 而从未建立（全库 1,440 节点只有 5 条索引）。
  const rebuilt = {};
  for (const id of obj.order ?? []) {
    const n = obj.nodes?.[id];
    if (!n || n.kind !== "agent") continue;
    if (n.worldHash === "pending" || n.constraintHash === "pending") continue;
    const key = `${n.worldHash}/${n.constraintHash}`;
    if (rebuilt[key] === undefined) rebuilt[key] = id;
  }
  obj.stateIndex = rebuilt;
  // ★ C526：**悬空边自愈**。合并/置换会把节点收拢进别的节点，可历史数据里出现过
  //   「边还在、端点没了」（真机 session-example：e4633 → from=n4559 不存在，C140 报警）。
  //   这里给缺失端点**补一个桩节点**：边不丢（它记着"当时做过什么"），图也自洽。
  //   桩节点带 `stub: true` 与来源边 id，随时能审计。
  try {
    const stubs = [];
    if (!heal) throw new Error("skip");
    for (const edge of Object.values(obj.edges ?? {})) {
      for (const side of ["from", "to"]) {
        const nodeId = edge?.[side];
        if (typeof nodeId !== "string" || nodeId === "") continue;
        if (obj.nodes[nodeId] !== undefined) continue;
        obj.nodes[nodeId] = {
          id: nodeId,
          seq: Number(edge?.evidence?.start) || null,
          kind: side === "from" ? "agent" : "agent",
          text: `（节点缺失，已补桩：边 ${edge?.id ?? "?"} 引用）`,
          stub: true,
          stubFromEdge: edge?.id ?? null,
          ts: Date.now(),
        };
        if (Array.isArray(obj.order) && !obj.order.includes(nodeId)) obj.order.push(nodeId);
        stubs.push(nodeId);
      }
    }
    if (stubs.length > 0) obj.repairedStubs = [...new Set([...(obj.repairedStubs ?? []), ...stubs])];
  } catch {
    /* 自愈失败不影响加载 */
  }
  return obj;
}

/** 人读视图（棋谱）。机器判定永远走 JSON，md 只是给人看的。 */
export function renderMd(g) {
  // P1-5：先建 from -> edges[] 索引。旧版每个节点都 `Object.values(g.edges).filter(...)`，
  // O(N×E)：实测 2000 边 313ms、5000 边 3.05s、10000 边 15.8s。
  const byFrom = new Map();
  for (const edge of Object.values(g.edges)) {
    const list = byFrom.get(edge.from);
    if (list) list.push(edge);
    else byFrom.set(edge.from, [edge]);
  }
  const lines = [`# 棋谱 ${g.sessionId}`, ""];
  lines.push(`> 节点 ${g.order.length} · 边 ${Object.keys(g.edges).length} · fold ${g.foldCount} 次 · 更新 ${new Date(g.updatedAt).toISOString()}`);
  lines.push("");
  for (const id of g.order) {
    const node = g.nodes[id];
    if (!node) continue;
    if (node.kind === "user") {
      lines.push(`## ${id} · USER  seq=${node.seq}`);
      lines.push("");
      for (const line of String(node.text).split("\n")) lines.push(`> ${line}`);
      if (node.constraints.length) {
        lines.push("");
        lines.push("约束：");
        for (const c of node.constraints) lines.push(`- ${c}`);
      }
      const userOut = byFrom.get(id) ?? [];
      if (userOut.length) {
        lines.push("");
        for (const e of userOut) appendEdgeLine(lines, e);
      }
      lines.push("");
    } else {
      lines.push(`## ${id} · STATE  seq=${node.seq}  state=${String(node.worldHash).slice(0, 8)}/${String(node.constraintHash).slice(0, 8)}`);
      if (node.goal) lines.push(`目标：${node.goal}`);
      const outs = byFrom.get(id) ?? [];
      if (outs.length) {
        lines.push("");
        for (const e of outs) appendEdgeLine(lines, e);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

function appendEdgeLine(lines, e) {
  lines.push(`- **${e.id}** ${e.intent || "(无意图)"} → \`${e.action || "-"}\` ⇒ ${e.result}${e.to ? ` → ${e.to}` : ""}${e.transposition ? "  ↻置换" : ""}`);
  if (e.errorSnippet) lines.push(`  原因：${e.errorSnippet.split("\n")[0]}`);
}

/**
 * 图健康度（2026-10-29）—— 自环与边/节点比。
 *
 * 自环边（`from === to`）意味着「这一步没有移动」：DAG 的每条边本应让局面前进。
 * 全库实测（修复前）**60.9%** 是自环，直接把棋谱塌成一堆原地打转的边：
 *   · `tewariAnalysis` 的同终点判定恒真 ⇒ `dead` 109/109 全错、`redundant` 135 条全假
 *   · 三层树的缩进深度不再前进
 * 健康阈值只看**自环率 < 5%**。边/节点比只作信息：一个 step 若有 K 次工具调用，
 * 就产生 K 条边 + 1 个节点，K=2~5 是常态（实测健康会话 1.5~3.4），不能当缺陷。
 *
 * @returns {{edges:number, nodes:number, selfLoops:number, selfLoopRate:number, edgePerNode:number, healthy:boolean}}
 */
export function graphHealth(g) {
  const edges = Object.values(g?.edges ?? {});
  const nodes = Object.keys(g?.nodes ?? {}).length;
  let selfLoops = 0;
  for (const e of edges) if (e.from && e.to && e.from === e.to) selfLoops += 1;
  const edgePerNode = nodes > 0 ? edges.length / nodes : 0;
  const selfLoopRate = edges.length > 0 ? selfLoops / edges.length : 0;
  return {
    edges: edges.length,
    nodes,
    selfLoops,
    selfLoopRate,
    edgePerNode,
    healthy: selfLoopRate < 0.05,
  };
}

/**
 * 校验不变量，返回问题清单（空数组=健康）。
 * 这些不变量是「棋谱可回溯」的底线，任何一条破了，热上下文就不该相信这张图。
 */
export function validate(g) {
  const problems = [];
  for (const [id, edge] of Object.entries(g.edges)) {
    if (edge.from && !g.nodes[edge.from]) problems.push(`edge ${id}: from 节点不存在 (${edge.from})`);
    if (edge.to && !g.nodes[edge.to]) problems.push(`edge ${id}: to 节点不存在 (${edge.to})`);
    if (edge.result === "failure" && !edge.errorSnippet && !edge.verify?.summary) {
      problems.push(`edge ${id}: 失败边既无 errorSnippet 也无 verify.summary（失败记忆会丢）`);
    }
    // S2a：弱成功只能挂在 unverified 上 —— 一旦被写成 success/failure，
    // 它就会被 failureEdges / tewari / 统计当成真验证（实测 dead +8 / redundant +9 就是这么来的）
    if (edge.weak && edge.result !== "unverified") {
      problems.push(`edge ${id}: weak=${edge.weak} 却 result=${edge.result}（弱成功必须保持 unverified）`);
    }
    // ★ C696（AB 复核 MINOR）：**反向 evidence 区间**以前静默通过校验。
    //   `{start:5,end:3}` 这样的证据区间在所有"是否落在本折区间内"的过滤里恒不命中，
    //   于是这条边看起来"这段折叠里没有任何证据" —— 真相是区间写反了，不是没证据。
    //   与 `foldClosureOf` 的 C194 自愈同源，但这里**必须报出来**：校验器的作用就是让脏数据可见。
    const span = edge?.evidence !== null && typeof edge?.evidence === "object" ? edge.evidence : null;
    if (span !== null && Number.isFinite(span.start) && Number.isFinite(span.end) && span.start > span.end) {
      problems.push(`edge ${id}: evidence 区间反向 (start ${span.start} > end ${span.end})`);
    }
  }
  for (const id of g.order) {
    const node = g.nodes[id];
    if (!node) { problems.push(`order 引用了不存在的节点 ${id}`); continue; }
    if (node.kind === "user" && !node.text) problems.push(`user ${id}: 原话为空（约束锚失效）`);
    // ★ C526：补桩节点（`stub:true`）**故意没有状态哈希** —— 它是"端点被删、边还在"时补的占位，
    //   给它编个假哈希反而会把置换表污染成假的"同一局面"。这里直接跳过，但**计入**可见字段。
    if (node.stub === true) continue;
    if (node.kind === "agent" && (!node.worldHash || !node.constraintHash)) {
      problems.push(`agent ${id}: 缺状态哈希（置换表会退化）`);
    }
  }
  return problems;
}

/**
 * 手割分析（tewari）—— 围棋的复盘方法：把多出的着法拿掉，还原标准定式，看谁亏谁赚。
 *
 * 这里做的是同一件事：给定一条失败边，看**同一起点**是否存在不经过它的成功路径。
 *   - pure_loss     ：同起点有成功路径，且完全不经过失败边的终点 → 这一步纯亏
 *   - detour        ：成功路径能到达失败边的终点，但绕了路 → 可能是必要绕路
 *   - no_alternative：同起点没有成功路径可比 → 无法判断
 *
 * @param {object} g    棋谱
 * @param {object} edge 要分析的边（必须 result === "failure"）
 * @returns {{kind: string, alternatives: number, note: string}|null}
 */

/* ─────────────── 手割缓存的索引（P1 性能，2026-10-30） ─────────────── */

/**
 * 图的结构修订号。
 *
 * 为什么不把 rev 写进 graph 对象：`graph.json` 的形状是契约（toJSON/fromJSON 与测试逐字节
 * 比对），多一个字段就是 schema 漂移。用 WeakMap 挂在对象外部：不进 JSON、不影响 GC。
 * 五个改图函数（addUserNode / addAgentNode / addEdge / settleEdge / mergeNodeInto）各 bump 一次。
 */
const GRAPH_REV = new WeakMap();
function bumpRev(g) {
  GRAPH_REV.set(g, (GRAPH_REV.get(g) ?? 0) + 1);
}
/** 只读：当前修订号（测试与诊断用）。 */
export function graphRevision(g) {
  return GRAPH_REV.get(g) ?? 0;
}

/** 恢复/原位替换图内容后：递增修订号并清掉挂在图对象上的渲染索引缓存。 */
export function invalidateGraphCaches(g) {
  bumpRev(g);
  try {
    delete g[TEWARI_CACHE];
  } catch {
    /* ignore */
  }
}

const TEWARI_CACHE = Symbol("tewariCache");

/**
 * 手割分析的调用/计算/命中计数（测试与诊断用；生产里只增三个整数）。
 */
export const _tewariStats = { calls: 0, computes: 0, hits: 0 };
/** 只给测试用：memo=false 时必须退化成「每次重算」（语义与旧实现完全一致）。 */
export const _tewariOptions = { memo: true };

/**
 * O(1) 的「便宜键」：只要图**结构**变过，这几个数就一定变。
 *   · rev —— 五个改图函数各 bump 一次（keeper 里唯一绕过 mutator 的 `edge.to = node.id`
 *     紧跟在 addAgentNode 之后，所以也被 rev 覆盖）；
 *   · updatedAt —— 覆盖 engine 的 `Object.assign(g, fromJSON(snapshot))` 回滚；
 *   · nextEdge / order.length —— 覆盖新增边/节点与合并删节点。
 * 渲染器用它做快速命中判断；真正严格的结构签名（含 to/from 数字和）仍留在 graphIndex 里，
 * 由手割分析那条路径承担（它调用次数少、对「同毫秒直接改边」更敏感）。
 */
function cheapKey(g) {
  return `${graphRevision(g)}|${g.updatedAt ?? 0}|${g.nextEdge ?? 0}|${g.order?.length ?? 0}`;
}

/**
 * 取（或重建）一张图的**结构索引**：入/出邻接表 + 每节点可达集 + 每条失败边的结论。
 *
 * 缓存键 = 结构修订号 + updatedAt + 边/节点数 + to/from 的数字和。
 * 为什么要 to/from 数字和：`updatedAt` 是毫秒精度，同毫秒内的两次 settle 会撞键；
 * 而节点 id 形如 `n123`，取数字累加是一趟 O(E) 的整数运算，任何一条边的端点变化都会让键变化。
 * `Object.assign(g, fromJSON(snapshot))`（engine 的失败回滚）不改 rev，但会改 updatedAt ⇒ 也会失效。
 *
 * ★ P2（2026-10-30）：`byTo` 与 `byFrom` 一起建，供 renderNodeMd / renderIndexMd 使用 ——
 *   那两个渲染器原来是 O(N×E)（每个节点都 `Object.values(g.edges).filter(...)`，BFS 每轮也是），
 *   5000 边实测 3.6s / 7.0s；现在索引一次建好后是 O(E + N)。
 */
/**
 * ★ C93：端点 id 的**稳定数字指纹**。
 *   旧写法 `Number(String(id).slice(1))` 假定 id 一定是 `n<数字>`；遇到 `node7` / 老数据里的
 *   非 `n` 前缀 id 时它会退化成 0 —— 多个不同端点全部贡献 0，导致 index 缓存键碰撞、
 *   同毫秒内改边时**拿到过期索引**（手割分析会算出错的 reach）。
 *   这里：优先取尾部数字；没有数字就退化成字符串指纹（长度 + 字符码和），仍然 O(1)、仍然确定。
 * @returns {number} 非负 32 位整数
 */
export function endpointNumber(id) {
  const text = String(id ?? "");
  const m = /(\d+)$/.exec(text);
  if (m !== null) return Number(m[1]) || 0;
  let sum = text.length;
  for (let i = 0; i < text.length; i += 1) sum = (sum * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(sum);
}

function graphIndex(g) {
  const edges = Object.values(g.edges);
  let toSum = 0;
  let fromSum = 0;
  for (const e of edges) {
    if (e.to) toSum = (toSum + endpointNumber(e.to)) | 0;
    if (e.from) fromSum = (fromSum + endpointNumber(e.from)) | 0;
  }
  const cheap = cheapKey(g);
  // ★ C562（**撤销**）：这里一度想用「便宜键没变就跳过签名计算」省掉 O(E)。
  //   但 `test/` 里有一条用例专门盯「**绕过 bump 的直接改边**」（引擎里真有 `edge.to = node.id` 这种写法）：
  //   只靠 cheapKey 会拿到过期索引，结论是错的。**省 17% 的采样不值得让结论可能错** —— 撤回。
  //   （真正的大头在 `fitPaths` 的线性扫描，已改二分：500-token 档 80.5 → 27.4 ms。）
  const sig = `${cheap}|${edges.length}|${Object.keys(g.nodes).length}|${toSum}|${fromSum}`;
  let cache = g[TEWARI_CACHE];
  if (cache === undefined || cache.sig !== sig) {
    const byFrom = new Map();
    const byTo = new Map();
    for (const e of edges) {
      const f = byFrom.get(e.from);
      if (f) f.push(e);
      else byFrom.set(e.from, [e]);
      if (e.to) {
        const t = byTo.get(e.to);
        if (t) t.push(e);
        else byTo.set(e.to, [e]);
      }
    }
    cache = { sig, cheap, edgesLen: edges.length, nodesLen: Object.keys(g.nodes).length, byFrom, byTo, reach: new Map(), results: new Map() };
    Object.defineProperty(g, TEWARI_CACHE, { value: cache, enumerable: false, configurable: true, writable: true });
    _graphIndexStats.builds += 1;
  } else {
    cache.cheap = cheap; // 签名一致但便宜键更新过（例如回滚后结构复位）—— 记住它，让渲染器能走快路径
  }
  return cache;
}

/** 只读诊断：索引重建次数（测试用；证明缓存真的在复用）。 */
export const _graphIndexStats = { builds: 0 };
/** 只给测试用：memo=false 时每个渲染器各建一次临时索引（不再跨调用复用）。 */
export const _graphIndexOptions = { memo: true };

/** 建一份不入缓存的邻接索引（memo 关闭时的退化路径）。 */
function buildIndexUncached(g) {
  const byFrom = new Map();
  const byTo = new Map();
  for (const e of Object.values(g.edges)) {
    const f = byFrom.get(e.from);
    if (f) f.push(e);
    else byFrom.set(e.from, [e]);
    if (e.to) {
      const t = byTo.get(e.to);
      if (t) t.push(e);
      else byTo.set(e.to, [e]);
    }
  }
  return { sig: "", byFrom, byTo, reach: new Map(), results: new Map() };
}

/** 渲染器用的索引入口：memo 开则复用（跨调用，O(1) 快路径），关则每次现建。 */
function renderIndex(g) {
  if (!_graphIndexOptions.memo) {
    _graphIndexStats.builds += 1;
    return buildIndexUncached(g);
  }
  const cache = g[TEWARI_CACHE];
  // ★ 快路径必须 O(1)：renderNodeMd 会被**每个节点**调一次（N 次），
  //   若每次都算 O(E) 的结构签名，就等于把 O(N×E) 又请回来了（实测 5000 边 14.9s）。
  if (cache !== undefined && cache.cheap === cheapKey(g)) return cache;
  return graphIndex(g);
}


/** 某节点的可达集合（含自身），同一张图内记忆化。 */
function tewariReach(index, start) {
  const hit = index.reach.get(start);
  if (hit !== undefined) return hit;
  const set = new Set([start]);
  const q = [start];
  while (q.length > 0) {
    const id = q.shift();
    for (const e of index.byFrom.get(id) ?? []) {
      if (e.to && !set.has(e.to)) {
        set.add(e.to);
        q.push(e.to);
      }
    }
  }
  index.reach.set(start, set);
  return set;
}

/**
 * 手割分析（tewari）—— 围棋的复盘方法：把多出的着法拿掉，还原标准定式，看谁亏谁赚。
 *
 * ★ P1（2026-10-30）：加记忆化。`renderLedger` 每次 pre-step 都跑，且会在 6 个降级档位里
 *   重复分析同一批失败边（实测真实最差图 212ms/次，其中 tewari 占 87%；一次渲染 49 次调用
 *   里只有 7 次是必要的）。现在同一张图、同一结构下，每条失败边只算一次，跨调用复用。
 *
 *   语义与逐字段输出**完全不变**：命中缓存时返回同一个对象（调用方只读，不写）。
 */
export function tewariAnalysis(g, edge) {
  _tewariStats.calls += 1;
  if (!edge || edge.result !== "failure") return null;
  const from = edge.from;
  const to = edge.to;
  if (!from || !g.nodes[from]) return null;
  // ★ 2026-10-29：自环边（from === to）不代表任何移动 —— 它不是「走到某个局面」，
  //   谈不上「殊途同归」或「绕路」。历史图里 60.9% 的边是这种（旧版 stateIndex 复用起点导致），
  //   必须在这里挡掉；否则同一步的兄弟命令会互相成为「替代路径」，
  //   dead 判定实测 109/109 全错（把「同一步另一条命令成功了」说成「有工作路径避开它」）。
  if (from === to) return null;

  if (!_tewariOptions.memo) {
    _tewariStats.computes += 1;
    return tewariCompute(g, edge, null);
  }
  const index = graphIndex(g);
  const hit = index.results.get(edge.id);
  if (hit !== undefined) {
    _tewariStats.hits += 1;
    return hit;
  }
  _tewariStats.computes += 1;
  const result = tewariCompute(g, edge, index);
  index.results.set(edge.id, result);
  return result;
}

/**
 * 真正的手割计算。`index === null` 时按旧写法现建临时邻接表（关缓存时走这条，
 * 语义与旧版逐条 `Object.values(g.edges).filter/find` 完全等价）。
 */
function tewariCompute(g, edge, index) {
  const from = edge.from;
  const to = edge.to;
  const idx = index ?? (() => {
    const byFrom = new Map();
    for (const e of Object.values(g.edges)) {
      const list = byFrom.get(e.from);
      if (list) list.push(e);
      else byFrom.set(e.from, [e]);
    }
    return { byFrom, reach: new Map() };
  })();
  const outgoing = (id) => idx.byFrom.get(id) ?? [];
  const reachOf = (start) => (index !== null ? tewariReach(idx, start) : tewariReach(idx, start));

  // 同一起点的成功出边（排除自身；自环成功边不算替代路径 —— 它没有离开起点）
  const alts = outgoing(from).filter(
    (e) => e.id !== edge.id && e.result === "success" && e.to && e.to !== e.from && g.nodes[e.to],
  );

  // ★ 多参照点（v1.0.0）：对**每条**成功出边单独判定，而不是取并集。
  //   同一条失败边相对 e5 可能是 redundant，相对 e7 可能是 novel —— 这正是「看第二个判优、看第三个判劣」。
  const baselines = alts.map((alt) => {
    const reach = reachOf(alt.to);
    const sameEndpoint = Boolean(to && to === alt.to);
    const reachesEndpoint = Boolean(to && reach.has(to));
    return { edgeId: alt.id, sameEndpoint, reachesEndpoint };
  });

  // 汇总（给热清单用）
  const redundantVs = baselines.filter((b) => b.sameEndpoint).map((b) => b.edgeId);
  const longerVs = baselines.filter((b) => !b.sameEndpoint && b.reachesEndpoint).map((b) => b.edgeId);

  // 探新：失败边终点不在任何 baseline 的可达集合里
  // （旧实现把这份 BFS 又完整算了一遍；现在直接并已被记忆化的 reach 集合，等价且只算一次）
  const anyReach = new Set();
  for (const alt of alts) for (const id of reachOf(alt.to)) anyReach.add(id);

  const probes = [];
  if (to && g.nodes[to] && !anyReach.has(to)) {
    probes.push(to);
    const q2 = [to];
    const seen2 = new Set([to]);
    while (q2.length > 0 && probes.length < 8) {
      const id = q2.shift();
      for (const e of outgoing(id)) {
        if (!e.to || !g.nodes[e.to]) continue;
        if (anyReach.has(e.to) || seen2.has(e.to)) continue;
        seen2.add(e.to);
        probes.push(e.to);
        q2.push(e.to);
        if (probes.length >= 8) break;
      }
    }
  }

  const samePosition = redundantVs.length > 0;
  let vsBaseline = "unknown";
  if (samePosition) vsBaseline = "same";
  else if (longerVs.length > 0) vsBaseline = "longer";

  return {
    kind: samePosition ? "same_position" : "different",
    samePosition,
    probes,
    vsBaseline,
    // ★ 多参照点明细：每条成功路径一个结论
    baselines,
    redundantVs,
    longerVs,
    alternatives: alts.length,
    note: samePosition
      ? `殊途同归：与 ${redundantVs.join(",")} 到达同一局面`
      : probes.length > 0
        ? `探出 ${probes.length} 处标准定式没走过的节点`
        : longerVs.length > 0
          ? `标准定式 ${longerVs.join(",")} 也能到达，但这一步绕了路`
          : "与标准定式不同型，且未探出新节点",
  };
}

/**
 * 失败三态（v1.1.1）—— 两个子代理 A/B 实验的反馈：
 *   1. 资源类错误（EACCES/ENOENT/timeout）→ blocked，带 revisitIf（什么条件变了可以再试）
 *   2. 有证据的「同起点有成功路径且不经过它」→ dead
 *   3. 其余 → failed（可重试性未知）
 *
 * 关键：**先判 blocked 再判 dead** —— 权限不足是环境性阻塞，不是本质无解；
 * 把 EACCES 写成 dead 会让「拿到权限后本来能走的路」被永久关掉。
 */
export function failureClass(edge, tewari) {
  const text = `${edge?.errorSnippet ?? ""} ${edge?.verify?.summary ?? ""}`;

  // 1) 资源类 → blocked（环境性，不是本质无解）
  if (/(EACCES|EPERM|permission denied|权限不足|access denied)/i.test(text)) {
    return { kind: "blocked", reason: "permission", revisitIf: "permission changes" };
  }
  if (/(ENOENT|not found|no such file|不存在)/i.test(text)) {
    return { kind: "blocked", reason: "missing-resource", revisitIf: "resource appears" };
  }
  if (/(ETIMEDOUT|timeout|超时|timed out)/i.test(text)) {
    return { kind: "blocked", reason: "timeout", revisitIf: "network/service recovers" };
  }
  if (/(ECONNREFUSED|connection refused|连接被拒)/i.test(text)) {
    return { kind: "blocked", reason: "unreachable", revisitIf: "service up" };
  }

  // 2) 有证据的 dead：同起点有成功路径，失败**有终点**且终点不在任何成功路径上。
  //    to 为 null（没走到任何节点）不算证据 —— 只说明试过没成，不能证明「有替代」。
  //    ★ 2026-10-29：`to !== from` 必查 —— 自环边没有离开起点，不存在「绕开它的路径」
  //      （旧版漏了这一条，实测 109/109 条 dead 全是同一步兄弟命令的伪影）。
  if (
    tewari &&
    tewari.alternatives > 0 &&
    edge?.to &&
    edge.to !== edge.from &&
    tewari.probes?.length === 0 &&
    tewari.vsBaseline !== "longer"
  ) {
    return { kind: "dead", reason: "a-working-path-avoids-it", revisitIf: "working path fails" };
  }

  // 3) 其余 → failed（可重试性未知）
  return { kind: "failed", reason: "retryability unknown" };
}

/** 单节点 md（三层文件树：index / nodes / raw 的第二层） */
export function renderNodeMd(g, nodeId) {
  const n = g.nodes[nodeId];
  if (!n) return "";
  const cut = (x, k) => String(x ?? "").slice(0, k);
  const lines = [`# ${nodeId} · ${n.kind.toUpperCase()}  seq=${n.seq}`, ""];
  if (n.kind === "user") {
    lines.push("## 原话", "", ...String(n.text ?? "").split("\n").map((l) => `> ${l}`), "");
    if (n.constraints?.length) lines.push("## 约束", "", ...n.constraints.map((c) => `- ${c}`), "");
  } else {
    // 缺陷 2：goal 常常为空（200 节点只有 7 个有）——用入边的 intent/action 兜底
    if (n.goal) {
      lines.push("## 评语（LLM 当时的目标）", "", n.goal, "");
    } else if (n.via && g.edges[n.via]) {
      const via = g.edges[n.via];
      const text = via.intent || via.action;
      if (text) lines.push(`## 评语（来自入边 ${n.via}，非 LLM 原话）`, "", text, "");
    }
    lines.push("## 状态", "", `- worldHash: \`${cut(n.worldHash, 12)}\``, `- constraintHash: \`${cut(n.constraintHash, 12)}\``, "");
  }
  // ★ P2：索引只取一次（renderNodeMd 会被逐节点调用；每个节点再各取两次会把 O(1) 快路径走成 2N 次）
  const idx = renderIndex(g);
  const ins = idx.byTo.get(nodeId) ?? [];
  lines.push("## 入边", "");
  if (ins.length === 0) lines.push("（无）");
  else for (const e of ins) lines.push(`- ${e.id} ← ${e.from}: ${cut(e.intent || e.action, 80)}${e.result ? ` [${e.result}]` : ""}`);
  lines.push("");
  const outs = idx.byFrom.get(nodeId) ?? [];
  lines.push("## 出边", "");
  if (outs.length === 0) lines.push("（无）");
  else for (const e of outs) lines.push(`- ${e.id} → ${e.to ?? "(未结算)"}: ${cut(e.intent || e.action, 80)}${e.result ? ` [${e.result}]` : ""}${e.result === "failure" ? ` [verify:${e.verify?.kind ?? "none"}]` : ""}${e.errorSnippet ? ` — ${cut(e.errorSnippet, 400)}` : ""}`);
  lines.push("");
  lines.push("## 原始记录", "", "（raw/ 已砍掉：节点数据在 graph.json，见 docs/CHANGELOG v1.2.4）", "");
  return lines.join("\n");
}

/** 索引 md（三层文件树的第一层，替代整篇 graph.md） */
export function renderIndexMd(g) {
  const cut = (x, k) => String(x ?? "").slice(0, k);

  // 计算每个节点的深度（从**入度为 0 的节点**出发的最短路径；转置边不重复入队）
  // 用入度 0 而不是 rootUserNodeIds：后者每个 user 消息都是一个"根"，会导致所有节点深度都是 0
  //
  // ★ P2（2026-10-30）：BFS 与节点出边都走结构索引（byFrom/byTo），不再每个节点/每轮都
  //   `Object.values(g.edges)` 全表扫 —— 旧写法是 O(N×E)：5000 边实测 3.6s。
  const idx = renderIndex(g);
  const depth = new Map();
  const roots = Object.keys(g.nodes).filter((id) => !idx.byTo.has(id));
  const queue = roots.map((id) => [id, 0]);
  while (queue.length > 0) {
    const [id, d] = queue.shift();
    if (depth.has(id)) continue;
    depth.set(id, d);
    for (const e of idx.byFrom.get(id) ?? []) {
      if (e.to && !depth.has(e.to)) queue.push([e.to, d + 1]);
    }
  }

  const lines = [
    `# 棋谱 ${g.sessionId}`,
    "",
    `> 节点 ${Object.keys(g.nodes).length} · 边 ${Object.keys(g.edges).length} · fold ${g.foldCount} 次 · updated ${new Date(g.updatedAt).toISOString()}`,
    "",
    "## 落子顺序（缩进 = 深度；每个节点只出现一次）",
    "",
  ];
  for (const id of g.order) {
    const n = g.nodes[id];
    if (!n) continue;
    const d = depth.get(id) ?? 0;
    const indent = "  ".repeat(Math.min(d, 12)); // 深度封顶 12 级，防路径爆炸
    const label = n.kind === "user" ? "USER" : "STATE";
    const title = n.kind === "user" ? cut(n.text, 40) : n.goal ? cut(n.goal, 40) : "(无目标)";
    lines.push(`${indent}- [${id}](./nodes/${id}.md) ${label} seq=${n.seq} ${title}`);
    const outs = idx.byFrom.get(id) ?? [];
    for (const e of outs) {
      const mark = e.result === "success" ? "✓" : e.result === "failure" ? "✗" : "?";
      lines.push(`${indent}  - ${e.id} ${mark} ${cut(e.intent || e.action, 30)}${e.result === "failure" && e.verify?.kind === "text" ? " [text:?]" : ""}`);
    }
  }
  // 失败边全表：index 的缩进树每个节点只出现一次，跨边/置换边不在树里。
  // 模型要枚举**全部**失败边时用这一段（子代理实测：只靠缩进树只能看到 190/404 条边）。
  lines.push("", "## 失败边全表（含跨边 / 置换边）", "");
  let failCount = 0;
  for (const e of Object.values(g.edges)) {
    if (e.result !== "failure") continue;
    failCount += 1;
    const from = e.from ?? "?";
    const to = e.to ?? "(未结算)";
    lines.push(
      `- ${e.id} ${from} → ${to}: ${cut(e.intent || e.action, 60)} — ${cut(e.errorSnippet || e.verify?.summary || "(无原因)", 160)} [verify:${e.verify?.kind ?? "none"}]${e.verify?.kind === "text" ? " [text:?]" : ""}`,
    );
  }
  if (failCount === 0) lines.push("（无）");
  return lines.join("\n");
}
/* ─────────────── P3（2026-10-30）：增量落盘 ───────────────
 *
 * 背景（实测）：一次 flush 写 graph.json(0.5–0.6MB) + index.md(13–92KB)，
 * 而一步真正新增只有 ~762B ⇒ 写放大 ×800–975；fold 后还要全量重写 361–415 个 nodes/*.md（429–836ms）。
 *
 * 设计：
 *   · **dirty 跟踪**（本文件的 mutator 里打点，WeakMap 存，不进 graph JSON 形状）；
 *   · **delta 帧**：每帧只写本次变更的节点/边（绝对 upsert）+ 标量 + order 追加/删除；
 *   · **generation 保护**：帧头记录它写在其上的基线内容哈希；基线一旦重写（压缩），
 *     旧帧因哈希不匹配被整体忽略 ⇒「先写基线 rename、后清 delta」在任意崩溃点都安全；
 *   · **尾部坏帧**：加载时遇到 JSON 坏/校验不符的行就地停止（半写帧不会污染图）。
 */

const DIRTY = new WeakMap();

function dirtyOf(g) {
  let d = DIRTY.get(g);
  if (d === undefined) {
    d = { nodes: new Set(), edges: new Set(), delNodes: new Set(), delEdges: new Set(), orderAppend: [], orderDrop: [] };
    DIRTY.set(g, d);
  }
  return d;
}

/** 标记一个节点被写（add / merge 的目标 / 直接改字段）。 */
export function markNodeDirty(g, id) {
  if (id) dirtyOf(g).nodes.add(id);
}
/** 标记一条边被写。 */
export function markEdgeDirty(g, id) {
  if (id) dirtyOf(g).edges.add(id);
}
/**
 * 标记节点被删（order 里也要去掉）。
 */
export function markNodeDeleted(g, id) {
  if (!id) return;
  const d = dirtyOf(g);
  d.delNodes.add(id);
  d.nodes.delete(id);
  d.orderDrop.push(id);
  // ★ C148（复审 P1-4）：**必须同时从 orderAppend 里摘掉** —— `applyDelta` 是先按 `orderDrop` 删、
  //   再按 `orderAppend` 追加。同一个 id 两边都在时，回放会把**已删节点推回 order** ⇒ 幽灵节点。
  //   C146 只在 `applyDirtySnapshot` 里过滤，主路径（创建即删）仍会漏。
  const at = d.orderAppend.lastIndexOf(id);
  if (at >= 0) d.orderAppend.splice(at, 1);
}

/**
 * ★ C113 / C142：从快照恢复图。**必须处理 dirty**，而且不能简单清空。
 *
 * 两件事要同时成立：
 *   ① 失败尝试期间的 dirty（`delNodes` / `orderDrop` …）**必须丢弃** ——
 *      否则下一次非 full 落盘会把它写进 `delta.jsonl`，`load` 回放时把已恢复的节点再删一遍（C113）。
 *   ② 快照时刻**本来就还没落盘**的 dirty **必须保留** ——
 *      快照是在 `compactIfNeeded` 入口拍的，此时刚进 keeper 的用户节点还在 pending
 *      （flush 是 1.2s debounce）。清空它 = 这个节点永远不落盘，但 `index.md` 里却有它
 *      ⇒ 重启后节点凭空消失（C142 修的 P0）。
 *
 * 所以语义是：**图 + dirty 一起回到快照那一刻**。调用方应把 `snapshotDirty` 传进来；不传则按
 * 「快照是干净的」处理（仅旧调用方兼容）。
 *
 * ── ★ C640：回滚**不许跨过「已成功落盘」的边界**（数据一致性，不是显示问题）─────────
 *
 * 反例链（真机 session-example 实测，n3780 就是这么没的）：
 *   ① `compactIfNeeded` 入口拍快照；
 *   ② fold 的 `await compactRegion(...)` 期间 keeper 照常落账，**1.2s debounce 的 flush 真的写了** ——
 *      这些节点在快照之后创建，所以**快照里没有它们**，但它们是磁盘上的真实记录（dirty 已被清空）；
 *   ③ fold 失败 / 折不动 ⇒ 本函数把图**整体**换回快照 ⇒ 那些节点从内存消失，而 dirty 只回填
 *      「快照时刻的 dirty」⇒ 再没有任何路径会把它们写出来；
 *   ④ 回滚后 engine 立刻 `#flush({tree:true})`；只要满足 `full || deltaBytes > compactLimit`，
 *      `kifu-persist.flush()` 就会**重写基线 + 清空 delta** ⇒ 连 delta 层也没了。
 *   图上没有、delta 也没有 ⇒ **记录永久丢失**；而引用它的边（回滚后新写的）留在 delta 里
 *   ⇒ 全库审计里那条「from 节点不存在」，派生视图 `nodes/n3780.md` 还在。
 *   注意 ④ 只是**最早**的一次机会：就算这次没跨阈值（delta 完好），下一次 `agent/status idle` 的
 *   `#flush({full:true})` 照样重写基线并清空 delta ⇒ 同样丢。所以修复必须落在**回滚这一步**。
 *
 * 为什么选「保留 + 重新标脏」（方案 A 的完整形态），而不是「回滚路径上不重写基线」（方案 B）：
 *   · B 只把丢失**推迟一步**（上段最后一句），而且会让内存与磁盘长期分叉（内存说没有、
 *     重放说有）；它还要给 `flush` 加一个「这次是回滚」的参数穿过 60+ 个调用点 —— 改动更大。
 *   · A 的**字面**形态（只把 id 重新标 dirty）是**空操作**：`deltaFromDirty()` 会跳过不在
 *     `g.nodes` 里的 id，回滚已经把内容删了 ⇒ 那一帧什么都写不出来（`rollback-persist.test.mjs`
 *     的 C640-4 把这个死路钉住了）。所以 A 必须连**内容**一起保留，否则等于没修。
 *
 * 实现口径（四条，缺一条就会修出更糟的东西）：
 *   ① 只保留「快照之后的 + **已落盘**的」：判据是「在回滚前的图里、但不在快照里、且**不在回滚前的
 *      dirty 里**」。dirty 只在落盘成功后才被清（`clearDirty` 只有 flush 成功与回滚两个调用点），
 *      所以「不在 dirty」= 它已经写进基线或 delta 了；
 *   ② 边必须**两端都在回滚后的图里**才保留 —— 否则我们就是在亲手**造一条悬空边**，比丢记录更糟；
 *   ③ `nextNode` / `nextEdge` 只增不减：回滚若把 id 计数器退回去，后来的新节点会**复用已落盘记录的
 *      id**（真机正是 n3780 缺失、n3781 却存在 —— 同一批 id 被两次分配）。
 *   ④ 只**多写一帧** delta，绝不删任何已落盘的东西 —— 宁可重复写，也不许让落盘的东西消失。
 *
 * stateIndex 不在这里补：它是**派生数据**，`fromJSON()` 每次加载都按 `order` 重建。
 */
export function restoreFromSnapshot(g, snapshot, snapshotDirty = null) {
  // 回滚前的 dirty = 「快照之后创建、但还没落盘」的那一批 —— 判据①的另一半
  const beforeDirty = peekDirty(g);
  // 只解析一次（真机图 3.6MB，解析两遍是白烧 30ms）
  const parsed = fromJSON(snapshot);
  // 先把引用抓出来：下面 `Object.assign` 会把 `g.nodes` / `g.edges` 换成快照的表
  const kept = rollbackFloor(g, parsed, beforeDirty);

  Object.assign(g, parsed);
  clearDirty(g);
  if (snapshotDirty) applyDirtySnapshot(g, snapshotDirty);
  // ★ 必须放在 applyDirtySnapshot 之后：这些标记不许被 dirty 快照的「回填」覆盖掉
  keepPersisted(g, kept);
  return g;
}

/**
 * ★ C640：挑出「快照之后**已经成功落盘**」的节点 / 边（只取引用，不复制）。
 *
 * 判据（两句，都不需要问落盘层）：
 *   · 在**当前图**里、但**快照图**里没有 ⇒ 它是快照之后才出现的；
 *   · **回滚前的 dirty 里没有**它 ⇒ 它已经落盘了（dirty 只在落盘成功后才被清空）。
 * 从没被标脏的东西不可能出现在图里：所有 mutator 都会顺手 `markNodeDirty` / `markEdgeDirty`。
 *
 * @returns {{nodes: Array<{id:string,node:any}>, edges: Array<{id:string,edge:any}>}} 按 id 数字序（= 创建序）
 */
function rollbackFloor(g, snapshotGraph, beforeDirty) {
  const pendingNodes = new Set(beforeDirty?.nodes ?? []);
  const pendingEdges = new Set(beforeDirty?.edges ?? []);
  const num = (id) => {
    const n = Number(String(id).slice(1));
    return Number.isFinite(n) ? n : 0;
  };
  const nodes = [];
  for (const [id, node] of Object.entries(g.nodes ?? {})) {
    if (!node) continue;
    if (snapshotGraph.nodes?.[id] !== undefined) continue; // 快照里有 ⇒ 回滚会带回来，不用管
    if (pendingNodes.has(id)) continue; // 还没落盘 ⇒ 丢掉才是回滚的本意
    nodes.push({ id, node });
  }
  nodes.sort((a, b) => num(a.id) - num(b.id));
  const edges = [];
  for (const [id, edge] of Object.entries(g.edges ?? {})) {
    if (!edge) continue;
    if (snapshotGraph.edges?.[id] !== undefined) continue;
    if (pendingEdges.has(id)) continue;
    edges.push({ id, edge });
  }
  edges.sort((a, b) => num(a.id) - num(b.id));
  return { nodes, edges };
}

/**
 * ★ C640：把「已落盘」的那批放回图里**并重新标脏**，让下一次落盘把它们再写一遍。
 *
 * 语义上这不是「恢复」，而是「拒绝回滚一个已经发生的事实」：磁盘上已经有了，内存就不能假装没有。
 * 重复写一帧 delta 的代价只是一次 upsert；丢掉它的代价是一条永久悬空边 + 一个再也读不到的局面。
 */
function keepPersisted(g, kept) {
  if (kept.nodes.length === 0 && kept.edges.length === 0) return g;
  const orderSet = new Set(g.order ?? []);
  for (const { id, node } of kept.nodes) {
    g.nodes[id] = node;
    // order 是「创建顺序」：这些是快照之后创建的，追加到尾部才是对的顺序
    if (!orderSet.has(id)) {
      g.order.push(id);
      orderSet.add(id);
      markOrderAppend(g, id);
    }
    markNodeDirty(g, id);
    // ★ id 计数器只增不减（见上面的 ③）：否则后来的节点会复用这条已落盘记录的 id
    const n = Number(String(id).slice(1));
    if (Number.isFinite(n) && n >= Number(g.nextNode ?? 1)) g.nextNode = n + 1;
  }
  for (const { id, edge } of kept.edges) {
    // ★ 端点必须都在**回滚后的图**里（快照 ∪ 已保留）；缺一个就不保留 —— 不许自己造悬空边
    if (edge.from && g.nodes?.[edge.from] === undefined) continue;
    if (edge.to && g.nodes?.[edge.to] === undefined) continue;
    g.edges[id] = edge;
    markEdgeDirty(g, id);
    const n = Number(String(id).slice(1));
    if (Number.isFinite(n) && n >= Number(g.nextEdge ?? 1)) g.nextEdge = n + 1;
  }
  g.updatedAt = Date.now();
  bumpRev(g);
  return g;
}

/**
 * ★ C142：把一份 `peekDirty()` 快照回填到图上（用于回滚后恢复「快照时刻仍未落盘」的变更）。
 * 只读写 dirty 集，不动图内容。
 */
export function applyDirtySnapshot(g, snapshot) {
  if (!snapshot || typeof snapshot !== "object") return g;
  const d = dirtyOf(g);
  for (const id of snapshot.nodes ?? []) d.nodes.add(id);
  for (const id of snapshot.edges ?? []) d.edges.add(id);
  for (const id of snapshot.delNodes ?? []) d.delNodes.add(id);
  for (const id of snapshot.delEdges ?? []) d.delEdges.add(id);
  // ★ C146：「创建后又删除」的节点不能进 orderAppend —— `applyDelta` 先删后追加，
  //   会把已删节点**重新推回 order**（幽灵节点）。所以在源头按 delNodes 过滤。
  const deleted = new Set(snapshot.delNodes ?? []);
  for (const id of snapshot.orderAppend ?? []) if (!deleted.has(id)) d.orderAppend.push(id);
  for (const id of snapshot.orderDrop ?? []) d.orderDrop.push(id);
  return g;
}

/** 标记 order 新增（节点创建时调用）。 */
export function markOrderAppend(g, id) {
  if (id) dirtyOf(g).orderAppend.push(id);
}

/** 只读：当前 dirty 集（写盘成功后再 clearDirty）。 */
export function peekDirty(g) {
  const d = dirtyOf(g);
  return {
    nodes: [...d.nodes],
    edges: [...d.edges],
    delNodes: [...d.delNodes],
    delEdges: [...d.delEdges],
    orderAppend: [...d.orderAppend],
    orderDrop: [...d.orderDrop],
    empty:
      d.nodes.size === 0 && d.edges.size === 0 && d.delNodes.size === 0 && d.delEdges.size === 0 && d.orderAppend.length === 0 && d.orderDrop.length === 0,
  };
}

/** 写盘成功后清空 dirty（失败时不能清 —— 否则丢一次变更）。 */
export function clearDirty(g) {
  const d = dirtyOf(g);
  d.nodes.clear();
  d.edges.clear();
  d.delNodes.clear();
  d.delEdges.clear();
  d.orderAppend.length = 0;
  d.orderDrop.length = 0;
}

/** 从 dirty 集生成一帧增量（只放本帧真的要持久化的字段，不加新 schema）。 */
export function deltaFromDirty(g, dirty = peekDirty(g)) {
  const nodes = {};
  for (const id of dirty.nodes) if (g.nodes[id]) nodes[id] = g.nodes[id];
  const edges = {};
  for (const id of dirty.edges) if (g.edges[id]) edges[id] = g.edges[id];
  return {
    v: 1,
    nodes,
    edges,
    delNodes: dirty.delNodes ?? [],
    delEdges: dirty.delEdges ?? [],
    orderAppend: dirty.orderAppend ?? [],
    orderDrop: dirty.orderDrop ?? [],
    scalars: {
      updatedAt: g.updatedAt,
      nextNode: g.nextNode,
      nextEdge: g.nextEdge,
      rootUserNodeIds: g.rootUserNodeIds,
      foldCount: g.foldCount,
      lastFoldTotalTokens: g.lastFoldTotalTokens,
      checkpointSeq: g.checkpointSeq,
      lastFoldUsage: g.lastFoldUsage ?? null,
      foldMarks: g.foldMarks ?? [],
      ...(normalizeHistoryPending(g.historyPending) !== null
        ? { historyPending: normalizeHistoryPending(g.historyPending) }
        : {}),
      ...(normalizeHistoryBoundary(g.historyBoundary) !== null
        ? { historyBoundary: normalizeHistoryBoundary(g.historyBoundary) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(g, "historyHandoffs")
        ? { historyHandoffs: normalizeHistoryHandoffs(g.historyHandoffs) }
        : {}),
    },
  };
}

/**
 * 把一帧增量应用到图上（幂等：upsert 是绝对覆盖；order 追加前查重）。
 * 应用后 stateIndex 按 fromJSON 的同一规则重建 —— 它是派生数据，不进 delta。
 */
export function applyDelta(g, delta, { heal = false } = {}) {
  if (!delta || delta.v !== 1) throw new Error(`graph: unsupported delta version ${delta?.v}`);
  for (const [id, node] of Object.entries(delta.nodes ?? {})) g.nodes[id] = node;
  for (const [id, edge] of Object.entries(delta.edges ?? {})) g.edges[id] = edge;
  for (const id of delta.delNodes ?? []) delete g.nodes[id];
  for (const id of delta.delEdges ?? []) delete g.edges[id];
  const s = delta.scalars ?? {};
  for (const k of ["updatedAt", "nextNode", "nextEdge", "rootUserNodeIds", "foldCount", "lastFoldTotalTokens", "checkpointSeq"]) {
    if (s[k] !== undefined) g[k] = s[k];
  }
  if (s.lastFoldUsage !== undefined) g.lastFoldUsage = s.lastFoldUsage;
  if (Array.isArray(s.foldMarks)) g.foldMarks = s.foldMarks;
  if (Object.prototype.hasOwnProperty.call(s, "historyPending")) {
    if (s.historyPending === null) delete g.historyPending;
    else {
      const pending = normalizeHistoryPending(s.historyPending);
      if (pending !== null) g.historyPending = pending;
      // 缺失/非法类型保留旧值，不抛错，也不调用不可信对象的转换钩子。
    }
  }
  if (Object.prototype.hasOwnProperty.call(s, "historyBoundary")) {
    if (s.historyBoundary === null) delete g.historyBoundary;
    else {
      const boundary = normalizeHistoryBoundary(s.historyBoundary);
      if (boundary !== null) g.historyBoundary = boundary;
    }
  }
  if (Object.prototype.hasOwnProperty.call(s, "historyHandoffs")) {
    const handoffs = normalizeHistoryHandoffs(s.historyHandoffs);
    if (handoffs.length > 0) g.historyHandoffs = handoffs;
    else delete g.historyHandoffs;
  }
  for (const id of delta.orderDrop ?? []) {
    const at = g.order.indexOf(id);
    if (at >= 0) g.order.splice(at, 1);
  }
  if ((delta.orderAppend ?? []).length > 0) {
    const seen = new Set(g.order);
    for (const id of delta.orderAppend) {
      if (!seen.has(id)) {
        g.order.push(id);
        seen.add(id);
      }
    }
  }
  // ★ C526：**删节点会留下悬空边**（真机 session-example：delta 删了 n4559，而 e4633 留在 base 里
  //   ⇒ C140 报「from 节点不存在」）。这里在应用增量后扫一遍：端点没了的边**补桩节点**，
  //   边本身保留 —— 它记着"当时做过什么"，不该因为一次收拢就消失。
  const stubs = [];
  if (heal) for (const edge of Object.values(g.edges ?? {})) {
    for (const side of ["from", "to"]) {
      const nodeId = edge?.[side];
      if (typeof nodeId !== "string" || nodeId === "") continue;
      if (g.nodes[nodeId] !== undefined) continue;
      g.nodes[nodeId] = {
        id: nodeId,
        seq: Number(edge?.evidence?.start) || null,
        kind: "agent",
        text: `（节点缺失，已补桩：边 ${edge?.id ?? "?"} 引用）`,
        stub: true,
        stubFromEdge: edge?.id ?? null,
        ts: Date.now(),
      };
      if (Array.isArray(g.order) && !g.order.includes(nodeId)) g.order.push(nodeId);
      stubs.push(nodeId);
    }
  }
  if (stubs.length > 0) g.repairedStubs = [...new Set([...(g.repairedStubs ?? []), ...stubs])];
  rebuildStateIndex(g);
  bumpRev(g);
  // 结构变了 ⇒ 索引缓存必须作废（直接删挂载的 Symbol，下次渲染重建）
  try {
    delete g[TEWARI_CACHE];
  } catch {
    /* ignore */
  }
  return g;
}

/** stateIndex 重建（与 fromJSON 里的规则逐字一致：按时序、只收非 pending 的 agent）。 */
export function rebuildStateIndex(g) {
  const rebuilt = {};
  for (const id of g.order ?? []) {
    const n = g.nodes?.[id];
    if (!n || n.kind !== "agent") continue;
    if (n.worldHash === "pending" || n.constraintHash === "pending") continue;
    const key = `${n.worldHash}/${n.constraintHash}`;
    if (rebuilt[key] === undefined) rebuilt[key] = id;
  }
  g.stateIndex = rebuilt;
  return g;
}

/* ── 帧的编码/解码：`<baseHash16> <checksum31> <json>` 一行一帧 ── */

/** 便宜校验（不是密码学哈希；只用来挡住「半写/坏帧」）。 */
export function checksum31(text) {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

/** 编码一帧：baseHash 是它写在其上的 graph.json 内容哈希（十六进制前 16 位）。 */
export function encodeDeltaFrame(baseHash, delta) {
  const body = JSON.stringify(delta);
  return `${baseHash}\t${checksum31(body)}\t${body}\n`;
}

/**
 * 解码 delta 文件内容：只接受 baseHash 与当前基线一致、且校验通过的帧；遇到坏帧就地停止。
 * @returns {{frames: object[], badTail: boolean, staleBase: boolean}}
 */
export function decodeDeltaFrames(text, baseHash) {
  const frames = [];
  let badTail = false;
  let staleBase = false;
  for (const line of String(text ?? "").split("\n")) {
    if (line.length === 0) continue;
    const p1 = line.indexOf("\t");
    const p2 = p1 < 0 ? -1 : line.indexOf("\t", p1 + 1);
    if (p1 < 0 || p2 < 0) {
      badTail = true;
      break;
    }
    const frameBase = line.slice(0, p1);
    if (frameBase !== baseHash) {
      // 只有**结构完整且校验/JSON 都合法**的异基线帧才是「基线已重写留下的旧帧」；
      // 半写/乱码尾部恰好带不同前缀时必须判 badTail（截断并报历史不完整），不能当旧帧静默吞掉。
      const staleSum = Number(line.slice(p1 + 1, p2));
      const staleBody = line.slice(p2 + 1);
      let completeStaleFrame = Number.isFinite(staleSum) && checksum31(staleBody) === staleSum;
      if (completeStaleFrame) {
        try { JSON.parse(staleBody); } catch { completeStaleFrame = false; }
      }
      if (!completeStaleFrame) {
        badTail = true;
        break;
      }
      staleBase = true;
      break;
    }
    const sum = Number(line.slice(p1 + 1, p2));
    const body = line.slice(p2 + 1);
    if (!Number.isFinite(sum) || checksum31(body) !== sum) {
      badTail = true;
      break;
    }
    try {
      frames.push(JSON.parse(body));
    } catch {
      badTail = true;
      break;
    }
  }
  return { frames, badTail, staleBase };
}

/* ── index.md 增量追加（fold / 首次写全量；其余每次只追加新内容） ── */

/**
 * 生成 index.md 的追加段：只写本帧新增/变化的节点行、边行与失败原因。
 * 追加段自描述（`## 增量 · <iso> · +N 节点 / +M 边`），fold 时由全量重建覆盖掉。
 */
export function renderIndexAppend(g, dirty = peekDirty(g), label = "") {
  const cut = (x, k) => String(x ?? "").slice(0, k);
  const lines = [];
  const nodeIds = [...(dirty.nodes ?? [])].filter((id) => g.nodes[id]);
  const edgeIds = [...(dirty.edges ?? [])].filter((id) => g.edges[id]);
  const delNodes = dirty.delNodes ?? [];
  if (nodeIds.length === 0 && edgeIds.length === 0 && delNodes.length === 0) return "";
  lines.push("");
  lines.push(
    `## 增量 · ${new Date(g.updatedAt ?? Date.now()).toISOString()}${label ? ` · ${label}` : ""} · +${nodeIds.length} 节点 / +${edgeIds.length} 边${delNodes.length ? ` / −${delNodes.length} 节点` : ""}`,
  );
  for (const id of nodeIds) {
    const n = g.nodes[id];
    const kind = n.kind === "user" ? "USER" : "STATE";
    const title = n.kind === "user" ? cut(n.text, 40) : n.goal ? cut(n.goal, 40) : "(无目标)";
    lines.push(`- [${id}](./nodes/${id}.md) ${kind} seq=${n.seq} ${title}`);
    for (const e of renderIndexEdgesOf(g, id)) {
      const mark = e.result === "success" ? "✓" : e.result === "failure" ? "✗" : "?";
      lines.push(`  - ${e.id} ${mark} ${cut(e.intent || e.action, 30)}${e.result === "failure" && e.verify?.kind === "text" ? " [text:?]" : ""}`);
    }
  }
  for (const id of edgeIds) {
    const e = g.edges[id];
    if (!e) continue;
    const mark = e.result === "success" ? "✓" : e.result === "failure" ? "✗" : "?";
    lines.push(
      `- ${e.id} ${mark} ${e.from} → ${e.to ?? "(未结算)"}: ${cut(e.intent || e.action, 40)}${e.result === "failure" ? ` — ${cut(e.errorSnippet || e.verify?.summary || "(无原因)", 120)}` : ""}`,
    );
  }
  for (const id of delNodes) lines.push(`- ${id} （已合并，见置换节点）`);
  return lines.join("\n");
}

/** 便捷：某节点的出边（走结构索引，避免增量渲染再退回 O(N×E)）。 */
function renderIndexEdgesOf(g, id) {
  let idx = null;
  try {
    idx = g[TEWARI_CACHE] && g[TEWARI_CACHE].cheap === cheapKey(g) ? g[TEWARI_CACHE] : graphIndex(g);
  } catch {
    idx = null;
  }
  return idx ? idx.byFrom.get(id) ?? [] : Object.values(g.edges).filter((e) => e.from === id);
}