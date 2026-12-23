/**
 * keeper.mjs —— R03 事件→图（A3-1e，2026-10-30 从 src/keeper.mjs + src/extract.mjs 合并）
 *
 * 为什么合并：extract.mjs 只有 keeper 一个消费者（A1 §3.2 / 契约 R03 的「extract 并入本房间」）。
 * 本文件 = extract 的全部函数（stripIntentPrefix/intentFromAssistantText/actionSummary/
 * touchedPaths/writtenPathsFromResult）+ keeper 的全部函数（messageText/isCheckpointMessage/
 * isOwnMessage/isHumanMessage/injectionKind/observeEvent）。**零逻辑改动**。
 *
 * 旧路径 src/keeper.mjs 与 src/extract.mjs 都保留一行门面，全部旧 import 仍可用。
 */

import { addUserNode, addEdge, addAgentNode, settleEdge, extractConstraints, norm, sha, markEdgeDirty } from "./kifu-model.mjs";
import { classify, toolClass } from "./verify.mjs";
// ★ AX-04（2026-11-07）：成功工具结果的**短值**落边（K-2 已证实的退化，见 tool-value-facts.mjs 头注释）。
//   依赖面新增 R03 → AX-02 房间；`test/rooms.test.mjs` 的 keeper.allowed 需同步登记
//   `./tool-value-facts.mjs`，否则 C3 方向门禁会红（本任务可写路径不含该文件，见 REPORT「未验项」）。
// ★ AX-21（2026-11-08）：**「结果算不算可信」的判据搬去 AX-02 房间**（`resultKindForValueFacts`）——
//   原先本文件有一份私有实现，而离线路径（offline-fold）漏了 GitHub 读形映射，两条路径因此分叉
//   （K-2 S2-Q3 的 id/private 在离线路径一条都抽不出来）。现在两边 import 同一对纯函数。
import { extractValueFacts, resultKindForValueFacts } from "./tool-value-facts.mjs";

/**
 * extract.mjs —— 从会话事件里抽取「意图 / 动作 / 约束」
 *
 * 全部是启发式，但必须**确定性**：同样的输入永远同样的输出，
 * 否则图不可复现、单测没法写。
 */

const INTENT_HINT_RE = /我要|我想|我将|接下来|下一步|先|然后|我会|准备|计划|先把|改成|let me|I'll|I will|next|first/i;

/**
 * 去掉「计划：」「我打算」「接下来我要」这类引导语 —— 它们不携带信息，
 * 却会让热上下文里的每一行都以同样的词开头（实测：8 条死路全以「计划：」开头，
 * 模型续跑时反而抓不到关键词）。
 */
const INTENT_PREFIX_RE = /^(?:计划[:：]|我打算|我将|我要|我会|接下来我?要?|下一步我?要?|然后我?要?|先|现在)\s*/;

export function stripIntentPrefix(text) {
  return norm(text).replace(INTENT_PREFIX_RE, "").trim();
}

/**
 * 从 assistant 的文本里取「预想道路」：一句意图级的话，不含实现细节。
 * 优先取最后一段里第一句像计划的话；取不到就用首句；都没有就空。
 */
export function intentFromAssistantText(text, limit = 200) {
  const body = norm(text);
  if (!body) return "";
  const sentences = body
    .split(/(?<=[。！？.!?；;\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6 && s.length <= 400);
  if (sentences.length === 0) return body.slice(0, limit);
  const hinted = sentences.filter((s) => INTENT_HINT_RE.test(s));
  const pick = hinted.length > 0 ? hinted[hinted.length - 1] : sentences[0];
  return stripIntentPrefix(pick).slice(0, limit);
}

/** 动作摘要：工具名 + 最关键参数（路径/命令/查询），≤240 字。 */
export function actionSummary(tool, args) {
  const name = String(tool ?? "?");
  const a = args && typeof args === "object" ? args : {};
  const parts = [];
  const push = (key) => {
    if (a[key] !== undefined && a[key] !== null && String(a[key]).length > 0) {
      parts.push(`${key}=${String(a[key]).replace(/\s+/g, " ")}`);
    }
  };
  // 不同工具的「关键参数」不同；按优先级取前两个，避免把整个 schema 抄进来
  const priority = ["file_path", "path", "command", "cmd", "pattern", "query", "url", "prompt", "description", "content"];
  for (const key of priority) {
    if (parts.length >= 2) break;
    push(key);
  }
  if (parts.length === 0) {
    const keys = Object.keys(a).slice(0, 2);
    for (const key of keys) push(key);
  }
  const body = parts.join(" ").slice(0, 200);
  return body ? `${name}(${body})` : name;
}

/** 键序无关的稳定 JSON —— 递归排序对象键（同样的参数永远同样的串，否则指纹不成立）。 */
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
}

/**
 * ★ C461：这条用户消息是不是**换了件事**（任务切换）。
 *
 * 由来（外部资料，Claude Code 最佳实践逐字）："**Every request sends the whole conversation**, so a session
 * that's collected three unrelated tasks re-reads all three on every turn of the fourth." 官方给的解法是
 * 人与人之间的切换靠 `/clear`。我们没有 `/clear` 的等价物，但至少可以**发现**这件事已经发生 ——
 * 否则"旧任务的历史每轮都在付费"永远没人知道。
 *
 * 判据刻意保守（宁可漏报，不要天天喊"你要换会话了"）：
 *   · 与「根目标 + 约束 + 最近几条用户消息」的词重叠极低（CJK 用双字组、ASCII 用整词）；
 *   · 且新消息本身有实质内容（太短的不判：`继续`、`好` 这类不构成切换）；
 *   · 且参照物本身够厚（`prior-too-thin` 不判）。
 *
 * ★ C666：**参照物里必须有「最近在聊什么」**。原判据只比最初那句根目标，
 * 但会话越长、话题自然演化，与第一句的词重叠必然趋零 —— 真机 400 张图实测
 * **61.4% 的非根用户消息被判成「换任务」**（本会话 21/27 = 78%：根目标是一条
 * `HANDOFF.md` 路径，任何中文句子和它重叠率都是 0）。加上最近 3 条后降到 29.3%。
 * 另外根目标只有 6 个 gram（路径/短句）时判据不成立，直接返回 `prior-too-thin`。
 *
 * @param {string} text 新的用户消息
 * @param {{rootText?:string, constraints?:string[], recentText?:string}} prior 之前的目标、约束与最近几条用户消息
 * @param {{maxOverlap?:number, minChars?:number, minPriorGrams?:number}} [options]
 * @returns {{pivot:boolean, overlap:number, reason:string}}
 */
export function taskPivotScore(
  text,
  { rootText = "", constraints = [], recentText = "" } = {},
  { maxOverlap = 0.06, minChars = 8, minPriorGrams = 8 } = {},
) {
  const body = String(text ?? "").trim();
  if (body.length < minChars) return { pivot: false, overlap: 0, reason: "too-short" };
  const grams = (input) => {
    const out = new Set();
    const s = String(input ?? "");
    // ASCII 整词
    for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) out.add(`w:${m[0].toLowerCase()}`);
    // CJK 双字组（去标点/空白）
    const cjk = s.replace(/[^\u4e00-\u9fa5]/g, "");
    for (let i = 0; i + 1 < cjk.length; i += 1) out.add(`c:${cjk.slice(i, i + 2)}`);
    return out;
  };
  const priorText = `${rootText} ${(Array.isArray(constraints) ? constraints : []).join(" ")} ${recentText}`;
  const prior = grams(priorText);
  const now = grams(body);
  if (prior.size === 0 || now.size === 0) return { pivot: false, overlap: 0, reason: "no-tokens" };
  // ★ C666：参照物太薄（根目标是一条路径/短句）时「重叠低」不说明任何事，不判。
  if (prior.size < minPriorGrams) return { pivot: false, overlap: 0, reason: "prior-too-thin" };
  let hit = 0;
  for (const g of now) if (prior.has(g)) hit += 1;
  const overlap = hit / now.size;
  return { pivot: overlap <= maxOverlap, overlap, reason: overlap <= maxOverlap ? "low-overlap" : "related" };
}

/**
 * ★ C446：动作**指纹**（工具名 + 完整参数，键序无关）。给「循环判据」用，不给人看。
 *
 * 为什么不能只看 `actionSummary`：它只取 2 个关键参数，于是
 * `edit(file_path=D:/a/b.md)` 对**同一文件的每次不同编辑**都逐字相同。
 * 真机实测（36 个会话）：3 个会话出现连续 **5–6 次** `edit(...)`，`result` 全是 `success`
 * —— 那是真的在改代码，不是循环。用 action 当判据会把它们误判成思考死循环并强行折叠。
 *
 * 指纹把**参数全文**算进去：同一个命令重复跑 ⇒ 指纹相同；同一个文件的不同编辑 ⇒ 指纹不同。
 */
export function actionSignature(tool, args) {
  return sha(`${String(tool ?? "?")}\u0000${stableJson(args ?? {})}`).slice(0, 16);
}

/**
 * 文件触碰记录：写类/命令类工具都算「可能改变世界」。
 * @returns string[] 相对或绝对路径
 */
export function touchedPaths(tool, args) {
  const a = args && typeof args === "object" ? args : {};
  const out = [];
  for (const key of ["file_path", "path", "target", "destination"]) {
    if (typeof a[key] === "string" && a[key].length > 0) out.push(a[key]);
  }
  return out;
}

/** 从工具结果里找「被写入/修改的文件」提示（部分工具只回文本）。 */
export function writtenPathsFromResult(text) {
  const body = String(text ?? "");
  const out = [];
  const re = /(?:^|\n)\s*(?:[A-Z]\s+)?((?:[A-Za-z]:)?[^\s:*?"<>|]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|yml|yaml|py|go|rs|java|css|html|sh))\b/g;
  let m;
  while ((m = re.exec(body)) !== null && out.length < 20) out.push(m[1]);
  return out;
}


/**
 * keeper.mjs —— 把会话事件流归纳成棋谱（每步落账，零模型成本）
 *
 * 输入只有 event（DSH 的 SessionEvent），输出是对 graph 的增量修改。
 * 不碰 session、不碰文件系统、不 await —— 因此可以在同步的 session/event
 * 监听器里安全调用，也可以单测。
 */


const CHECKPOINT_KIND = "compact-checkpoint";
const OWN_SOURCE_KIND = "chess-context";

/**
 * 只有「人类真正说的话」才配当 UserNode（约束锚 + 根目标）。
 * ★ 2026-10-28 实测：user 角色的消息有 8 种 source.kind ——
 *   user / agent-instructions / runtime-context / skill-catalog / plugin:hindsight /
 *   agent-message / subagent-settled / chess-context。
 *   把它们都当用户消息，会把工作区说明和记忆注入抽成「约束」，污染整张棋谱。
 */
const HUMAN_SOURCES = new Set(["user", "prompt", "human"]);

/** 从 user/message 事件里取纯文本（多块拼接）。 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

export function isCheckpointMessage(message) {
  return message?.source?.kind === CHECKPOINT_KIND || message?.source?.kind === "compact-checkpoint";
}

export function isOwnMessage(message) {
  return message?.source?.kind === OWN_SOURCE_KIND;
}

/** 机器产物必须占正文（去空白后）的多少，才算「假人话」—— 低于这个比例一律算人话。 */
const MACHINE_SHARE = 0.9;

/** **强**机器行：只在命令回执 / 堆栈里出现的精确形状（人不会拿它开头）。 */
const MACHINE_STRONG_LINE =
  /^(?:\s+at\s+\S|\s+File "\S+", line \d+|\[[A-Z][A-Z0-9_]*\]|(?:npm|pnpm|yarn) (?:ERR!|error)|[✓✗✔✖]|Traceback \(most recent call last\)|panic: |HTTP\/\d(?:\.\d)? \d{3}\b)/;

/** **弱**机器行：可以和真人话混排（错误行 / 缩进续行 / 空行）—— 只用来凑覆盖率，不能单独定案。 */
const MACHINE_WEAK_LINE = /^(?:[{\[]|\s*$|\s+\S|[A-Za-z][\w-]*: |This error happened while )/;

/** 从 `from` 开始取一个完整 JSON 值的结束下标（尊重字符串转义）；未闭合返回 -1。 */
function jsonValueEnd(text, from) {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth += 1;
    else if (c === "}" || c === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** OpenAI 兼容形状的信封：`error` / `choices` / `chatcmpl-` 开头的 id / `object: "chat.completion*"`。 */
function isOpenAiEnvelope(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.error !== undefined && value.error !== null) return true;
  if (Array.isArray(value.choices)) return true;
  if (typeof value.id === "string" && value.id.startsWith("chatcmpl")) return true;
  return value.object === "chat.completion" || value.object === "chat.completion.chunk";
}

/** 正文里机器产物占多少（0–1）；开头不是可识别的机器形状 ⇒ 0（= 人话）。 */
function machineOutputShare(body) {
  // ① JSON 文档序列：首个必须是 OpenAI 信封（后面可能还粘着请求体 / 响应体，残渣只算人话）
  if (body[0] === "{" || body[0] === "[") {
    let at = 0;
    let inside = 0;
    let docs = 0;
    let first;
    let parsed = true;
    while (at < body.length) {
      if (body[at] !== "{" && body[at] !== "[") {
        at += 1;
        continue;
      }
      const end = jsonValueEnd(body, at);
      const stop = end < 0 ? body.length : end; // 尾部被截断的文档整段算机器（真机 seq 1179 就是截断的）
      if (docs === 0) {
        try {
          first = JSON.parse(body.slice(at, stop));
        } catch {
          parsed = false;
          break;
        }
      }
      inside += stop - at;
      docs += 1;
      at = stop;
      if (end < 0) break;
    }
    if (parsed && docs > 0 && isOpenAiEnvelope(first)) return inside / body.length;
  }
  // ② 命令回执 / 堆栈 / HTTP 响应：首行必须是强机器行，或「弱错误行 + 至少一条强机器行」
  const lines = body.split("\n");
  const first = lines.find((line) => line.trim() !== "") ?? "";
  const corroborated = MACHINE_WEAK_LINE.test(first) && lines.some((line) => MACHINE_STRONG_LINE.test(line));
  if (!MACHINE_STRONG_LINE.test(first) && !corroborated) return 0;
  let inside = 0;
  for (const line of lines) if (MACHINE_STRONG_LINE.test(line) || MACHINE_WEAK_LINE.test(line)) inside += line.length;
  return inside / body.length;
}

/**
 * 这条 user 消息是人打的字，还是系统/插件注入的上下文。
 *
 * ★ T38（2026-11-05）：`source.kind` 只说明「宿主把这条归到 user 轮」，**不说明它是人打的字**。
 *   真机反例（session-example seq 1179）：一条 **251,157 字符**的 LLM 错误 JSON
 *   （`{"id":"chatcmpl-…","error":{…}}` + 用户粘上的请求体）宿主标的 `kind: "user"`，
 *   于是 `extractConstraints` 从里面抽出 40 条「约束」灌进事实块 —— 整块 36% 是系统提示词。
 *
 *   判据是**闭集** + **锚在开头** + **绝对主体**，三条缺一不可：
 *     ① 闭集 —— 只认上面几种精确形状（OpenAI 信封 / 堆栈 / HTTP 状态行 / 命令回执），不猜语义；
 *     ② 锚在开头 —— 形状必须从正文第一个非空字符开始；用户正文里**引用**报错不算
 *        （贴一段日志再问「这是什么」是最常见的真实输入）；
 *     ③ 绝对主体 —— 机器产物必须占字符 ≥ `MACHINE_SHARE`，否则算人话。
 *   **保守优先：判不准就算人话。** 误判成机器会丢掉真实用户输入（不可恢复），
 *   留噪声只是多花 token。
 */
export function isHumanMessage(message) {
  const kind = message?.source?.kind;
  if (kind === undefined || kind === null) {
    // 没有 source 的旧格式：保守当成注入，不建约束锚
    return false;
  }
  if (!HUMAN_SOURCES.has(String(kind))) return false;
  const body = messageText(message).replace(/\r\n/g, "\n").trim();
  if (body === "") return true;
  return machineOutputShare(body) < MACHINE_SHARE;
}


/** 注入来源的分类（只用于统计/调试，不进图）。 */
export function injectionKind(message) {
  const kind = String(message?.source?.kind ?? "unknown");
  return HUMAN_SOURCES.has(kind) ? null : kind;
}

/**
 * 把工具结果压成可安全落盘的**最小结算证据**：只保留按工具类别预计算的验证结论/摘要，
 * 不保存原始事件、输出正文或消息结构（避免凭据/私有文件内容进入 graph.json 与备份）。
 */
export function extractToolResultEvidence(event) {
  const message = event?.data?.message;
  if (!message || typeof message !== "object") return null;
  const callId = message.source?.callId ?? message.toolCallId;
  const seq = Number(event?.seq);
  if (typeof callId !== "string" || callId === "" || !Number.isFinite(seq)) return null;
  const text = messageText(message);
  const isError = message.isError === true;
  // 预计算证据可被写入图文件/备份，所有桶的摘要都不得夹带工具输出正文。
  const safeSummary = (kind, fallback) => {
    if (kind === "exit" || kind === "diff" || kind === "test" || kind === "read" || kind === "none" || kind === "no-exit") return fallback;
    if (kind === "write") return "write completed";
    if (kind === "host-error") return "host reported error";
    if (kind === "error-line") return "error line detected";
    if (kind === "hard-error") return "hard error detected";
    return String(kind ?? "none").slice(0, 40);
  };
  const verdictFor = (tool) => {
    const raw = classify({ tool, text, isError });
    const kind = raw.verify?.kind ?? "none";
    const verdict = {
      result: raw.result,
      verify: { kind, summary: safeSummary(kind, String(raw.verify?.summary ?? "").slice(0, 200)) },
      errorSnippet: "",
      ...(raw.weak ? { weak: raw.weak } : {}),
    };
    return verdict;
  };
  const verdicts = {
    shell: verdictFor("bash"),
    write: verdictFor("write"),
    read: verdictFor("read"),
    local: verdictFor("todo_write"),
    other: verdictFor("x"),
  };
  // 只保留无正文的结算结论；值事实可能含原文短值/引文，绝不预计算或持久化，
  // 恢复时必须从原会话日志取回原始 tool/result 后按真实工具名/参数现场抽取。
  return { callId, seq, verdicts };
}

function evidenceBucket(toolName) {
  const cls = toolClass(toolName);
  if (cls === "shell") return "shell";
  if (cls === "write") return "write";
  if (cls === "read" || cls === "mcp-read") return "read";
  if (cls === "local-mutate") return "local";
  return "other";
}

/** 用最小结算证据结算历史 pending 调用（重启后从 historyOrphans 恢复时使用）。 */
export function settleToolResultFromEvidence(g, state, evidence) {
  const callId = typeof evidence?.callId === "string" ? evidence.callId : "";
  if (!callId || !state?.pendingEdges?.has(callId)) return { changed: false };
  const edgeId = state.pendingEdges.get(callId);
  const verdicts = evidence?.verdicts && typeof evidence.verdicts === "object" ? evidence.verdicts : null;
  if (verdicts === null || g.edges?.[edgeId] === undefined) return { changed: false };
  const call = state.callInfo?.get(callId);
  const toolName = resolvePendingToolName(g, state, callId, edgeId);
  const verdict = verdicts[evidenceBucket(toolName)] ?? verdicts.other;
  if (!verdict || typeof verdict !== "object" || typeof verdict.result !== "string") return { changed: false };
  state.pendingEdges.delete(callId);
  state.callInfo?.delete(callId);
  state.toolNameByCall?.delete(callId);
  markHistoryHandoffSettled(g, edgeId);
  const edge = settleEdge(g, edgeId, {
    result: verdict.result,
    verify: verdict.verify && typeof verdict.verify === "object" ? verdict.verify : { kind: "none", summary: "" },
    errorSnippet: typeof verdict.errorSnippet === "string" ? verdict.errorSnippet : "",
    weak: verdict.weak ?? null,
  });
  const seq = Number(evidence.seq);
  if (edge.evidence && typeof edge.evidence === "object" && Number.isFinite(seq)) edge.evidence.end = seq;
  // 证据只结算结果状态，不恢复值事实（旧版预计算 valueFacts 已废弃）；旧值清掉避免陈旧。
  delete edge.valueFacts;
  return { changed: true, note: `${edgeId} → ${verdict.result}` };
}

/**
 * 观察一个事件，更新棋谱。
 * @param {object} g 棋谱（graph.mjs 的 createGraph 产物）
 * @param {object} event DSH 会话事件
 * @param {object} state 每会话的运行时状态 { pendingEdges: Map<callId, edgeId>, lastNodeId, touched: string[] }
 * @returns {{ changed: boolean, note?: string }}
 */
export function observeEvent(g, event, state) {
  switch (event.type) {
    case "user/message": {
      const message = event.data;
      if (!message || isCheckpointMessage(message) || isOwnMessage(message)) return { changed: false };
      if (!isHumanMessage(message)) {
        // 注入上下文：不计入棋谱（既不建 UserNode，也不参与约束抽取）
        state.injected = (state.injected ?? 0) + 1;
        return { changed: false, note: `ignored injection:${injectionKind(message)}` };
      }
      const text = messageText(message);
      if (!text.trim()) return { changed: false };
      // ★ C667：落账时记下「这条是不是使用者手动发送的」。
      //   判据只有一条：`source.rpcId` 存在 ⇒ 从交互客户端（GUI）发出。
      //   真机实测：本会话 31/31 手动消息带 rpcId；400 个会话里 403 条 `kind∈HUMAN_SOURCES`
      //   只有 4 条带 rpcId，其余 99% 是父代理发给子代理的任务书（kind 同样是 "user"）。
      //   所以「kind 是人话」不足以判定手动；**rpcId 才是**。这个信息一旦不记就永久丢失、无法回溯。
      const src = message.source ?? {};
      const manual = src.rpcId !== undefined && src.rpcId !== null && src.rpcId !== "";
      const srcKind = typeof src.kind === "string" ? src.kind : undefined;
      const id = addUserNode(g, { seq: event.seq, turn: event.data?.turn ?? null, text, constraints: extractConstraints(text), manual, srcKind });
      // ★ C461：换任务的那一条要留痕 —— 之后每轮请求都在为旧任务的历史付费（Claude Code 的解法是 /clear）
      try {
        const roots = (g.rootUserNodeIds ?? []).map((rid) => g.nodes?.[rid]).filter(Boolean);
        // ★ C666：参照物要含「最近在聊什么」—— 只比根目标会把 61.4% 的正常追问判成换任务。
        const recent = [];
        for (let i = g.order.length - 2; i >= 0 && recent.length < 3; i -= 1) {
          const node = g.nodes[g.order[i]];
          if (node?.kind === "user" && node.id !== id) {
            recent.push(`${node.text ?? ""} ${(Array.isArray(node.constraints) ? node.constraints : []).join(" ")}`);
          }
        }
        const prior = {
          rootText: roots.map((n) => n.text ?? "").join(" "),
          constraints: roots.flatMap((n) => (Array.isArray(n.constraints) ? n.constraints : [])),
          recentText: recent.join(" "),
        };
        const verdict = taskPivotScore(text, prior);
        if (verdict.pivot) {
          g.nodes[id].pivot = true;
          g.pivots = (Number.isFinite(g.pivots) ? g.pivots : 0) + 1;
          g.pivotAt = event.seq;
        }
      } catch {
        /* 打标失败不影响落账 */
      }
      state.lastUserNodeId = id;
      // 用户的新消息开启一条新的主路径：把当前 agent 节点挂到最近的 user 节点下
      state.lastNodeId = id;
      state.lastNodeFromGraph = false;
      // 用户纠正 ⇒ 约束集变化 ⇒ 之后的节点必然是新状态
      state.constraintDirty = true;
      return { changed: true, note: `user node ${id}` };
    }

    case "assistant/message": {
      const message = event.data?.message;
      if (!message || !Array.isArray(message.content)) return { changed: false };
      const text = messageText(message);
      const intent = intentFromAssistantText(text);
      let changed = false;
      for (const block of message.content) {
        if (!block || block.type !== "tool-call") continue;
        const args = parseArgs(block.arguments);
        const edgeId = addEdge(g, {
          from: state.lastNodeId ?? null,
          intent,
          action: actionSummary(block.name, args),
          // ★ C446：指纹给循环判据用 —— 同一命令重复跑才算循环，同一文件的不同编辑不算
          sig: actionSignature(block.name, args),
          evidence: { start: event.seq, end: event.seq },
        });
        // 历史尚不完整时实时流建立的边，其起点可能只是临时边界（例如首个实时事件
        // 只有工具结果/调用时接到错误的历史游标）。标记它，补齐历史后只重绑这些边，
        // 不碰合法置换产生的正常实时前驱。
        // 只标记真正依赖缺失历史的游标（空起点或悬空前驱）。历史待补期间通过合法置换
        // 复用较早状态节点得到的实时起点是确定的，不能被标记为临时并回放覆盖。
        const fromCursor = state.lastNodeId ?? null;
        if ((state.rehydratePending === true || Number(g.historyPending) > 0)
            && (state.lastNodeFromGraph === true || fromCursor === null || g.nodes?.[fromCursor] === undefined)) {
          // 历史仍待补全：从（可能不完整的）图推导出的游标即使当前指向图上节点，也可能是错位边界；
          // 标记为临时起点，日志补回后按实际前驱重绑。实时 step/end 已确定的游标
          // （lastNodeFromGraph=false，包括置换到较早节点）保持确定，不被误标。
          g.edges[edgeId].provisionalFrom = true;
        }
        const callKey = block.id ?? edgeId;
        state.pendingEdges.set(callKey, edgeId);
        // ★ AX-04：结算时要看**实参**才能区分「github 读形（GET/HEAD）」与「写形（POST/PATCH…）」——
        //   `actionSummary` 只留 2 个关键参数，`method` 不在其中，从边上的 action 反推不出来。
        //   只活在内存里：与 pendingEdges 同生命周期，不进 graph.json / delta（不改磁盘形状）。
        (state.callInfo ??= new Map()).set(callKey, { name: block.name, args });
        (state.toolNameByCall ??= new Map()).set(callKey, block.name);
        (state.stepEdges ??= []).push(edgeId);
        for (const p of touchedPaths(block.name, args)) {
          state.touched.push(p);
          // 真的把路径喂给世界状态，否则 hash() 永远不变（置换判断失效）
          if (typeof state.touchPath === "function") state.touchPath(p);
        }
        changed = true;
      }
      if (changed) {
        state.lastAssistantText = intent;
        state.lastStepSeq = event.seq;
      }
      return { changed };
    }

    case "tool/result": {
      const message = event.data?.message;
      if (!message) return { changed: false };
      const callId = message.source?.callId ?? message.toolCallId;
      const edgeId = state.pendingEdges.get(callId);
      if (edgeId === undefined) return { changed: false };
      const toolName = resolvePendingToolName(g, state, callId, edgeId);
      const call = state.callInfo?.get(callId);
      state.pendingEdges.delete(callId);
      // 这条 tool-call 的实参只在这条边结算时用一次；结算后立刻丢（不常驻内存）
      state.callInfo?.delete(callId);
      state.toolNameByCall?.delete(callId);
      markHistoryHandoffSettled(g, edgeId);
      const text = messageText(message);
      const verdict = classify({ tool: toolName, text, isError: message.isError === true });
      for (const p of writtenPathsFromResult(text)) {
        state.touched.push(p);
        if (typeof state.touchPath === "function") state.touchPath(p);
      }
      // ★ AX-04：**在结算之前**抽短值（判定要用 verdict，写边必须在 settleEdge 之后 —— 边对象由它返回）。
      //   `resultKind` 是**抽取器**的信任闸，和边上的 `result` 是两件事：
      //     · success            → 抽（有外部验证信号）；
      //     · weak（read/shell）  → 抽（工具自报无错、无外部验证）；**边的 result 仍是 unverified**；
      //     · failure / 无 weak 的 unverified → 空数组（失败结果不许进成功值事实）。
      //   github REST 工具（toolClass → "other"、classify 给 unverified 且**不带 weak**）是
      //   K-2 S2-Q3 的真实形状：读形（GET/HEAD）的结果就是「读到的值」，按 weak 放行；
      //   写形（POST/PATCH/PUT/DELETE / 带 body / confirm:true）**一律不放行** ——
      //   不许按工具名一刀切把写调用标成弱成功（那会把一次创建回执当成可复用事实）。
      let readShaped;
      if (call && Object.prototype.hasOwnProperty.call(call, "args")) readShaped = undefined;
      else if (typeof call?.readShaped === "boolean") readShaped = call.readShaped;
      else readShaped = false;
      const valueFacts = extractValueFacts({
        tool: call?.name ?? toolName,
        result: text,
        resultKind: resultKindForValueFacts(verdict, call?.name ?? toolName, call?.args, readShaped),
        // 证据指针 = 这条 tool/result 的事件 seq（与下面回填的 evidence.end 同一个值）
        evidenceSeq: event.seq,
      });
      const edge = settleEdge(g, edgeId, {
        result: verdict.result,
        verify: verdict.verify,
        errorSnippet: verdict.errorSnippet,
        // S2a：只读弱成功（verdict.weak = "read"）原样落进边，供热清单的 WORKING 路径使用。
        // result 仍是 verdict.result（unverified）—— 失败集 / 事实块 / 手割一律看不到它。
        weak: verdict.weak ?? null,
      });
      if (edge.evidence && typeof edge.evidence === "object") edge.evidence.end = event.seq;
      // ★ AX-04：只在**真的抽出短值**时落字段 —— 旧图/无值的边**不长这个键**（graph.json 字节不变）。
      //   `delete` 与 settleEdge 清 weak 的语义一致：重新结算成「没有值」时不留陈旧事实。
      if (valueFacts.length > 0) edge.valueFacts = valueFacts;
      else delete edge.valueFacts;
      return { changed: true, note: `${edgeId} → ${verdict.result}` };
    }

    case "turn/end":
    case "step/end": {
      // 记录真实发生的步骤结束事件：即便本步只有历史工具调用、实时 keeper 没建出节点，
      // 恢复时也必须用它作为边界，不能用“有没有 agent 节点”来猜步骤是否结束。
      let boundaryRecorded = false;
      if (event.type === "step/end" && Number.isFinite(Number(event.seq))) {
        const seq = Number(event.seq);
        // C733（Round18 M6）：历史待补期间，cutoff 之后**首个** step/end 才是历史未结束步骤的
        // 真实收口边界；后续 step/end 属于之后的新步骤，不能覆盖它，否则补账会把旧工具边
        // 错挂到更晚的步骤节点。待补完成后恢复为记录最新边界。
        const pendingCutoff = state.rehydratePending === true ? Number(state.rehydrateCutoff) : Number.NaN;
        if (Number.isFinite(pendingCutoff)) {
          if (seq >= pendingCutoff) {
            const keptSeq = Number(state.lastStepEndEvent?.seq);
            if (!state.lastStepEndEvent || !Number.isFinite(keptSeq) || keptSeq < pendingCutoff) {
              state.lastStepEndEvent = event;
              state.lastStepEndSeq = seq;
              // Round19：待补期间实时 keeper 可能因缺少历史工具边而不建步骤节点，
              // 把首个边界的最小信息（类型/seq/可选 turn）写进图基线，重启回放仍能把旧边挂到它。
              if (g && typeof g === "object") {
                const rawTurn = event.data?.turn;
                const boundary = {
                  type: "step/end",
                  seq,
                  ...(typeof rawTurn === "number" && Number.isFinite(rawTurn) ? { turn: rawTurn } : {}),
                };
                const prev = g.historyBoundary;
                if (!prev || Number(prev.seq) !== seq || Number(prev.turn) !== Number(boundary.turn)) {
                  g.historyBoundary = boundary;
                  boundaryRecorded = true;
                }
              }
            }
          }
        } else {
          state.lastStepEndEvent = event;
          state.lastStepEndSeq = seq;
        }
      }
      // 关闭步骤时，仍未结算的边标成 unverified（不是 success）
      let changed = false;
      for (const [callId, edgeId] of state.pendingEdges) {
        settleEdge(g, edgeId, { result: "unverified", verify: { kind: "no-result", summary: "step closed with no tool result" } });
        markHistoryHandoffSettled(g, edgeId);
        state.pendingEdges.delete(callId);
        // AX-04：没有结果的调用不会产事实，但实参缓存必须一起清（否则跨 step 常驻）
        state.callInfo?.delete(callId);
        state.toolNameByCall?.delete(callId);
        changed = true;
      }
      // 一个 step 结束 = 一个状态节点（本步所有边指向它；下一步从这里出发）
      if (event.type === "step/end" && (state.stepEdges?.length ?? 0) > 0) {
        const edges = state.stepEdges.map((id) => g.edges[id]).filter(Boolean);
        const last = edges[edges.length - 1];
        const node = addAgentNode(g, {
          seq: event.seq,
          turn: event.data?.turn ?? null,
          goal: state.lastAssistantText ?? "",
          // ★ 用创建时刻的真实状态哈希（engine 注入 state.worldHashOf）。
          //   旧版一律写 "pending"，由 engine 在 fold 前**统一回填成同一个哈希** ——
          //   结果整段路径被判定为同一状态，fold 时折叠成一个节点（实测节点 5→2、边 from 悬空）。
          worldHash: typeof state.worldHashOf === "function" ? state.worldHashOf() : "pending",
          constraintHash: typeof state.constraintHashOf === "function" ? state.constraintHashOf() : "pending",
          via: last ? last.id : null,
        });
        for (const edge of edges) {
          edge.to = node.id;
          markEdgeDirty(g, edge.id);
        }
        clearHistoryHandoffsForEdges(g, edges.map((edge) => edge.id));
        state.lastNodeId = node.id;
        state.lastNodeFromGraph = false; // 游标由实时 step/end 推进，delta 恢复时不得用图推导值盖掉
        state.stepEdges = [];
        changed = true;
      }
      return { changed, ...(boundaryRecorded ? { boundaryRecorded: true } : {}) };
    }

    default:
      return { changed: false };
  }
}

export function parseArgs(raw) {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

/** 历史交接调用结算后去掉调用信息；边仍未绑定 step/end 时保留 {edgeId} 让重启后还能收口。 */
function markHistoryHandoffSettled(g, edgeId) {
  if (!Array.isArray(g.historyHandoffs) || g.historyHandoffs.length === 0) return;
  const next = [];
  for (const entry of g.historyHandoffs) {
    if (!entry || entry.edgeId !== edgeId) { next.push(entry); continue; }
    const edge = g.edges?.[edgeId];
    if (!edge) continue;
    if (edge.to === null || edge.to === undefined) next.push({ edgeId });
  }
  if (next.length > 0) g.historyHandoffs = next;
  else if (Object.prototype.hasOwnProperty.call(g, "historyHandoffs")) g.historyHandoffs = [];
}

/** step/end 绑定步骤边后移除已收口的历史交接项。 */
function clearHistoryHandoffsForEdges(g, edgeIds) {
  if (!Array.isArray(g.historyHandoffs) || g.historyHandoffs.length === 0) return;
  const done = new Set(edgeIds);
  const next = g.historyHandoffs.filter((entry) => entry && !done.has(entry.edgeId));
  g.historyHandoffs = next.length > 0 ? next : [];
}

function guessToolFromEdge(g, edgeId) {
  const edge = g.edges[edgeId];
  const m = /^([A-Za-z0-9_-]+)\(/.exec(edge?.action ?? "");
  return m ? m[1] : "unknown";
}
function resolvePendingToolName(g, state, callId, edgeId) {
  const call = state?.callInfo?.get?.(callId);
  const recorded = state?.toolNameByCall?.get?.(callId);
  const name = recorded ?? call?.name ?? guessToolFromEdge(g, edgeId);
  return typeof name === "string" && name !== "" ? name : "unknown";
}

/* ─────────────── AX-04：成功工具结果的短值落边（K-2 退化修复） ───────────────
 *
 * 边上的 `valueFacts` 由 `extractValueFacts` 产出（AX-02 房间）。
 * 「这次结果算不算可信」的判据（`githubReadShaped` / `resultKindForValueFacts`）**不在这里** ——
 * AX-21 起它是 `./tool-value-facts.mjs` 的导出，离线路径（`collectFoldValueFacts`）import 的是同一份，
 * 两条路径不可能再出现「在线抽得出、离线抽不出」的分叉。
 */
