/**
 * profile-io.test.mjs —— 两个读文件小工具的契约（C306）
 *
 * 为什么值得单测：它们原来在面板与安装器里各写一遍（C303 扫描抓到）。合成一份之后，
 * 唯一的风险是"读不到时的返回值"被改掉 —— 面板首屏和安装器都靠"坏 JSON 不抛"活着。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import { isSafeProfileName, readProfileBundles, readProfileBundlesState, readProfilePackageState, readTextOrNull, resolveProfileName } from "../src/rooms/profile-io.mjs";

export const tests = {};

tests["C306 readProfileBundles：正常/缺文件/坏 JSON/非数组 都要给出确定结果"] = (t) => {
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "profile-io-"));
  try {
    // ① 正常
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["a", "b"] } } }), "utf8");
    t.eq(readProfileBundles(dir), ["a", "b"], "正常数组原样返回");
    for (const bad of [["a", ""], ["a", "   "], ["a", null], ["a", 1]]) {
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: bad } } }), "utf8");
      const state = readProfileBundlesState(dir);
      t.eq(state.ok, false, `非法 bundle 条目 ${JSON.stringify(bad[1])} 不能静默过滤`);
      t.eq(readProfileBundles(dir).length, 0, "非法条目时不产出半截清单");
    }

    // ② 不是数组
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: "x" } } }), "utf8");
    t.eq(readProfileBundles(dir), [], "非数组 ⇒ 空数组");

    // ③ 坏 JSON（不许抛）
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), "{ 坏", "utf8");
    t.eq(readProfileBundles(dir), [], "坏 JSON ⇒ 空数组，不抛");

    // ④ 缺文件
    nodeFs.rmSync(nodePath.join(dir, "package.json"));
    t.eq(readProfileBundles(dir), [], "缺文件 ⇒ 空数组");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};

tests["C306 readTextOrNull：读得到返回内容，读不到返回 null"] = (t) => {
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "profile-io-"));
  try {
    const file = nodePath.join(dir, "x.txt");
    nodeFs.writeFileSync(file, "hello", "utf8");
    t.eq(readTextOrNull(file), "hello", "读得到就返回内容");
    t.eq(readTextOrNull(nodePath.join(dir, "nope.txt")), null, "不存在 ⇒ null（不是空串）");
    t.eq(readTextOrNull(dir), null, "传目录也不许抛");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};

tests["C715 readProfileBundlesState：根不是非空对象时必须报错，不能当成合法空清单"] = (t) => {
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "profile-io-root-"));
  try {
    for (const [label, raw] of [["null", "null"], ["数组", "[]"], ["空对象", "{}"], ["标量", "123"]]) {
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), raw, "utf8");
      const state = readProfileBundlesState(dir);
      t.eq(state.ok, false, `${label} 根必须判坏`);
      t.eq(state.bundles.length, 0, `${label} 根不能产出 bundle`);
      t.includes(state.reason, "根必须是非空对象", `${label} 根给出明确原因`);
    }
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name: "profile-without-bundles" }), "utf8");
    const ok = readProfileBundlesState(dir);
    t.eq(ok.ok, true, "合法对象缺 dsh 字段是正常空清单");
    t.eq(ok.bundles.length, 0, "缺 bundles 返回空数组");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};

tests["C716 readProfileBundlesState：已出现的 dsh/profile 节点必须是对象，合法省略仍可读"] = (t) => {
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "profile-io-nodes-"));
  try {
    for (const [label, raw] of [
      ["dsh=null", { dsh: null }],
      ["dsh=数组", { dsh: [] }],
      ["dsh=标量", { dsh: "x" }],
      ["profile=null", { dsh: { profile: null } }],
      ["profile=数组", { dsh: { profile: [] } }],
    ]) {
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify(raw), "utf8");
      const state = readProfileBundlesState(dir);
      t.eq(state.ok, false, `${label} 必须判坏`);
      t.eq(state.bundles.length, 0, `${label} 不得当空清单`);
    }
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: {} }), "utf8");
    t.eq(readProfileBundlesState(dir).ok, true, "合法省略 dsh.profile 仍是正常空清单");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: {} } }), "utf8");
    t.eq(readProfileBundlesState(dir).ok, true, "合法省略 bundles 仍是正常空清单");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [] } } }), "utf8");
    const empty = readProfileBundlesState(dir);
    t.eq(empty.ok, true, "显式 bundles: [] 合法");
    t.eq(empty.bundles.length, 0, "显式空数组为空清单");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};

tests["C723 profile 名与 package.json 读取共用同一实现：trim 后校验、缺文件/坏 JSON 不抛"] = (t) => {
  t.eq(isSafeProfileName("desktop"), true, "普通名字合法");
  t.eq(isSafeProfileName("web-2.beta_1"), true, "允许数字/._-");
  t.eq(isSafeProfileName("../escape"), false, "路径穿越非法");
  t.eq(isSafeProfileName(""), false, "空串非法");
  t.eq(resolveProfileName(" web "), "web", "两侧空白 trim 后使用");
  t.eq(resolveProfileName("../escape"), "desktop", "非法值回落 desktop");
  t.eq(resolveProfileName("", "web"), "web", "空值使用调用方 fallback");
  t.eq(resolveProfileName(null, "web"), "web", "非字符串使用 fallback");

  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "profile-io-package-"));
  try {
    const missing = readProfilePackageState(dir);
    t.eq(missing.ok, false, "缺 package.json 判失败");
    t.eq(missing.missing, true, "缺文件要带 missing 标记");
    t.eq(missing.pkg, null, "失败时不返回半截对象");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), "{ 坏", "utf8");
    const bad = readProfilePackageState(dir);
    t.eq(bad.ok, false, "坏 JSON 不抛");
    t.includes(bad.reason, "不是合法 JSON", "给出坏 JSON 原因");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), "[]", "utf8");
    const rootBad = readProfilePackageState(dir);
    t.eq(rootBad.ok, false, "根数组判坏");
    t.includes(rootBad.reason, "根必须是非空对象", "根原因保持与 C715 一致");
    nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ name: "p", dsh: { profile: { bundles: ["a"] } } }), "utf8");
    const ok = readProfilePackageState(dir);
    t.eq(ok.ok, true, "正常对象可读");
    t.eq(ok.pkg.name, "p", "返回解析后的原始 package 对象");
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
};
