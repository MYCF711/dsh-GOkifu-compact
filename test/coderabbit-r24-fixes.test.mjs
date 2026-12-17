import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { replaceCompactionBlock, parseEngineBlock, patchEngineBlockConfigRaw } from "../src/rooms/preset-format.mjs";
import { otherProfilesDefiningPresetUnderHome } from "../src/rooms/user-patch.mjs";

export const tests = {};

tests["R24-01 replaceCompactionBlock：转义键 disabled 语义完整解码后再保留"] = (t) => {
  const src = [
    "- id: compaction-basic",
    '  "disa\\u0062led": true',
    "  name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const next = replaceCompactionBlock(src, ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'"]);
  t.ok(typeof next === "string", "可安全替换");
  t.eq(next.split("\n"), [
    "- id: gokifu-compact",
    "  disabled: true",
    "  name: 'dsh-gokifu-compact/engine'",
  ], "同一输出成员的 ID/name/disabled 精确匹配，原生 compaction-basic 不复存在");
};

tests["R24-02 patchEngineBlockConfigRaw：引擎块缺 config 时在成员字段列插入"] = (t) => {
  const src = ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  timeout: 5", ""].join("\n");
  const parsed = parseEngineBlock(src);
  t.ok(parsed !== null, "能解析引擎块");
  const out = patchEngineBlockConfigRaw(parsed, { maxTokens: 4096 });
  t.eq(out.ok, true, "缺 config 也能插入");
  const lines = String(out.raw).split("\n");
  t.eq(lines.includes("  config:"), true, "config 位于成员字段列（整行 2 空格）");
  t.eq(lines.some((line) => /^    maxTokens: 4096(?: +# .+)?$/.test(line)), true, "补丁字段作为 config 的直接子行位于 4 空格列");
  t.eq(lines.includes("  timeout: 5"), true, "原有成员字段保留（整行 2 空格）");
};

tests["R24-03 otherProfilesDefiningPresetUnderHome：id 写在后续行也能识别跨 profile 冲突"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-r24-"));
  try {
    const home = nodePath.join(root, "home");
    const a = nodePath.join(home, "profiles", "a");
    const b = nodePath.join(home, "profiles", "b");
    nodeFs.mkdirSync(a, { recursive: true });
    nodeFs.mkdirSync(b, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(b, "cordis.patch.yml"), [
      "- name: 'custom/thing'",
      "  id: preset-shared",
      "  config:",
      "    x: 1",
      "",
    ].join("\n"));
    const ids = otherProfilesDefiningPresetUnderHome(home, "a", "preset-shared");
    t.eq(ids.includes("b"), true, "b profile 的后续行 id 命中");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};
