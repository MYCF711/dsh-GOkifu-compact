/**
 * user-patch-heal.test.mjs —— 用户层遮蔽的「机器级层自动登记」回归（2026-11-02，1.17.1）
 *
 * 目标：安装后重启即用，用户**不需要跑任何命令**。
 * 机制：插件在进程退出时，把用户层 patch 里被 GUI 写回的 `preset-*` 行**原样复制**到机器级
 * `$DSH_HOME/cordis.patch.yml`（宿主最后应用的一层），只把 compaction 成员换成
 * `dsh-gokifu-compact/engine`。persona / 工具开关 / 其它成员一个都不动。
 *
 * 这里只测纯函数 + 写盘（临时目录），不碰真实 home。
 */

import nodeFs from "node:fs";
import nodeOs from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { MANAGED_MARKER, healHomePatch, planHomePatch, presetRowsNeedingHomeLayer, stripManagedSection, swapCompactionMember } from "../src/rooms/user-patch.mjs";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const REPO = nodePath.join(HERE, "..");
const LF = String.fromCharCode(10);
const j = (...lines) => lines.join(LF);

/** 一段模拟「GUI 写回」的用户层 patch：preset-standard + compaction-basic + persona。 */
function profilePatch() {
  return j(
    "- id: preset-standard",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: standard",
    "    order: 1",
    "    plugins:",
    "      - id: persona",
    "        name: '@deepseek-ai/dsh-persona'",
    "        config:",
    "          suffix: |",
    "            这是主人的 persona，必须原样保留",
    "      - id: compaction",
    "        name: cordis:group",
    "        group: true",
    "        isolate:",
    "          compaction: true",
    "        config:",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "          - id: command-compact",
    "            name: '@deepseek-ai/dsh-command-compact'",
    "- id: agent-default-model",
    "  config:",
    "    model: group/deepseek-v4.1-flash1017",
  );
}

export const tests = {};

tests["H-1 只把 compaction-basic 换成 engine，persona / 其它成员逐字不动"] = (t) => {
  const rows = presetRowsNeedingHomeLayer(profilePatch());
  t.eq(rows.length, 1, `应当只有 preset-standard 一条，实际 ${rows.length}`);
  t.eq(rows[0].id, "preset-standard", "id 应保留");
  t.includes(rows[0].text, "dsh-gokifu-compact/engine", "必须换成引擎");
  t.eq(rows[0].text.includes("dsh-compaction-basic"), false, "不许残留 compaction-basic");
  t.includes(rows[0].text, "这是主人的 persona，必须原样保留", "persona 必须原样复制");
  t.includes(rows[0].text, "command-compact", "其它 compaction 成员必须保留");
  t.eq(rows[0].text.includes("agent-default-model"), false, "非 preset 顶层行不复制");
};

tests["H-2 plan：home 为空 ⇒ 生成托管段；不带孤立的 []（否则不是合法 entry list）"] = (t) => {
  const plan = planHomePatch(profilePatch(), "");
  t.eq(plan.needed, true, "需要登记");
  t.eq(plan.next.startsWith(MANAGED_MARKER), true, `首行必须是托管标记，实际：${plan.next.slice(0, 40)}`);
  t.eq(plan.next.trim() === "[]", false, "不能只剩 []");
  t.eq(plan.next.split(LF)[0].trim(), MANAGED_MARKER, "标记必须在第一行");
  t.includes(plan.next, "dsh-gokifu-compact/engine", "必须带引擎行");
};

tests["H-3 home 里已有别的内容 ⇒ 追加托管段并原样保留"] = (t) => {
  const existing = j("- id: some-machine-row", "  config:", "    keep: me");
  const plan = planHomePatch(profilePatch(), existing);
  t.eq(plan.needed, true, "需要登记");
  t.eq(plan.next.startsWith(existing), true, "原有内容必须原样在前");
  t.includes(plan.next, "keep: me", "原有行不许被改");
};

tests["H-4 幂等：把生成结果再喂一次 ⇒ needed=false（不会每次启动都写盘）"] = (t) => {
  const first = planHomePatch(profilePatch(), "");
  const second = planHomePatch(profilePatch(), first.next);
  t.eq(second.needed, false, `重复规划不应再写：${JSON.stringify(second.next.slice(0, 60))}`);
};

tests["H-5 用户层已经是 engine（或没有 compaction 成员）⇒ 不需要登记"] = (t) => {
  const already = profilePatch().replace("compaction-basic", "gokifu-compact").replace("@deepseek-ai/dsh-compaction-basic", "dsh-gokifu-compact/engine");
  t.eq(presetRowsNeedingHomeLayer(already).length, 0, "已经是引擎 ⇒ 不复制");
  const unrelated = j("- id: preset-design", "  config:", "    plugins: []");
  t.eq(planHomePatch(unrelated, "").needed, false, "没有 compaction-basic ⇒ 不复制");
};

tests["H-6 stripManagedSection 只删托管段，保留用户自己的 home 行"] = (t) => {
  const existing = j("- id: keep-me", "  config:", "    x: 1");
  const plan = planHomePatch(profilePatch(), existing);
  t.eq(stripManagedSection(plan.next).trim(), existing.trim(), "去托管段后必须等于原文");
};

tests["H-7 healHomePatch 真写盘（临时 home）：首次写、二次幂等、已有 home 先备份"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    nodeFs.writeFileSync(nodePath.join(home, "cordis.patch.yml"), j("- id: keep-me", "  config:", "    x: 1"), "utf8");

    const first = healHomePatch({ home, profile: "desktop", now: 111 });
    t.eq(first.wrote, true, `首次必须写入：${JSON.stringify(first)}`);
    const text = nodeFs.readFileSync(nodePath.join(home, "cordis.patch.yml"), "utf8");
    t.includes(text, "dsh-gokifu-compact/engine", "写入后必须带引擎行");
    t.includes(text, "keep-me", "用户自己的 home 行必须保留");
    t.eq(nodeFs.existsSync(nodePath.join(home, "cordis.patch.yml.bak-before-gokifu-111")), true, "已有 home 必须先备份");

    const second = healHomePatch({ home, profile: "desktop", now: 222 });
    t.eq(second.wrote, false, `二次必须幂等：${JSON.stringify(second)}`);
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-8 用户层不存在且没有外来覆盖 ⇒ 不写（不凭空造 home patch）"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-empty-"));
  try {
    const result = healHomePatch({ home: root, profile: "desktop" });
    t.eq(result.wrote, false, "没有用户层 patch 且无外来覆盖时不许写");
    t.eq(result.reason, "nothing-to-do", `原因必须写清：${JSON.stringify(result)}`);
    t.eq(nodeFs.existsSync(nodePath.join(root, "cordis.patch.yml")), false, "不许凭空创建 home patch");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-11 用户层不存在但配置了外来覆盖 ⇒ 仍写 home 层（foreignPresets 不只配在 profile patch）"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-foreign-"));
  try {
    const foreignRows = [{ id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc\n    plugins:\n      - id: gokifu-compact\n        name: dsh-gokifu-compact/engine" }];
    const result = healHomePatch({ home: root, profile: "desktop", foreignRows });
    t.eq(result.wrote, true, `缺 profile patch 时仍应写外来覆盖：${JSON.stringify(result)}`);
    const text = nodeFs.readFileSync(nodePath.join(root, "cordis.patch.yml"), "utf8");
    t.includes(text, "preset-ops-ptc", "覆盖行必须落盘");
    t.includes(text, "dsh-gokifu-compact/engine", "引擎行必须落盘");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-10 漂移：用户层改过人设后，plan 必须报 needed（doctor 的「未漂移」检查靠它）"] = (t) => {
  const original = profilePatch();
  const home = planHomePatch(original, "").next;
  t.eq(planHomePatch(original, home).needed, false, "home 与用户层一致时不许反复写");
  const edited = original.replace("这是主人的 persona，必须原样保留", "这是改过的人设，必须刷新到 home 层");
  const plan = planHomePatch(edited, home);
  t.eq(plan.needed, true, "用户层改过人设 ⇒ 必须判漂移");
  t.includes(plan.next, "这是改过的人设", "重新生成的 home 副本必须带新人设");
  t.eq(plan.next.includes("这是主人的 persona"), false, "旧人设不许残留");
};

tests["H-9 真实用户层样本：本仓 scripts 生成的 swap 与 preset-format 的 findShadowedUserPresets 口径一致"] = async (t) => {
  const { findShadowedUserPresets } = await import("../src/rooms/preset-format.mjs");
  const text = profilePatch();
  t.eq(findShadowedUserPresets(text), ["preset-standard"], "检测器应报遮蔽");
  const rows = presetRowsNeedingHomeLayer(text);
  t.eq(findShadowedUserPresets(rows[0].text), [], "复制行换成引擎后检测器应认为干净");
};

tests["H-12 锁只按持有进程活性清理：存活进程的旧锁不删，死亡进程锁可回收"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-lock-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const lockPath = `${homePatch}.lock-gokifu`;
    nodeFs.writeFileSync(lockPath, `${process.pid}:1:1`, "utf8");
    const old = new Date(Date.now() - 3600 * 1000);
    nodeFs.utimesSync(lockPath, old, old);
    const blocked = healHomePatch({ home, profile: "desktop", now: 333 });
    t.eq(blocked.wrote, false, "存活持有者的锁即使文件很旧也不能被删");
    t.eq(blocked.reason, "lock-timeout", `超时应如实报告：${JSON.stringify(blocked)}`);
    t.eq(nodeFs.existsSync(lockPath), true, "锁文件原样保留");
    t.eq(nodeFs.existsSync(homePatch), false, "未拿锁不得写 home patch");

    nodeFs.writeFileSync(lockPath, "2147483646:1:1", "utf8");
    const healed = healHomePatch({ home, profile: "desktop", now: 444 });
    t.eq(healed.wrote, true, `死亡持有者的旧锁应被回收并完成写入：${JSON.stringify(healed)}`);
    t.eq(nodeFs.existsSync(lockPath), false, "完成后释放自己的锁");
    t.includes(nodeFs.readFileSync(homePatch, "utf8"), "dsh-gokifu-compact/engine", "正常写入引擎");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-13 锁内重读第三方授权：等锁期间关闭开关后不得按旧授权写回"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-auth-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const opsRow = {
      id: "preset-ops-ptc",
      text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc\n    plugins:\n      - id: gokifu-compact\n        name: dsh-gokifu-compact/engine",
    };
    let calls = 0;
    const result = healHomePatch({
      home,
      profile: "desktop",
      now: 555,
      resolveForeignRows: () => {
        calls += 1;
        return calls === 1 ? [opsRow] : [];
      },
    });
    t.eq(result.wrote, true, `常规自动登记仍应完成：${JSON.stringify(result)}`);
    t.ok(calls >= 3, `规划与提交前都必须重新读取授权（calls=${calls}）`);
    const text = nodeFs.readFileSync(nodePath.join(home, "cordis.patch.yml"), "utf8");
    t.eq(text.includes("preset-ops-ptc"), false, "旧授权算出的覆盖行不能落盘");
    t.includes(text, "dsh-gokifu-compact/engine", "自动登记仍在");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-14 授权来源读取失败：保留磁盘已有覆盖并带出 warning 供退出钩子报告"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-authfail-"));
  try {
    const home = nodePath.join(root, "home");
    nodeFs.mkdirSync(home, { recursive: true });
    const opsRow = { id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" };
    const initial = planHomePatch("", "", { foreignRows: [opsRow], profile: "desktop" }).next;
    nodeFs.writeFileSync(nodePath.join(home, "cordis.patch.yml"), initial, "utf8");
    const result = healHomePatch({
      home,
      profile: "desktop",
      now: 666,
      resolveForeignRows: () => ({ rows: [], preserveForeign: true, error: "无法读取当前 profile 的活动 bundle 清单" }),
    });
    t.eq(result.wrote, false, "清单读不出时不产生新写入");
    t.eq(result.reason, "nothing-to-do", "已有覆盖继续有效，不是写入失败");
    t.includes(result.warning ?? "", "无法读取", "reason 之外带出保留原因");
    t.includes(nodeFs.readFileSync(nodePath.join(home, "cordis.patch.yml"), "utf8"), "preset-ops-ptc", "磁盘已有覆盖必须保留");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};


tests["H-15 归属 profile 被移除后，其它 profile 正常退出可回收孤儿覆盖段"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-orphan-"));
  try {
    const home = nodePath.join(root, "home");
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "web"), { recursive: true });
    const opsRow = { id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" };
    const initial = planHomePatch("", "", { foreignRows: [opsRow], profile: "desktop" }).next;
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatch, initial, "utf8");

    const keep = healHomePatch({ home, profile: "web", now: 701 });
    t.eq(keep.wrote, false, "归属 profile 仍存在时其它 profile 不清除");
    t.includes(nodeFs.readFileSync(homePatch, "utf8"), "preset-ops-ptc", "覆盖行保留");

    nodeFs.rmSync(nodePath.join(home, "profiles", "desktop"), { recursive: true, force: true });
    const cleaned = healHomePatch({ home, profile: "web", now: 702 });
    t.eq(cleaned.wrote, true, `归属 profile 被移除后应回收孤儿段：${JSON.stringify(cleaned)}`);
    const text = nodeFs.readFileSync(homePatch, "utf8");
    t.eq(text.includes("preset-ops-ptc"), false, "孤儿覆盖行被清除");
    t.eq(text.includes("第三方 preset 覆盖"), false, "孤儿段标记被清除");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-16 新 claim 锁：存活 claim 阻塞，死亡 claim 回收，崩溃空/空内容旧锁也能恢复"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-claim-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const prefix = `${nodePath.basename(homePatch)}.lock-gokifu.claim-`;
    const oldTs = Date.now() - 3600 * 1000;
    const liveClaim = nodePath.join(home, `${prefix}${process.pid}-${oldTs}-cafe1`);
    nodeFs.writeFileSync(liveClaim, `${process.pid}:${oldTs}:cafe1`, "utf8");
    const old = new Date(oldTs);
    nodeFs.utimesSync(liveClaim, old, old);
    const blocked = healHomePatch({ home, profile: "desktop", now: 801 });
    t.eq(blocked.wrote, false, "存活 claim 即使很旧也阻塞");
    t.eq(blocked.reason, "lock-timeout", `超时应如实报告：${JSON.stringify(blocked)}`);
    t.eq(nodeFs.existsSync(liveClaim), true, "存活 claim 保留");
    t.eq(nodeFs.existsSync(homePatch), false, "拿不到锁不写盘");

    nodeFs.rmSync(liveClaim, { force: true });
    const deadPid = 2147483646;
    const deadClaim = nodePath.join(home, `${prefix}${deadPid}-${oldTs}-cafe2`);
    nodeFs.writeFileSync(deadClaim, `${deadPid}:${oldTs}:cafe2`, "utf8");
    const healed = healHomePatch({ home, profile: "desktop", now: 802 });
    t.eq(healed.wrote, true, `死亡 claim 应可回收：${JSON.stringify(healed)}`);
    t.eq(nodeFs.existsSync(deadClaim), false, "死亡 claim 已清理");
    t.eq(nodeFs.existsSync(homePatch), true, "home patch 已写");
    const leftover = nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix));
    t.eq(leftover.length, 0, "自己的 claim 在 finally 释放，不留下任何 claim");

    // 旧版单文件锁崩溃留下的空文件（无法读出持有者 pid）必须能回收。
    nodeFs.rmSync(homePatch, { force: true });
    const legacy = `${homePatch}.lock-gokifu`;
    nodeFs.writeFileSync(legacy, "", "utf8");
    const recovered = healHomePatch({ home, profile: "desktop", now: 803 });
    t.eq(recovered.wrote, true, `旧锁空文件应可回收：${JSON.stringify(recovered)}`);
    t.eq(nodeFs.existsSync(legacy), false, "旧锁空文件已清理");
    t.includes(nodeFs.readFileSync(homePatch, "utf8"), "dsh-gokifu-compact/engine", "恢复后正常写入");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-17 保留第三方覆盖时同 ID 冲突：返回 foreign-conflict + conflictingIds + 中文 detail"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-conflict-"));
  try {
    const home = nodePath.join(root, "home");
    for (const name of ["desktop", "web"]) {
      const dir = nodePath.join(home, "profiles", name);
      nodeFs.mkdirSync(dir, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(dir, "cordis.patch.yml"), profilePatch(), "utf8");
    }
    const foreignRow = { id: "preset-standard", text: "- id: preset-standard\n  config:\n    id: standard\n    plugins:\n      - id: gokifu-compact\n        name: dsh-gokifu-compact/engine" };
    const initial = planHomePatch("", "", { foreignRows: [foreignRow], profile: "desktop" }).next;
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatch, initial, "utf8");
    const result = healHomePatch({
      home,
      profile: "web",
      now: 901,
      resolveForeignRows: () => ({ rows: [foreignRow], preserveForeign: true }),
    });
    t.eq(result.wrote, false, "冲突时不得写入");
    t.eq(result.reason, "foreign-conflict", `原因应明确为 foreign-conflict：${JSON.stringify(result)}`);
    t.eq(result.foreignConflict, "desktop", "指出覆盖归属 profile");
    t.eq((result.conflictingIds ?? []).join(","), "preset-standard", "指出冲突的同 ID");
    t.includes(result.detail ?? "", "第三方覆盖归属 profile=desktop", "detail 带归属");
    t.includes(result.detail ?? "", "与当前用户层 preset 同 ID：preset-standard", "detail 带同 ID 列表");
    t.eq(nodeFs.readFileSync(homePatch, "utf8"), initial, "磁盘原有覆盖原样保留");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-18 claim 优先级按 OS 创建顺序：文件名里伪造未来时间戳也不能插队"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-claim-order-"));
  const originalOpen = nodeFs.openSync;
  const originalStat = nodeFs.statSync;
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const prefix = `${nodePath.basename(homePatch)}.lock-gokifu.claim-`;
    const claimDir = home;
    const futureTs = Date.now() + 86400 * 1000;
    let earlier = null;
    let candidateName = null;
    let injecting = false;
    const fakeBirth = new Map();
    // 在候选 claim 真正 openSync 之前插入先创建的更晚票据 claim：票据升序会误选候选，但创建顺序不是。
    nodeFs.openSync = function insertEarlierBeforeCandidate(file, flags, ...rest) {
      const target = String(file);
      if (!injecting && target.startsWith(claimDir) && target.includes(prefix) && earlier === null) {
        injecting = true;
        earlier = nodePath.join(home, `${prefix}${process.pid}-${futureTs}-beef1`);
        nodeFs.writeFileSync(earlier, `${process.pid}:${futureTs}:beef1`, "utf8");
        candidateName = nodePath.basename(target);
        // 显式控制时间元数据，避免文件系统同毫秒精度把先后顺序抹平。
        fakeBirth.set(earlier, 2_000_000n);
        fakeBirth.set(target, 3_000_000n);
        injecting = false;
      }
      return originalOpen.call(this, file, flags, ...rest);
    };
    nodeFs.statSync = function stableClaimStat(file, options) {
      const target = String(file);
      const stat = originalStat.call(this, file, options);
      if (options?.bigint === true && fakeBirth.has(target)) {
        const birthNs = fakeBirth.get(target);
        return { birthtimeNs: birthNs, ctimeNs: birthNs, ino: stat.ino };
      }
      return stat;
    };
    const result = healHomePatch({ home, profile: "desktop", now: 810 });
    t.ok(earlier !== null, "故障注入真实发生在候选 openSync 前");
    const candidateTicket = Number(String(candidateName ?? "").split("-")[2]);
    t.ok(Number.isFinite(candidateTicket) && futureTs > candidateTicket, "夹具票据顺序与创建顺序相反：先创建的 claim 票据更晚");
    t.eq(result.wrote, false, "后创建者即使票据更早也不能抢锁写入");
    t.eq(result.reason, "lock-timeout", `应等待到超时：${JSON.stringify(result)}`);
    t.eq(nodeFs.existsSync(earlier), true, "先创建的存活 claim 保留");
    t.eq(nodeFs.existsSync(homePatch), false, "抢锁失败不得写盘");
    t.eq(nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix)).length, 1, "只留下原有 claim，本次 claim 已清理");
    t.eq(nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix))[0], nodePath.basename(earlier), "留下的正是先创建的 claim");
  } finally {
    nodeFs.openSync = originalOpen;
    nodeFs.statSync = originalStat;
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-19 claim 初始化写失败清理自身且不删已有 claim；open EEXIST 绝不删除已有 claim"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-claim-init-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const prefix = `${nodePath.basename(homePatch)}.lock-gokifu.claim-`;
    const oldTs = Date.now() - 1000;
    const existing = nodePath.join(home, `${prefix}${process.pid}-${oldTs}-beef2`);
    nodeFs.writeFileSync(existing, `${process.pid}:${oldTs}:beef2`, "utf8");

    const originalWrite = nodeFs.writeFileSync;
    let injectedWriteCalls = 0;
    nodeFs.writeFileSync = function injectedWrite(file, ...args) {
      if (typeof file === "number") {
        injectedWriteCalls += 1;
        const error = new Error("injected-write-EIO");
        error.code = "EIO";
        throw error;
      }
      return originalWrite.call(this, file, ...args);
    };
    let failed;
    try {
      failed = healHomePatch({ home, profile: "desktop", now: 811 });
    } finally {
      nodeFs.writeFileSync = originalWrite;
    }
    t.eq(injectedWriteCalls, 1, "故障必须实际注入到本次新建 claim 的 token 写入");
    t.eq(failed.wrote, false, "claim 写入失败不能继续");
    t.eq(failed.reason, "lock-init-failed", `明确报告初始化失败：${JSON.stringify(failed)}`);
    t.eq(nodeFs.existsSync(existing), true, "已有 claim 绝不能被本次失败清理误删");
    t.eq(nodeFs.existsSync(homePatch), false, "未拿到锁不写盘");
    t.eq(nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix)).length, 1, "只清理本次创建失败的 claim");

    // 用固定时钟/随机数把候选 claim 路径钉到 fixture 中真实已存在的文件上，
    // 并只拦截 basename 匹配的候选路径；断言确实发生了 EEXIST 碰撞且已有文件不被清理。
    nodeFs.rmSync(existing, { force: true });
    const fixedTs = 1700000000000;
    const originalNow = Date.now;
    const originalRandom = Math.random;
    Date.now = () => fixedTs;
    Math.random = () => 0.25;
    const nonce = Math.floor(0.25 * 0x7fffffff).toString(16);
    const collisionExisting = nodePath.join(home, `${prefix}${process.pid}-${fixedTs}-${nonce}0`);
    const originalOpen = nodeFs.openSync;
    const injectedOpenPaths = [];
    let collisionRealOpen = null;
    let collisionRealAttempt = 0;
    let collisionRealError = null;
    let collisionOpenArgs = null;
    nodeFs.openSync = function injectedOpen(file, ...args) {
      if (nodePath.basename(String(file)).startsWith(prefix)) {
        injectedOpenPaths.push(String(file));
        // 第一次针对 collisionExisting 的打开必须真的走文件系统（独占打开），
        // 这样生产代码若把 wx 误写成会截断的 w，现有 claim 内容就会被抓包；
        // 后续重试继续注入 EEXIST 以覆盖重试耗尽路径。
        if (String(file) === collisionExisting && collisionRealAttempt === 0) {
          collisionRealAttempt = 1;
          collisionOpenArgs = args;
          try {
            // 模拟恰好同时落盘的另一个创建者：在本次独占打开前让目标文件出现，真实触发 EEXIST。
            // 通过保存的 originalOpen 拿到文件描述符并用 originalWrite 写入，最后在 finally 关闭。
            if (!nodeFs.existsSync(file)) {
              const seedFd = originalOpen.call(nodeFs, file, "wx", 0o600);
              try {
                originalWrite.call(nodeFs, seedFd, `${process.pid}:${fixedTs}:${nonce}`, "utf8");
              } finally {
                try { nodeFs.closeSync(seedFd); } catch {}
              }
            }
            collisionRealOpen = originalOpen.call(this, file, ...args);
            return collisionRealOpen;
          } catch (error) {
            collisionRealError = error;
            throw error;
          }
        }
        const error = new Error("injected-EEXIST");
        error.code = "EEXIST";
        throw error;
      }
      return originalOpen.call(this, file, ...args);
    };
    let collision;
    try {
      collision = healHomePatch({ home, profile: "desktop", now: 812 });
    } finally {
      nodeFs.openSync = originalOpen;
      Date.now = originalNow;
      Math.random = originalRandom;
    }
    t.eq(injectedOpenPaths.length > 0, true, "EEXIST 故障必须实际注入到 claim open");
    t.eq(collisionRealAttempt, 1, "第一次针对 collisionExisting 的打开必须真实落到文件系统");
    t.ok(String(collisionOpenArgs?.[0] ?? "").includes("x"), `第一次打开必须带独占标志 x，得到 ${JSON.stringify(collisionOpenArgs)}`);
    t.eq(collisionRealError?.code, "EEXIST", "真实独占打开必须因文件已存在返回 EEXIST");
    t.eq(nodeFs.readFileSync(collisionExisting, "utf8"), `${process.pid}:${fixedTs}:${nonce}`, "已有 claim 内容不得被截断或改写");
    if (collisionRealOpen !== null) {
      try { nodeFs.closeSync(collisionRealOpen); } catch {}
    }
    t.eq(injectedOpenPaths[0], collisionExisting, "第一次碰撞必须尝试打开 fixture 中已存在的同一路径");
    t.eq(collision.wrote, false, "一直 EEXIST 不能写入");
    t.eq(collision.reason, "lock-timeout", `轮询耗尽报超时：${JSON.stringify(collision)}`);
    t.eq(nodeFs.existsSync(collisionExisting), true, "EEXIST 时绝不删除已存在 claim");
    t.eq(nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix)).length, 1, "没有留下额外 claim");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-20 锁枚举/读取失败返回 lock-read-error 且不删文件、不写盘"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-claim-readerr-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const prefix = `${nodePath.basename(homePatch)}.lock-gokifu.claim-`;
    const oldTs = Date.now() - 1000;
    const existing = nodePath.join(home, `${prefix}${process.pid}-${oldTs}-beef3`);
    nodeFs.writeFileSync(existing, `${process.pid}:${oldTs}:beef3`, "utf8");

    const originalReaddir = nodeFs.readdirSync;
    nodeFs.readdirSync = function injectedReaddir(dirPath, ...args) {
      if (String(dirPath) === home) {
        const error = new Error("injected-readdir-EACCES");
        error.code = "EACCES";
        throw error;
      }
      return originalReaddir.call(this, dirPath, ...args);
    };
    let enumFailed;
    try {
      enumFailed = healHomePatch({ home, profile: "desktop", now: 813 });
    } finally {
      nodeFs.readdirSync = originalReaddir;
    }
    t.eq(enumFailed.wrote, false, "枚举失败不能进入写入");
    t.eq(enumFailed.reason, "lock-read-error", `报告锁目录读取失败：${JSON.stringify(enumFailed)}`);
    t.includes(enumFailed.detail ?? "", "无法枚举锁目录", "说明枚举失败");
    t.eq(nodeFs.existsSync(existing), true, "枚举失败不得删除已有 claim");
    t.eq(nodeFs.readdirSync(home).filter((n) => n.startsWith(prefix)).length, 1, "本次 claim 已清理");

    const legacy = `${homePatch}.lock-gokifu`;
    nodeFs.writeFileSync(legacy, "12345:0:old", "utf8");
    const originalRead = nodeFs.readFileSync;
    nodeFs.readFileSync = function injectedRead(file, ...args) {
      if (String(file) === legacy) {
        const error = new Error("injected-read-EIO");
        error.code = "EIO";
        throw error;
      }
      return originalRead.call(this, file, ...args);
    };
    let legacyFailed;
    try {
      legacyFailed = healHomePatch({ home, profile: "desktop", now: 814 });
    } finally {
      nodeFs.readFileSync = originalRead;
    }
    t.eq(legacyFailed.wrote, false, "读不了旧锁不能继续");
    t.eq(legacyFailed.reason, "lock-read-error", `旧锁读取失败返回 lock-read-error：${JSON.stringify(legacyFailed)}`);
    t.eq(nodeFs.existsSync(legacy), true, "读不了的旧锁不得被当作死亡锁删除");
    t.eq(nodeFs.existsSync(homePatch), false, "未拿到锁不得写 home patch");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["H-21 取得 claim 后才发生枚举失败：清理自身 claim、保留已有 claim、不写盘并报 lock-read-error"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-heal-claim-readerr-after-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), profilePatch(), "utf8");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const prefix = `${nodePath.basename(homePatch)}.lock-gokifu.claim-`;
    const oldTs = Date.now() - 1000;
    const existing = nodePath.join(home, `${prefix}${process.pid}-${oldTs}-beef4`);
    nodeFs.writeFileSync(existing, `${process.pid}:${oldTs}:beef4`, "utf8");
    const initial = new Set(nodeFs.readdirSync(home).filter((name) => name.startsWith(prefix)));

    const originalReaddir = nodeFs.readdirSync;
    let calls = 0;
    let sawOwnClaim = false;
    let injectedFaithful = false;
    nodeFs.readdirSync = function injectedReaddir(dirPath, ...args) {
      if (String(dirPath) === home) {
        const entries = originalReaddir.call(this, dirPath, ...args);
        calls += 1;
        if (calls >= 2) {
          const own = entries.filter((name) => name.startsWith(prefix) && !initial.has(name));
          if (own.length > 0) sawOwnClaim = true;
          if (own.length > 0 && !injectedFaithful) {
            injectedFaithful = true;
            const error = new Error("injected-readdir-EACCES-after-claim");
            error.code = "EACCES";
            throw error;
          }
        }
        return entries;
      }
      return originalReaddir.call(this, dirPath, ...args);
    };
    let failed;
    try {
      failed = healHomePatch({ home, profile: "desktop", now: 815 });
    } finally {
      nodeFs.readdirSync = originalReaddir;
    }
    t.eq(sawOwnClaim, true, "失败注入必须发生在本次 claim 已落盘之后");
    t.eq(injectedFaithful, true, "第二次枚举确实注入失败");
    t.eq(failed.wrote, false, "取得 claim 后枚举失败不能进入写入");
    t.eq(failed.reason, "lock-read-error", `明确报告枚举失败：${JSON.stringify(failed)}`);
    t.includes(failed.detail ?? "", "无法枚举锁目录", "说明失败阶段");
    t.eq(nodeFs.existsSync(existing), true, "已有 claim 必须保留");
    t.eq(nodeFs.readdirSync(home).filter((name) => name.startsWith(prefix)).length, 1, "本次创建的 claim 已清理，只保留原 claim");
    t.eq(nodeFs.existsSync(homePatch), false, "失败不得写 home patch");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};
