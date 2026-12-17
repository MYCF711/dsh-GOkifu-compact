/**
 * coderabbit-r25-fixes.test.mjs —— 第二十五轮 CodeRabbit 审查修复回归。
 */
import nodeZlib from "node:zlib";
import { evaluateManifest, parseRange } from "./verify-install.mjs";
import { decodeMultiFrameZstd, streamSessionEventsFromBuffer } from "../src/rooms/zstd-log.mjs";

export const tests = {};

const peerRange = ">=0.2.1-0 <0.3.0-0";

tests["R25-01 verify-install：运算符空白与半开区间并集覆盖判定"] = (t) => {
  t.ok(parseRange("^ 0.2.0-rc.2") !== null, "caret 与版本间空白可解析");
  t.ok(parseRange("> 0.2.0 < 0.3.0-0") !== null, "并列比较子间空白与运算符后空白可解析");
  const manifest = {
    peerDependencies: {
      "@deepseek-ai/dsh-compaction": peerRange,
      "@deepseek-ai/dsh-compaction-basic": peerRange,
      "@deepseek-ai/dsh-llm": peerRange,
      "@deepseek-ai/dsh-session": peerRange,
    },
    engines: { dsh: ">0.2.0 <0.3.0-0" },
  };
  const equivalent = evaluateManifest(manifest, { hostVersion: "0.2.1-rc.1" });
  t.eq(equivalent.enginesProblems.length, 0, ">0.2.0 与 >=0.2.1-0 规范化为同一下界");
  const gapFree = evaluateManifest({
    ...manifest,
    peerDependencies: Object.fromEntries(Object.keys(manifest.peerDependencies).map((k) => [k, "<=0.2.1-rc.1 || >=0.2.1-rc.1.0 <0.3.0-0"])),
  }, { hostVersion: "0.2.1-rc.1.0" });
  t.eq(gapFree.enginesProblems.length, 0, "<=rc.1 与 >=rc.1.0 半开区间相接无缺口");
  const omitted = evaluateManifest({
    ...manifest,
    peerDependencies: Object.fromEntries(Object.keys(manifest.peerDependencies).map((k) => [k, ">=0.2.2 <0.3.0-0"])),
  }, { hostVersion: "0.2.2" });
  t.ok(omitted.enginesProblems.length > 0, "真正遗漏的下界仍必须拒绝");
};

tests["R25-02 zstd-log：首条记录前的坏帧标记与标准帧计数"] = (t) => {
  if (typeof nodeZlib.zstdCompressSync !== "function" || typeof nodeZlib.zstdDecompressSync !== "function") {
    t.skip("当前 Node 缺少 zstd");
    return;
  }
  const line = Buffer.from(`${JSON.stringify({ type: "user/message", seq: 1, data: { text: "ok" } })}\n`, "utf8");
  const good = nodeZlib.zstdCompressSync(line);
  const corruptPayload = Buffer.from(good);
  corruptPayload[4] |= 0x04; // 保留位非法：结构上仍带标准 magic，解压必然失败
  const before = streamSessionEventsFromBuffer(Buffer.concat([Buffer.from([0, 0, 0, 0]), good]), () => {});
  t.eq(before.badFrameBeforeFirstRecord, true, "首条记录前 magic 损坏的坏帧必须置位");
  const after = streamSessionEventsFromBuffer(good, () => {});
  t.eq(after.badFrameBeforeFirstRecord, false, "正常首帧不得误标");
  const standardBad = decodeMultiFrameZstd(Buffer.concat([corruptPayload, good]));
  t.ok(standardBad.badFrames >= 1, "损坏载荷帧计入坏帧");
  t.eq(standardBad.okFrames, 1, "后一完整帧仍正常解出");
  t.eq(standardBad.frames, 2, "损坏载荷仍带标准 magic，计入标准帧总数");
};
