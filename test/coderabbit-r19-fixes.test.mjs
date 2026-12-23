/**
 * coderabbit-r19-fixes.test.mjs —— Round19（review 6382187735）关键修复回归。
 * 离线单元测试：只使用内存图与临时文件。
 */
import { createGraph, addAgentNode } from "./graph-fixtures.mjs";
import { observeEvent } from "../src/rooms/keeper.mjs";
import { fromJSON, normalizeHistoryBoundary } from "../src/rooms/kifu-model.mjs";
import { sanitizeSummaryIds } from "../src/rooms/fold-quality.mjs";

export const tests = {};

tests["R19-01 fold-quality：未配对括号截断 URL 后从实际 URL 末尾续扫，后续 URL 内 ID 仍受保护"] = (t) => {
  const g = createGraph({ sessionId: "fixture-r19-quality", cwd: "/tmp" });
  addAgentNode(g, { seq: 1, text: "已知" });
  const input = "https://example.com/a),https://example.com/n9999 以及 n9999";
  const out = sanitizeSummaryIds(input, g, { start: 1, end: 5 });
  t.eq(out.text, "https://example.com/a),https://example.com/n9999 以及 n?", "第二条 URL 的 n9999 与括号外普通 n9999 必须区分处理");
  t.eq(JSON.stringify(out.removed), JSON.stringify(["n9999"]), "仅括号外未知 ID 计入 removed（去重后一项）");
};

tests["R19-02 keeper/kifu-model：待补期间首个步骤边界持久化为最小信息，重载保留非法清洗"] = (t) => {
  const g = createGraph({ sessionId: "fixture-r19-keeper", cwd: "/tmp/fixture" });
  const state = {
    pendingEdges: new Map(),
    callInfo: new Map(),
    stepEdges: [],
    rehydratePending: true,
    rehydrateCutoff: 10,
    lastStepEndEvent: null,
    lastStepEndSeq: null,
  };
  observeEvent(g, { type: "step/start", seq: 9, data: {} }, state);
  const first = observeEvent(g, { type: "step/end", seq: 12, data: { turn: 7, big: "drop-me" } }, state);
  t.eq(first.boundaryRecorded, true, "首次记录边界需通知引擎立即落基线");
  t.eq(JSON.stringify(g.historyBoundary), JSON.stringify({ type: "step/end", seq: 12, turn: 7 }), "边界只保留类型/seq/turn，不存整份事件");
  const later = observeEvent(g, { type: "step/end", seq: 15, data: { turn: 8 } }, state);
  t.eq(later.boundaryRecorded, undefined, "后续 step/end 不覆盖已持久化边界");
  const reloaded = fromJSON(JSON.stringify(g));
  t.eq(JSON.stringify(reloaded.historyBoundary), JSON.stringify({ type: "step/end", seq: 12, turn: 7 }), "重载后边界仍可恢复");
  const dirty = fromJSON(JSON.stringify({ ...g, historyBoundary: { type: "step/end", seq: "12", turn: 7, extra: "x" } }));
  t.eq(JSON.stringify(dirty.historyBoundary), JSON.stringify({ type: "step/end", seq: 12, turn: 7 }), "脏字段被清洗为最小形态");
  t.eq(normalizeHistoryBoundary({ type: "turn/end", seq: 12 }), null, "只接受 step/end 类型");
  const invalid = fromJSON(JSON.stringify({ ...g, historyBoundary: { type: "step/end", seq: -1 } }));
  t.eq(invalid.historyBoundary, undefined, "非法边界不保留");
};
