/**
 * foreign-presets.test.mjs —— 可选：接管第三方 preset 的压缩后端（1.21.0）
 *
 * 真机背景（2026-12-15）：`dsh-ops` 的 `presets/ops-ptc.patch.yml:85-86` 声明了
 * `@deepseek-ai/dsh-compaction-basic`，用户在 `ops-ptc` 下跑到 131 轮 / 3103 步 / 27 万 token，
 * 撞 `CONTEXT_WINDOW_EXCEEDED` —— 而随包 patch 只覆盖四个官方 preset，那个模式全程走原生压缩。
 *
 * 这里钉的是「开关怎么工作」，不是「压缩质量」：纯文本改写 + 落层选择 + 关掉能清干净。
 * 不启动 DSH、不写真实 $DSH_HOME（全部用临时目录）。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";
import nodeOs from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  extractPresetBlocks,
  hasNativeCompaction,
  hasEngineCompaction,
  buildOverrideRow,
  buildOverrideRows,
  selectForeignPresets,
  scanForeignPresetSources,
  scanForeignPresetSourcesDetailed,
  dedentLines,
  swapCompaction,
  blockScalarHeaderIndent,
} from "../src/rooms/foreign-presets.mjs";
import { planHomePatch, healHomePatch, presetRowsNeedingHomeLayer, FOREIGN_MARKER, FOREIGN_OWNER_PREFIX, MANAGED_MARKER } from "../src/rooms/user-patch.mjs";

/** 在包 package.json 的 dsh.bundle.patch 声明一个 patch 路径（DSH 0.2/0.3 真实扫描规则）。 */
function declareBundlePatch(pkgDir, rel) {
  const file = nodePath.join(pkgDir, "package.json");
  let json = {};
  try { json = JSON.parse(nodeFs.readFileSync(file, "utf8")); } catch { json = {}; }
  if (json === null || typeof json !== "object" || Array.isArray(json)) json = {};
  json.dsh = json.dsh && typeof json.dsh === "object" ? json.dsh : {};
  json.dsh.bundle = json.dsh.bundle && typeof json.dsh.bundle === "object" ? json.dsh.bundle : {};
  const prev = json.dsh.bundle.patch;
  const list = Array.isArray(prev) ? [...prev] : typeof prev === "string" ? [prev] : [];
  if (!list.includes(rel)) list.push(rel);
  json.dsh.bundle.patch = list;
  nodeFs.writeFileSync(file, JSON.stringify(json), "utf8");
}
function writeBundleFile(pkgDir, rel, text) {
  const full = nodePath.join(pkgDir, rel);
  nodeFs.mkdirSync(nodePath.dirname(full), { recursive: true });
  nodeFs.writeFileSync(full, text, "utf8");
  if (/\.ya?ml$/i.test(rel)) declareBundlePatch(pkgDir, rel);
}

/** 真实形状：`dsh-ops/presets/*.patch.yml` 那种 `- insert:` 内嵌 preset。 */
const OPS_PATCH = [
  "- insert:",
  "    - id: preset-ops-ptc",
  "      name: '@deepseek-ai/dsh-agent-preset'",
  "      config:",
  "        id: ops-ptc",
  "        order: 6",
  "        plugins:",
  "          - id: persona",
  "            name: '@deepseek-ai/dsh-persona'",
  "          - id: tool-bash",
  "            name: '@deepseek-ai/dsh-tool-bash'",
  "            disabled: !!js process.platform === 'win32'",
  "          - id: compaction",
  "            name: cordis:group",
  "            group: true",
  "            isolate:",
  "              compaction: true",
  "            config:",
  "              - id: compaction-basic",
  "                name: '@deepseek-ai/dsh-compaction-basic'",
  "              - id: command-compact",
  "                name: '@deepseek-ai/dsh-command-compact'",
  "",
].join("\n");

export const tests = {};

tests["F1 认 insert 内嵌的 preset 块：顶层与 4 空格缩进两种形态都能抽出来"] = (t) => {
  const blocks = extractPresetBlocks(OPS_PATCH);
  t.eq(blocks.length, 1, "只应抽出一个块（insert 本身不是 preset 行）");
  t.eq(blocks[0].id, "preset-ops-ptc", "顶层行 id");
  t.eq(blocks[0].indent, 4, "缩进 4（insert 内部）");
  t.includes(blocks[0].text, "id: ops-ptc", "块里带着 config 的 id");

  const topLevel = ["- id: preset-standard", "  name: '@deepseek-ai/dsh-agent-preset'", "  config:", "    id: standard", ""].join("\n");
  const second = extractPresetBlocks(topLevel);
  t.eq(second.length, 1, "顶层形态也要认");
  t.eq(second[0].indent, 0, "顶层缩进 0");
};

tests["F2 块只到自己的末尾：后面的兄弟行不许被吞进来"] = (t) => {
  const text = [OPS_PATCH, "    - id: preset-other", "      config:", "        id: other", ""].join("\n");
  const blocks = extractPresetBlocks(text);
  t.eq(blocks.length, 2, "两个 preset 各块");
  t.ok(!blocks[0].text.includes("preset-other"), "第一块不许含第二块");
  t.ok(blocks[1].text.includes("preset-other"), "第二块正常");
};

tests["F3 只换 compaction 的两行，其它一个字节不动（!!js 表达式必须原样）"] = (t) => {
  const blocks = extractPresetBlocks(OPS_PATCH);
  const row = buildOverrideRow(blocks[0]);
  t.ok(row !== null, "有 compaction-basic ⇒ 能生成覆盖行");
  t.eq(row.id, "preset-ops-ptc", "id 保持");
  t.ok(row.text.startsWith("- id: preset-ops-ptc"), "提升为顶层行（去掉 4 空格）");
  t.includes(row.text, "- id: gokifu-compact", "压缩 id 已换");
  t.includes(row.text, "name: 'dsh-gokifu-compact/engine'", "引擎名已换");
  const expected = OPS_PATCH.slice(OPS_PATCH.indexOf("    - id: preset-ops-ptc"))
    .split("\n").map((line) => (line.startsWith("    ") ? line.slice(4) : line)).join("\n")
    .replace("- id: compaction-basic", "- id: gokifu-compact")
    .replace("name: '@deepseek-ai/dsh-compaction-basic'", "name: 'dsh-gokifu-compact/engine'");
  t.eq(row.text, expected, "顶层覆盖文本逐行只允许去缩进与 compaction id/name 两行变化，order/isolate/!!js/组成员位置均原样");
};

tests["F4 已经是引擎的块不重复接管；没有原生压缩的块整条跳过"] = (t) => {
  const engineMember = ["              - id: gokifu-compact", "                name: 'dsh-gokifu-compact/engine'"].join("\n");
  const already = OPS_PATCH.replace("              - id: command-compact", `${engineMember}\n              - id: command-compact`);
  const alreadyBlock = extractPresetBlocks(already)[0];
  t.eq(hasNativeCompaction(alreadyBlock.text), true, "夹具保留真实原生 compaction-basic 成员");
  t.eq(hasEngineCompaction(alreadyBlock.text), true, "夹具同时包含真实 gokifu-compact 引擎成员");
  t.eq(buildOverrideRow(alreadyBlock), null, "已经是引擎 ⇒ null（幂等）");

  const noCompaction = ["- id: preset-plain", "  config:", "    id: plain", "    plugins:", "      - id: persona", ""].join("\n");
  t.eq(hasNativeCompaction(noCompaction), false, "没有 compaction-basic");
  t.eq(buildOverrideRow(extractPresetBlocks(noCompaction)[0]), null, "没有可换的 ⇒ null");

  const { rows, skipped } = buildOverrideRows([
    { id: "preset-a", text: noCompaction },
    { id: "preset-b", text: OPS_PATCH.slice(OPS_PATCH.indexOf("    - id: preset-ops-ptc")) },
  ]);
  t.eq(rows.length, 1, "只有一条能接管");
  t.eq(skipped.length, 1, "另一条被跳过并记下原因");
  t.includes(skipped[0].reason, "没有 compaction-basic", "原因说清楚");
};

tests["F5 dedent 只吃缩进、不吃内容；空行保持空"] = (t) => {
  const input = ["    - id: x", "      config:", "", "        a: 1"].join("\n");
  t.eq(dedentLines(input, 4), ["- id: x", "  config:", "", "    a: 1"].join("\n"), "每行去 4 空格");
  t.eq(dedentLines("no-indent", 4), "no-indent", "没缩进的行原样");
};

tests["F6 swapCompaction 只在 id 与 name 相邻时动手（错位不猜）"] = (t) => {
  const ok = ["  - id: compaction-basic", "    name: '@deepseek-ai/dsh-compaction-basic'"].join("\n");
  t.ok(swapCompaction(ok) !== null, "相邻两行 ⇒ 换");
  const misaligned = ["  - id: compaction-basic", "    config:", "      x: 1", "    name: '@deepseek-ai/dsh-compaction-basic'"].join("\n");
  t.eq(swapCompaction(misaligned), null, "中间隔了别的东西 ⇒ 不猜，返回 null");
};

tests["F7 选择器：空=关、all=全、列表按 id 或后缀匹配、找不到要报出来"] = (t) => {
  const sources = [
    { id: "preset-ops-ptc", pkg: "dsh-ops", file: "a", text: "" },
    { id: "preset-hub", pkg: "dsh-session-superagent", file: "b", text: "" },
  ];
  t.eq(selectForeignPresets("", sources).selected.length, 0, "空 ⇒ 关闭");
  t.eq(selectForeignPresets("all", sources).selected.length, 2, "all ⇒ 全部");
  t.eq(selectForeignPresets("preset-ops-ptc", sources).selected[0].id, "preset-ops-ptc", "全名匹配");
  t.eq(selectForeignPresets("ops-ptc", sources).selected[0].id, "preset-ops-ptc", "省略 preset- 前缀也认");
  const miss = selectForeignPresets("preset-nope,ops-ptc", sources);
  t.eq(miss.selected.length, 1, "只选中找到的");
  t.eq(miss.unknown, ["preset-nope"], "没找到的点名，不许静默");
};

tests["F8 扫描真的看 presets/ 子目录（dsh-ops 那种布局），并跳过官方与本包"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-"));
  try {
    const profile = nodePath.join(root, "desktop");
    const mk = (pkg, file, text) => writeBundleFile(nodePath.join(profile, "node_modules", pkg), file, text);
    mk("dsh-ops", "presets/ops-ptc.patch.yml", OPS_PATCH);
    mk("dsh-session-superagent", "cordis.patch.yml", ["- insert:", "    - id: preset-hub", "      config:", "        id: hub", "        plugins:", "          - id: compaction-basic", "            name: '@deepseek-ai/dsh-compaction-basic'", ""].join("\n"));
    // 官方四个之一（即使出现在别人包里也不该被当第三方）
    mk("some-plugin", "presets/x.patch.yml", ["- insert:", "    - id: preset-standard", "      config:", "        id: standard", "        plugins:", "          - id: compaction-basic", "            name: '@deepseek-ai/dsh-compaction-basic'", ""].join("\n"));
    // 本包自己
    mk("dsh-gokifu-compact", "cordis.patch.yml", OPS_PATCH);

    const found = scanForeignPresetSources(profile);
    const ids = found.map((s) => s.id).sort();
    t.eq(ids, ["preset-hub", "preset-ops-ptc"], "只收第三方且带原生压缩的（官方与本包都排除）");
    const ops = found.find((s) => s.id === "preset-ops-ptc");
    t.eq(ops?.pkg, "dsh-ops", "记下来源包（doctor 要用）");
    t.eq(ops?.indent, 4, "扫描结果必须保留块缩进（否则回到顶层时不会 dedent）");
    t.ok(buildOverrideRow(ops)?.text.startsWith("- id: preset-ops-ptc"), "扫描出的嵌套块生成的覆盖行必须是顶层");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F9 落层：开启时写进 home 层托管段，且排在用户层之后（最后应用）"] = (t) => {
  const profileText = "";
  const homeText = "- id: handwritten-entry\n  config:\n    keep: true\n";
  const foreignRows = [{ id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" }];
  const plan = planHomePatch(profileText, homeText, { foreignRows });
  t.ok(plan.needed, "需要写");
  t.includes(plan.next, FOREIGN_MARKER, "有子标记");
  t.includes(plan.next, "preset-ops-ptc", "有覆盖行");
  t.eq(plan.ids, ["preset-ops-ptc"], "ids 报出来");
  t.ok(plan.next.indexOf("- id: handwritten-entry") >= 0, "必须原样保留手写项");
  t.ok(plan.next.indexOf("- id: handwritten-entry") < plan.next.indexOf(FOREIGN_MARKER), "手写项必须位于 FOREIGN_MARKER 之前");
  // 再次计算应当幂等
  const again = planHomePatch(profileText, plan.next, { foreignRows });
  t.eq(again.needed, false, "同样的输入不重复写");
};

tests["F10 关掉开关必须清干净（关了还生效比没开更糟）"] = (t) => {
  const foreignRows = [{ id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" }];
  const on = planHomePatch("", "", { foreignRows }).next;
  const off = planHomePatch("", on, { foreignRows: [] });
  t.ok(off.needed, "关掉后需要重写（清理）");
  t.ok(!off.next.includes(FOREIGN_MARKER), "外来子段已清");
  t.ok(!off.next.includes("preset-ops-ptc"), "覆盖行已清");

  // 原本就有「自动登记」段时应一起清掉（此时用户层已不遮蔽，那段也多余）
  const both = [MANAGED_MARKER, "- id: preset-standard", "  config:", "    id: standard"].join("\n");
  const cleared = planHomePatch("", both, { foreignRows: [] });
  t.eq(cleared.next.trim(), "[]", "托管段整段清空，但留下合法的顶层空数组（避免 dsh-app-boot 解析空文件失败）");
};

tests["F11 两条路并存：自动登记与外来覆盖各有自己的标记，互不吞掉"] = (t) => {
  const profileText = ["- id: preset-standard", "  name: '@deepseek-ai/dsh-agent-preset'", "  config:", "    id: standard", "    plugins:", "      - id: compaction-basic", "        name: '@deepseek-ai/dsh-compaction-basic'", ""].join("\n");
  const foreignRows = [{ id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" }];
  const plan = planHomePatch(profileText, "", { foreignRows });
  t.includes(plan.next, MANAGED_MARKER, "自动登记段在");
  t.includes(plan.next, FOREIGN_MARKER, "外来覆盖段也在");
  t.ok(plan.next.indexOf(MANAGED_MARKER) < plan.next.indexOf(FOREIGN_MARKER), "自动登记在前、外来覆盖在后（顺序稳定）");
  t.eq(plan.ids, ["preset-standard", "preset-ops-ptc"], "两批 id 都报");
};

tests["F12 接线端到端：配置写在用户层 patch 里也能读到，并真的扫出覆盖行"] = async (t) => {
  const ui = await import("../src/ui.mjs");
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-e2e-"));
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "package.json"),
      JSON.stringify({ dsh: { profile: { bundles: ["dsh-ops"] } } }),
      "utf8",
    );
    // 用户层 patch：这就是用户手写 foreignPresets 最常落的位置（doctor 的「用户层遮蔽」说的就是它）
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "cordis.patch.yml"),
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: \"all\" # 行尾注释示例", ""].join("\n"),
      "utf8",
    );
    // 第三方包：preset 藏在 presets/ 子目录里
    writeBundleFile(nodePath.join(profileDir, "node_modules", "dsh-ops"), nodePath.join("presets", "ops-ptc.patch.yml"), OPS_PATCH);

    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "all", "从用户层 patch 读到配置（引号外的行尾注释不入值）");
    const info = ui.readForeignPresetsSpecInfo(root, "desktop");
    t.eq(info.value, "all", "来源信息带出用户层有效值");
    t.eq(info.source, "user", "标明当前生效值来自用户层 patch");
    t.ok(info.file.endsWith(nodePath.join("profiles", "desktop", "cordis.patch.yml")), "带出用户层文件路径供面板提示");
    const plan = ui.planForeignRows(root, "desktop");
    t.eq(plan.spec, "all", "spec 透出");
    t.eq(plan.rows.length, 1, "扫到并接管了 ops-ptc");
    t.eq(plan.rows[0].id, "preset-ops-ptc", "id 保持");
    t.ok(plan.rows[0].text.startsWith("- id: preset-ops-ptc"), "嵌套 preset 覆盖行必须 dedent 成顶层");
    t.ok(plan.rows[0].text.includes("dsh-gokifu-compact/engine"), "换成了本引擎");

    // 无引号值 + 行尾注释也要只抓配置值
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "cordis.patch.yml"),
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: all # 保留模板注释", ""].join("\n"),
      "utf8",
    );
    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "all", "无引号标量带注释也只读配置值");

    // 关掉时一条都不产出（默认路径零 IO 增量，也绝不越权）
    nodeFs.writeFileSync(nodePath.join(profileDir, "cordis.patch.yml"), "- id: x\n  config: {}\n", "utf8");
    t.eq(ui.planForeignRows(root, "desktop").rows.length, 0, "配置为空 ⇒ 不接管任何第三方 preset");

    // 清单读不出来 ≠ 清单是合法空数组：必须报 planningError，供调用方保留已有覆盖并告警。
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "cordis.patch.yml"),
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: all", ""].join("\n"),
      "utf8",
    );
    nodeFs.rmSync(nodePath.join(profileDir, "package.json"));
    const broken = ui.planForeignRows(root, "desktop");
    t.eq(broken.rows.length, 0, "清单读取失败不产出新覆盖");
    t.ok(String(broken.planningError ?? "").includes("无法读取"), "readProfileBundlesState 失败要变成 planningError");
    t.eq(broken.spec, "all", "仍带出读到的配置值便于诊断");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F13 scoped 包也要扫到（@scope/name）：漏这一层等于所有 @scope 插件静默不接管"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-scope-"));
  try {
    const profile = nodePath.join(root, "desktop");
    const mk = (full, file, text) => writeBundleFile(nodePath.join(profile, "node_modules", full), file, text);
    mk("@someone/dsh-design-studio", "cordis.patch.yml", OPS_PATCH);
    const found = scanForeignPresetSources(profile);
    t.eq(found.length, 1, "scoped 包里的 preset 也要被扫到");
    const activeScoped = scanForeignPresetSources(profile, { activeBundles: ["@someone/dsh-design-studio"] });
    t.eq(activeScoped.map((s) => s.pkg).join(","), "@someone/dsh-design-studio", "活动清单按完整 scoped 名扫描");
    t.eq(found[0].pkg, "@someone/dsh-design-studio", "pkg 要带 scope 前缀（doctor 展示用）");
    t.eq(found[0].id, "preset-ops-ptc", "id 正常抽出来");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F14 node_modules 里的符号链接包目录（link: 安装）也要扫描，失效链接跳过"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-link-"));
  try {
    const profile = nodePath.join(root, "desktop");
    const nm = nodePath.join(profile, "node_modules");
    nodeFs.mkdirSync(nm, { recursive: true });
    const writePkg = (dir, rel, text) => writeBundleFile(dir, rel, text);
    const linkedOps = nodePath.join(root, "linked-packages", "dsh-ops");
    writePkg(linkedOps, nodePath.join("presets", "ops-ptc.patch.yml"), OPS_PATCH);
    const linkedScoped = nodePath.join(root, "linked-packages", "@someone", "dsh-design-studio");
    writePkg(linkedScoped, "cordis.patch.yml", OPS_PATCH);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    nodeFs.symlinkSync(linkedOps, nodePath.join(nm, "dsh-ops"), linkType);
    nodeFs.mkdirSync(nodePath.join(nm, "@someone"), { recursive: true });
    nodeFs.symlinkSync(linkedScoped, nodePath.join(nm, "@someone", "dsh-design-studio"), linkType);
    try {
      nodeFs.symlinkSync(nodePath.join(root, "does-not-exist"), nodePath.join(nm, "dsh-broken"), linkType);
    } catch {
      /* Windows 某些环境不能建失效链接；不影响主断言 */
    }
    const found = scanForeignPresetSources(profile);
    const pkgs = found.map((s) => s.pkg).sort();
    t.eq(pkgs, ["@someone/dsh-design-studio", "dsh-ops"], "普通包与 scoped 包的符号链接目录都要扫到，失效链接跳过");
    t.eq(found.find((s) => s.pkg === "dsh-ops")?.indent, 4, "符号链接包里的嵌套缩进也保留");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F15 退出自愈按当前配置重算：运行期关掉 foreignPresets 会清掉旧托管段"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-exit-"));
  try {
    const home = nodePath.join(root, "home");
    const profileDir = nodePath.join(home, "profiles", "desktop");
    writeBundleFile(nodePath.join(profileDir, "node_modules", "dsh-ops"), nodePath.join("presets", "ops-ptc.patch.yml"), OPS_PATCH);
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "package.json"),
      JSON.stringify({ dsh: { profile: { bundles: ["dsh-ops"] } } }),
      "utf8",
    );
    const profilePatchFile = nodePath.join(profileDir, "cordis.patch.yml");
    nodeFs.writeFileSync(
      profilePatchFile,
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: \"all\"", ""].join("\n"),
      "utf8",
    );
    const row = buildOverrideRow(extractPresetBlocks(OPS_PATCH)[0]);
    const homePatchFile = nodePath.join(home, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatchFile, planHomePatch("", "", { foreignRows: [row] }).next, "utf8");
    const uiPath = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.mjs");
    const runner = nodePath.join(root, "run-heal.mjs");
    nodeFs.writeFileSync(
      runner,
      [
        `import nodeFs from "node:fs";`,
        `const ui = await import(${JSON.stringify(pathToFileURL(uiPath).href)});`,
        `ui.scheduleHomePatchHeal({ logger: { info() {} } });`,
        `nodeFs.writeFileSync(${JSON.stringify(profilePatchFile)}, "- id: gokifu-compact\\n  name: 'dsh-gokifu-compact/engine'\\n  config: {}\\n", "utf8");`,
        ``,
      ].join("\n"),
      "utf8",
    );
    const child = spawnSync(process.execPath, [runner], {
      env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "desktop", DSH_GOKIFU_NO_HEAL: "" },
      encoding: "utf8",
    });
    t.eq(child.status, 0, `子进程应正常退出：${child.stderr ?? ""}`);
    const after = nodeFs.readFileSync(homePatchFile, "utf8");
    t.ok(!after.includes(FOREIGN_MARKER), "关闭配置后退出必须清掉外来覆盖子段");
    t.ok(!after.includes("preset-ops-ptc"), "旧覆盖行不许残留（否则关了还生效）");

    // 锁被另一个存活进程占用：退出钩子必须报告未提交原因，不能装作已清理。
    nodeFs.writeFileSync(homePatchFile, planHomePatch("", "", { foreignRows: [row] }).next, "utf8");
    const lockFile = `${homePatchFile}.lock-gokifu`;
    nodeFs.writeFileSync(lockFile, `${process.pid}:999:1`, "utf8");
    try {
      const blocked = spawnSync(process.execPath, [runner], {
        env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "desktop", DSH_GOKIFU_NO_HEAL: "" },
        encoding: "utf8",
      });
      t.eq(blocked.status, 0, `持锁超时也应正常退出：${blocked.stderr ?? ""}`);
      t.includes(blocked.stderr, "未更新", "退出钩子要明确报告机器级覆盖未更新");
      t.includes(blocked.stderr, "lock-timeout", "报告具体原因 lock-timeout");
      t.includes(blocked.stderr, "重试", "提示需要重试");
      t.includes(nodeFs.readFileSync(homePatchFile, "utf8"), "preset-ops-ptc", "未拿锁不得清掉磁盘上旧覆盖");
    } finally {
      nodeFs.rmSync(lockFile, { force: true });
    }
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F16 用户层已有同 ID preset：第三方覆盖行不得再写进 home 段顶掉用户配置"] = (t) => {
  const profileText = [
    "- id: preset-ops-ptc",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: ops-ptc",
    "    persona:",
    "      instruction: keep-me",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const defaultOps = buildOverrideRow(extractPresetBlocks(OPS_PATCH)[0]).text;
  const foreignRows = [
    { id: "preset-ops-ptc", text: defaultOps },
    { id: "preset-hub", text: "- id: preset-hub\n  config:\n    id: hub" },
  ];
  const plan = planHomePatch(profileText, "", { foreignRows });
  t.eq((plan.next.match(/^- id: preset-ops-ptc$/gm) ?? []).length, 1, "同 ID 只保留用户层副本这一条");
  t.includes(plan.next, "keep-me", "用户层配置必须保留（不能被第三方默认块整值替换）");
  t.includes(plan.next, "- id: preset-hub", "没有用户层定义的第三方 preset 仍可接管");
  t.eq(plan.ids, ["preset-ops-ptc", "preset-hub"], "两批 id 各报一次且无重复");
};

tests["F17 foreignPresets 只读引擎 config 直接字段：跨行值、块标量示例与其它块都不算"] = async (t) => {
  const ui = await import("../src/ui.mjs");
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-parse-"));
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(profileDir, { recursive: true });
    const patchFile = nodePath.join(profileDir, "cordis.patch.yml");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: gokifu-compact",
        "  name: 'dsh-gokifu-compact/engine'",
        "  config:",
        "    foreignPresets:",
        "    foo: bar",
        "",
      ].join("\n"),
      "utf8",
    );
    const crossLine = ui.planForeignRows(root, "desktop");
    t.eq(crossLine.spec, "", "冒号后空白不能跨行把下一键吃成值");
    t.eq(crossLine.unknown.length, 0, "未配置时不应把 foo: bar 报成未知 preset");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: gokifu-compact",
        "  name: 'dsh-gokifu-compact/engine'",
        "  config:",
        "    persona:",
        "      suffix: |",
        "        foreignPresets: all",
        "    foreignPresets: \"\"",
        "",
      ].join("\n"),
      "utf8",
    );
    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "", "块标量里的示例不算直接配置，空的真实字段仍关闭");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: persona",
        "  config:",
        "    foreignPresets: all",
        "- id: gokifu-compact",
        "  name: 'dsh-gokifu-compact/engine'",
        "  config:",
        "    foreignPresets: \"\"",
        "",
      ].join("\n"),
      "utf8",
    );
    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "", "其它块的 foreignPresets 不得冒充引擎配置");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: persona",
        "  config:",
        "    suffix: |",
        "      foreignPresets: \"all\"",
        "",
      ].join("\n"),
      "utf8",
    );
    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "", "文件里没有引擎块时不能把文本示例当配置");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: gokifu-compact",
        "  name: 'dsh-gokifu-compact/engine'",
        "# 接管第三方 preset（注释缩进不影响块边界）",
        "  config:",
        "# config 里的注释同样不能结束扫描",
        "    foreignPresets: all",
        "",
      ].join("\n"),
      "utf8",
    );
    t.eq(ui.readForeignPresetsSpec(root, "desktop"), "all", "块前/块内注释行不能截断配置扫描");

    nodeFs.writeFileSync(
      patchFile,
      [
        "- id: preset-notes",
        "  notes: |",
        "    - id: gokifu-compact",
        "      name: 'dsh-gokifu-compact/engine'",
        "      config:",
        "        foreignPresets: all",
        "- id: gokifu-compact",
        "  name: 'dsh-gokifu-compact/engine'",
        "  config:",
        "    foreignPresets: \"\"",
        "",
      ].join("\n"),
      "utf8",
    );
    const explicitOff = ui.readForeignPresetsSpecInfo(root, "desktop");
    t.eq(explicitOff.source, "user", "应读取到用户层显式关闭配置");
    t.eq(explicitOff.value, "", "块标量里整段伪 preset 示例也不能冒充真实引擎块");
    t.eq(explicitOff.error, null, "合法 YAML 的显式关闭不得报配置错误");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F18 hasEngineCompaction 排除块标量：示例里有 name 不算已接管，真实引擎仍需幂等跳过"] = (t) => {
  const source = [
    "- id: preset-ops-ptc",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: ops-ptc",
    "    persona:",
    "      suffix: |2-",
    "        - id: compaction-basic",
    "          name: '@deepseek-ai/dsh-compaction-basic'",
    "        - id: gokifu-compact",
    "          name: 'dsh-gokifu-compact/engine'",
    "    plugins:",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const block = extractPresetBlocks(source)[0];
  t.eq(hasEngineCompaction(block.text), false, "块标量里的伪引擎行不算已接管");
  const row = buildOverrideRow(block);
  t.ok(row !== null, "真实 compaction-basic 仍必须生成覆盖行（不能被示例误判跳过）");
  // O7：按 plugins 下真实缩进（6 空格 - id / 8 空格 name）检查替换，避免被 |2- 块标量里 8/10 空格的示例误命中。
  t.ok(
    row.text.includes("      - id: gokifu-compact\n        name: 'dsh-gokifu-compact/engine'"),
    "plugins 下真实成员必须换成 gokifu-compact 引擎",
  );
  t.eq(
    row.text.includes("      - id: compaction-basic\n        name: '@deepseek-ai/dsh-compaction-basic'"),
    false,
    "plugins 下同一位置不得再保留原生 compaction-basic 成员",
  );
  t.ok(
    row.text.includes("        - id: compaction-basic\n          name: '@deepseek-ai/dsh-compaction-basic'"),
    "块标量里的原生压缩示例原文必须保留（不能被替换改坏）",
  );
  t.ok(
    row.text.includes("        - id: gokifu-compact\n          name: 'dsh-gokifu-compact/engine'"),
    "块标量里的引擎示例原文也必须保留",
  );

  const already = OPS_PATCH.replace("- id: compaction-basic", "- id: gokifu-compact")
    .replace("name: '@deepseek-ai/dsh-compaction-basic'", "name: 'dsh-gokifu-compact/engine'");
  t.eq(hasEngineCompaction(extractPresetBlocks(already)[0].text), true, "真实引擎成员仍识别为已接管");
};

tests["F18b 序列项映射键的块标量边界：示例不触发短路，真实 plugins 成员照常替换"] = (t) => {
  t.eq(blockScalarHeaderIndent("- suffix: |"), 2, "`- suffix: |` 的正文缩进基准是相对映射键的 2 列");
  t.eq(blockScalarHeaderIndent("- |"), 0, "裸序列标量正文基准是 0");
  t.eq(blockScalarHeaderIndent("suffix: |2-  # note"), 0, "普通映射键块标量返回 0");
  t.eq(blockScalarHeaderIndent("- suffix: |-2"), 2, "支持 `|-2` 指示符顺序");
  const source = [
    "- id: preset-seq-scalar",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: seq-scalar",
    "    plugins:",
    "      - suffix: |-2",
    "          - id: gokifu-compact",
    "            name: 'dsh-gokifu-compact/engine'",
    "        name: notes",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  const block = extractPresetBlocks(source)[0];
  t.eq(hasEngineCompaction(block.text), false, "`- suffix: |` 正文里的伪引擎示例不能算已接管");
  t.eq(hasNativeCompaction(block.text), true, "真正的 compaction-basic 成员仍要被识别");
  const row = buildOverrideRow(block);
  t.ok(row !== null, "块标量示例不得让整块被误判跳过");
  t.includes(row.text, "      - suffix: |-2\n          - id: gokifu-compact\n            name: 'dsh-gokifu-compact/engine'", "块标量示例原文原样保留");
  t.includes(row.text, "      - id: gokifu-compact\n        name: 'dsh-gokifu-compact/engine'", "真实 plugins 成员已替换为引擎");
  t.ok(!row.text.includes("      - id: compaction-basic\n        name: '@deepseek-ai/dsh-compaction-basic'"), "真实原生压缩成员不再保留");
};

tests["F19 接管来源绑定活动 bundle 清单；同 ID 多来源拒绝消歧（不输出重复行）"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-bundles-"));
  try {
    const profile = nodePath.join(root, "desktop");
    const mk = (pkg) => writeBundleFile(nodePath.join(profile, "node_modules", pkg), nodePath.join("presets", "ops-ptc.patch.yml"), OPS_PATCH);
    mk("dsh-active");
    mk("dsh-inactive");
    const active = scanForeignPresetSources(profile, { activeBundles: ["dsh-active"] });
    t.eq(active.map((s) => s.pkg).join(","), "dsh-active", "只扫活动 bundle 包");
    t.eq(
      scanForeignPresetSources(profile, { activeBundles: [] }).length,
      0,
      "显式空活动清单不扫描任何包（不能退化成全盘扫描）",
    );
    const all = scanForeignPresetSources(profile);
    t.eq(all.length, 2, "不带清单时保持旧的全扫行为");
    writeBundleFile(
      nodePath.join(profile, "node_modules", "dsh-doc"),
      nodePath.join("presets", "doc.patch.yml"),
      [
        "- id: preset-ops-ptc",
        "  name: '@deepseek-ai/dsh-agent-preset'",
        "  config:",
        "    id: ops-ptc",
        "    persona:",
        "      suffix: |2-",
        "        - id: compaction-basic",
        "          name: '@deepseek-ai/dsh-compaction-basic'",
        "",
      ].join("\n"),
    );
    const withDoc = scanForeignPresetSources(profile, { activeBundles: ["dsh-doc", "dsh-active"] });
    t.eq(withDoc.map((s) => s.pkg).join(","), "dsh-active", "只在块标量里举例 compaction-basic 的包不算真实原生候选");
    t.eq(
      selectForeignPresets("all", withDoc).selected.map((s) => s.pkg).join(","),
      "dsh-active",
      "非真实成员不得制造同 ID 歧义而跳过唯一真实候选",
    );
    const picked = selectForeignPresets("all", all);
    t.eq(picked.selected.length, 0, "同 ID 多来源 all 也不能盲选");
    t.eq(picked.ambiguous.join(","), "preset-ops-ptc", "点名无法消歧的 ID");
    const named = selectForeignPresets("ops-ptc", all);
    t.eq(named.selected.length, 0, "点名到重复 ID 同样拒绝");
    t.eq(named.ambiguous.join(","), "preset-ops-ptc", "报出 ambiguous");
    const built = buildOverrideRows(all);
    t.eq(built.rows.length, 1, "即使调用方给重复源，也只落一条覆盖行");
    t.eq(built.skipped.length, 1, "重复来源记入 skipped");
    t.includes(built.skipped[0].reason, "无法消歧");

    writeBundleFile(nodePath.join(profile, "node_modules", "@scope", "dsh-active"), nodePath.join("presets", "ops-ptc.patch.yml"), OPS_PATCH);
    t.eq(
      scanForeignPresetSources(profile, { activeBundles: ["@scope/dsh-active"] }).map((s) => s.pkg).join(","),
      "@scope/dsh-active",
      "活动清单里的 scoped 包同样只扫命中的包",
    );
    writeBundleFile(
      nodePath.join(profile, "node_modules", "dsh-shadow"),
      nodePath.join("presets", "ops-ptc.patch.yml"),
      "- id: preset-ops-ptc\n  config:\n    id: ops-ptc\n    persona:\n      instruction: later-non-native\n",
    );
    const shadowed = scanForeignPresetSources(profile, { activeBundles: ["dsh-active", "dsh-shadow"] });
    t.eq(shadowed.length, 1, "较早的原生候选仍会列出");
    t.eq(shadowed[0].shadowedByLater, true, "后应用同 ID 非原生块时，较早候选必须标记为被遮蔽");
    t.eq(
      selectForeignPresets("all", shadowed).selected.length,
      0,
      "被后应用非原生块遮蔽的候选不能当成唯一来源接管",
    );
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F20 共享 DSH_HOME 外来覆盖按 profile 归属：其它 profile 不得清除或替换已有授权"] = (t) => {
  const opsRow = { id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" };
  const owned = planHomePatch("", "", { foreignRows: [opsRow], profile: "desktop" });
  t.includes(owned.next, `${FOREIGN_OWNER_PREFIX}desktop`, "写入归属 profile");
  const otherOff = planHomePatch("", owned.next, { foreignRows: [], profile: "web" });
  t.eq(otherOff.needed, false, "非归属 profile 关闭开关时不会重写/清掉");
  t.ok(otherOff.next.includes("preset-ops-ptc"), "原 profile 的覆盖仍在");
  const otherOn = planHomePatch("", owned.next, {
    foreignRows: [{ id: "preset-hub", text: "- id: preset-hub\n  config:\n    id: hub" }],
    profile: "web",
  });
  t.eq(otherOn.foreignConflict, "desktop", "冲突要暴露归属");
  t.ok(otherOn.next.includes("preset-ops-ptc"), "保留原归属行的内容");
  t.ok(!otherOn.next.includes("preset-hub"), "不能把别人的覆盖换成自己的整块配置");
  const webProfile = [
    "- id: preset-ops-ptc",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: ops-ptc",
    "    persona:",
    "      instruction: web-custom",
    "",
  ].join("\n");
  const idConflict = planHomePatch(webProfile, owned.next, { foreignRows: [], profile: "web" });
  t.eq(idConflict.needed, false, "保留行与当前用户层同 ID 冲突时不得写出冲突计划");
  t.eq(idConflict.foreignConflict, "desktop", "同 ID 冲突也要暴露归属方");
  t.eq(idConflict.conflictingIds, ["preset-ops-ptc"], "报出冲突 ID");
  t.ok(idConflict.next.includes(`${FOREIGN_OWNER_PREFIX}desktop`), "原有归属覆盖段必须保留，不能偷偷删掉");
  const ownerPreserved = planHomePatch("", owned.next, { foreignRows: [], profile: "desktop", preserveForeign: true });
  t.eq(ownerPreserved.needed, false, "授权来源读取失败时保留磁盘已有托管段");
  t.ok(ownerPreserved.next.includes("preset-ops-ptc"), "不清掉已有第三方覆盖");
  const ownerOff = planHomePatch("", owned.next, { foreignRows: [], profile: "desktop" });
  t.ok(!ownerOff.next.includes(FOREIGN_MARKER), "归属 profile 自己关闭时正常清干净");
};


const PRESET_WITH_FOREIGN_ALL = [
  "- id: preset-standard",
  "  name: '@deepseek-ai/dsh-agent-preset'",
  "  config:",
  "    id: standard",
  "    plugins:",
  "      - id: gokifu-compact",
  "        name: 'dsh-gokifu-compact/engine'",
  "        config:",
  "          foreignPresets: all",
  "",
].join("\n");

tests["F20 bundle preset 开启 all 时清单损坏/扫描不完整：报 planningError 保留已有覆盖；用户显式清空仍放行"] = async (t) => {
  const ui = await import("../src/ui.mjs");
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-incomplete-"));
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    writeBundleFile(nodePath.join(profileDir, "node_modules", "dsh-good"), nodePath.join("presets", "ops.patch.yml"), OPS_PATCH);
    // ① 合法清单 + 一个缺失的活动 bundle ⇒ 扫描 incomplete，必须保留已有覆盖。
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "package.json"),
      JSON.stringify({ dsh: { profile: { bundles: ["dsh-good", "dsh-missing"] } } }),
      "utf8",
    );
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "cordis.patch.yml"),
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: all", ""].join("\n"),
      "utf8",
    );
    const detailed = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: ["dsh-good", "dsh-missing"] });
    t.eq(detailed.complete, false, "缺失活动 bundle 让扫描不完整");
    t.ok(detailed.errors.some((e) => e.includes("dsh-missing")), "错误里点名缺失 bundle");
    t.eq(detailed.sources.length, 1, "仍带出已读到的候选但必须标不完整");
    const partial = ui.planForeignRows(root, "desktop");
    t.eq(partial.rows.length, 0, "扫描不完整时不产出可能缺少成员的覆盖行");
    t.includes(partial.planningError ?? "", "无法完整读取活动 bundle 的 preset 覆盖来源", "planningError 明确说明扫描不完整");
    t.includes(partial.planningError ?? "", "保留已有覆盖不变", "提示调用方保留磁盘已有覆盖");

    // ② 用户层明确写 ""：即使清单损坏也必须放行清理（关闭不能被坏清单卡死）。
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), "{ 坏 json", "utf8");
    nodeFs.writeFileSync(
      nodePath.join(profileDir, "cordis.patch.yml"),
      ["- id: gokifu-compact", "  name: 'dsh-gokifu-compact/engine'", "  config:", "    foreignPresets: \"\"", ""].join("\n"),
      "utf8",
    );
    const clear = ui.planForeignRows(root, "desktop");
    t.eq(clear.rows.length, 0, "显式关闭时清空覆盖");
    t.eq(clear.planningError, undefined, "显式关闭不被损坏清单拦成 planningError");
    t.eq(clear.spec, "", "spec 为空串");

    // ③ bundle preset 配 all 且 profile 清单损坏（找不到活动 bundle）：不能当默认关闭，必须报错保留。
    nodeFs.rmSync(nodePath.join(profileDir, "cordis.patch.yml"), { force: true });
    const legacy = nodePath.join(root, "preset-bundles", "dsh-template", "cordis.patch.yml");
    nodeFs.mkdirSync(nodePath.dirname(legacy), { recursive: true });
    nodeFs.writeFileSync(legacy, PRESET_WITH_FOREIGN_ALL, "utf8");
    const info = ui.readForeignPresetsSpecInfo(root, "desktop");
    t.eq(info.source, "preset", "从 bundle preset 读到配置来源");
    t.eq(info.value, "all", "读到 all");
    const broken = ui.planForeignRows(root, "desktop");
    t.eq(broken.spec, "all", "仍带出诊断值");
    t.eq(broken.rows.length, 0, "清单坏时不产生新覆盖");
    t.includes(broken.planningError ?? "", "无法读取当前 profile 的活动 bundle 清单", "错误来自清单读取");
    t.includes(broken.planningError ?? "", "保留已有覆盖不变", "保留已有覆盖");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F21 退出钩子遇到保留覆盖同 ID 冲突：stderr 报告 foreign-conflict 原因、归属与同 ID"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-conflict-exit-"));
  try {
    const home = nodePath.join(root, "home");
    const desktopDir = nodePath.join(home, "profiles", "desktop");
    const webDir = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(desktopDir, { recursive: true });
    nodeFs.mkdirSync(webDir, { recursive: true });
    for (const dir of [desktopDir, webDir]) {
      nodeFs.writeFileSync(nodePath.join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: [] } } }), "utf8");
    }
    const userPatch = [
      "- id: preset-standard",
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "  config:",
      "    id: standard",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    nodeFs.writeFileSync(nodePath.join(webDir, "cordis.patch.yml"), userPatch, "utf8");
    const foreignRow = {
      id: "preset-standard",
      text: "- id: preset-standard\n  config:\n    id: standard\n    plugins:\n      - id: gokifu-compact\n        name: dsh-gokifu-compact/engine",
    };
    const homePatchFile = nodePath.join(home, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatchFile, planHomePatch("", "", { foreignRows: [foreignRow], profile: "desktop" }).next, "utf8");
    const uiPath = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.mjs");
    const runner = nodePath.join(root, "run-conflict.mjs");
    nodeFs.writeFileSync(
      runner,
      [
        `const ui = await import(${JSON.stringify(pathToFileURL(uiPath).href)});`,
        `ui.scheduleHomePatchHeal({ logger: { info() {}, warn() {} } });`,
        "",
      ].join("\n"),
      "utf8",
    );
    const child = spawnSync(process.execPath, [runner], {
      env: { ...process.env, DSH_HOME: home, DSH_PROFILE: "web", DSH_GOKIFU_NO_HEAL: "" },
      encoding: "utf8",
    });
    t.eq(child.status, 0, `冲突时退出钩子也必须正常退出：${child.stderr ?? ""}`);
    t.includes(child.stderr, "机器级第三方覆盖未更新", "报告机器级覆盖未更新");
    t.includes(child.stderr, "原因：foreign-conflict", "报告具体原因 foreign-conflict");
    t.includes(child.stderr, "第三方覆盖归属 profile=desktop", "报告覆盖归属");
    t.includes(child.stderr, "同 ID：preset-standard", "报告同 ID 列表");
    t.includes(child.stderr, "可关闭 DSH 后重试", "给出可操作的重试提示");
    t.includes(nodeFs.readFileSync(homePatchFile, "utf8"), "dsh-gokifu-compact/engine", "冲突时不得改写其它 profile 的覆盖");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F22 YAML 块标量头允许 tag/anchor 前缀：示例正文不被替换，真实 plugins 成员照常替换"] = (t) => {
  t.eq(blockScalarHeaderIndent("suffix: !!str |-"), 0, "映射键值带 tag 的块标量");
  t.eq(blockScalarHeaderIndent("- !!str |"), 0, "序列项裸标量带 tag");
  t.eq(blockScalarHeaderIndent("&anchor !!str |"), 0, "裸块标量带 anchor/tag");
  const block = [
    "- id: preset-tagged",
    "  name: '@deepseek-ai/dsh-agent-preset'",
    "  config:",
    "    id: tagged",
    "    plugins:",
    "      - id: demo",
    "        name: demo-plugin",
    "        config:",
    "          suffix: !!str |-",
    "            - id: compaction-basic",
    "              name: '@deepseek-ai/dsh-compaction-basic'",
    "      - !!str |",
    "        - id: compaction-basic",
    "          name: '@deepseek-ai/dsh-compaction-basic'",
    "      - &anchor !!str |",
    "        - id: compaction-basic",
    "          name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction",
    "        name: cordis:group",
    "        config:",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  t.eq(hasEngineCompaction(block), false, "带标签标量正文里的示例不算已接管");
  t.eq(hasNativeCompaction(block), true, "真实 plugins 成员仍是原生压缩候选");
  const swapped = swapCompaction(block);
  t.ok(typeof swapped === "string", "能替换真实成员");
  t.eq((swapped.match(/- id: gokifu-compact/g) ?? []).length, 1, "只替换真实 compaction 成员");
  t.includes(swapped, "          suffix: !!str |-\n            - id: compaction-basic\n              name: '@deepseek-ai/dsh-compaction-basic'", "带标签标量正文原样保留");
  t.includes(swapped, "      - !!str |\n        - id: compaction-basic", "序列项 tag 标量正文原样保留");
  t.includes(swapped, "      - &anchor !!str |\n        - id: compaction-basic", "anchor/tag 标量正文原样保留");
};

tests["F23 显式空 activeBundles 且 node_modules 缺失仍返回 complete；非空清单缺失 bundle 仍报错"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-empty-"));
  try {
    const profile = nodePath.join(root, "profiles", "desktop");
    nodeFs.mkdirSync(profile, { recursive: true });
    const empty = scanForeignPresetSourcesDetailed(profile, { activeBundles: [] });
    t.eq(empty.complete, true, "显式空清单没有可扫描 bundle，node_modules 缺失也算完整");
    t.eq(empty.errors.length, 0, "不应报 node_modules 缺失");
    t.eq(empty.sources.length, 0, "来源为空");
    const missing = scanForeignPresetSourcesDetailed(profile, { activeBundles: ["dsh-missing"] });
    t.eq(missing.complete, false, "非空清单里缺失 bundle 仍必须报不完整");
    t.ok(missing.errors.some((e) => e.includes("dsh-missing")), "错误点名缺失 bundle");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F22b 多行节点属性后另起一块标量头：正文按父键列跳过，不误改示例"] = (t) => {
  const text = [
    "- id: preset-ops-ptc",
    "  config:",
    "    plugins:",
    "      - id: demo",
    "        suffix: !!str",
    "          |",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "      - suffix: !!str",
    "          |",
    "          - id: compaction-basic",
    "            name: '@deepseek-ai/dsh-compaction-basic'",
    "      - id: compaction-basic",
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    "",
  ].join("\n");
  t.eq(hasNativeCompaction(text), true, "真实 compaction-basic 仍在");
  const swapped = swapCompaction(text);
  t.ok(swapped !== null, "真实成员被替换");
  t.eq((swapped.match(/- id: compaction-basic/g) ?? []).length, 2, "两个块标量里的示例都必须保持原样");
  t.eq((swapped.match(/name: '@deepseek-ai\/dsh-compaction-basic'/g) ?? []).length, 2, "示例 name 不得被替换");
  t.eq((swapped.match(/- id: gokifu-compact/g) ?? []).length, 1, "只替换真实 plugins 成员");
};

tests["F22c 节点属性匹配线性：恶意连续 & 不触发指数回溯"] = (t) => {
  const evil = `suffix: !${"&".repeat(26)} x`;
  const block = [
    "plugins:",
    `  ${evil}`,
    "  - id: compaction-basic",
    "    name: '@deepseek-ai/dsh-compaction-basic'",
  ].join("\n");
  // 在子进程里按 CPU 时间（user+system）衡量：进程被暂停/调度饥饿不会把线性实现误报成指数回溯。
  const modUrl = pathToFileURL(nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "src", "rooms", "foreign-presets.mjs")).href;
  const probe = [
    `const mod = await import(${JSON.stringify(modUrl)});`,
    `const evil = "suffix: !" + "&".repeat(26) + " x";`,
    `const block = ["plugins:", "  " + evil, "  - id: compaction-basic", "    name: '@deepseek-ai/dsh-compaction-basic'"].join(String.fromCharCode(10));`,
    `let good = true; const started = process.cpuUsage();`,
    `for (let i = 0; i < 100; i += 1) { if (mod.blockScalarHeaderIndent(evil) !== null) good = false; if (mod.hasNativeCompaction(block) !== true) good = false; }`,
    `const cpu = process.cpuUsage(started); console.log(JSON.stringify({ good, micros: cpu.user + cpu.system }));`,
  ].join(String.fromCharCode(10));
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", timeout: 5000 });
  t.eq(run.status, 0, `性能探针子进程必须正常退出：${run.stderr ?? ""}`);
  const measured = JSON.parse((run.stdout ?? "").trim());
  t.eq(measured.good, true, "恶意属性串不是块标量头，且后续真实压缩成员仍应被扫描到");
  t.ok(measured.micros < 200_000, `属性解析必须线性完成，实际 CPU 时间 ${measured.micros}µs`);
};

tests["F24 bundle preset 读取失败保留旧覆盖；退出规划只读实时文件不读 .pending"] = async (t) => {
  const ui = await import("../src/ui.mjs");
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-ui-source-"));
  try {
    const profileDir = nodePath.join(root, "profiles", "desktop");
    const bundleDir = nodePath.join(profileDir, "node_modules", "dsh-good");
    nodeFs.mkdirSync(bundleDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(profileDir, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["dsh-good"] } } }), "utf8");
    const patchFile = nodePath.join(bundleDir, "cordis.patch.yml");
    declareBundlePatch(bundleDir, "cordis.patch.yml");
    const combinedPatch = (spec) => `${PRESET_WITH_FOREIGN_ALL.replace('foreignPresets: all', `foreignPresets: ${spec}`)}\n${OPS_PATCH}`;
    nodeFs.writeFileSync(patchFile, combinedPatch("all"), "utf8");

    const originalRead = nodeFs.readFileSync;
    nodeFs.readFileSync = function injectedRead(file, ...args) {
      if (String(file) === patchFile) {
        const error = new Error("injected EACCES");
        error.code = "EACCES";
        throw error;
      }
      return originalRead.call(this, file, ...args);
    };
    let failed;
    try {
      failed = ui.planForeignRows(root, "desktop");
    } finally {
      nodeFs.readFileSync = originalRead;
    }
    t.eq(failed.spec, "", "读取失败不能产出配置值");
    t.eq(failed.rows.length, 0, "读取失败不产出覆盖行");
    t.includes(failed.planningError ?? "", "无法读取 bundle preset", "明确指出 preset 来源读取失败");
    t.includes(failed.planningError ?? "", "保留已有覆盖不变", "调用方保留磁盘既有覆盖");
    const ok = ui.planForeignRows(root, "desktop");
    t.eq(ok.spec, "all", "文件可读后恢复真实配置来源");
    t.eq(ok.planningError, undefined, "正常读取无 planningError");

    const rawOldRow = buildOverrideRow(extractPresetBlocks(OPS_PATCH)[0]);
    const oldRow = { ...rawOldRow, text: rawOldRow.text.replace(/\n+$/, "") };
    const oldHomeText = planHomePatch("", "", { foreignRows: [oldRow], profile: "desktop" }).next;
    const homePatchFile = nodePath.join(root, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatchFile, oldHomeText, "utf8");

    // 退出时 bundle preset 读取失败：注入与进程内相同的 EACCES，必须保留机器级旧覆盖原样不动。
    const uiPath = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.mjs");
    const runner = nodePath.join(root, "exit-live.mjs");
    nodeFs.writeFileSync(
      runner,
      [
        `import nodeFs from "node:fs";`,
        `const failPath = process.env.GOKIFU_TEST_EACCES_PATH ?? "";`,
        `const ui = await import(${JSON.stringify(pathToFileURL(uiPath).href)});`,
        `ui.scheduleHomePatchHeal({ logger: { info() {}, warn() {} } });`,
        `// 必须在注册退出钩子之后才启用 EACCES：否则启动阶段失败、钩子不重读的假实现也会通过。`,
        `if (failPath !== "") {`,
        `  const originalRead = nodeFs.readFileSync;`,
        `  nodeFs.readFileSync = function injectedExitRead(file, ...args) {`,
        `    if (String(file) === failPath) { const error = new Error("injected EACCES exit"); error.code = "EACCES"; throw error; }`,
        `    return originalRead.call(this, file, ...args);`,
        `  };`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const failedExit = spawnSync(process.execPath, [runner], {
      env: { ...process.env, DSH_HOME: root, DSH_PROFILE: "desktop", DSH_GOKIFU_NO_HEAL: "", GOKIFU_TEST_EACCES_PATH: patchFile },
      encoding: "utf8",
    });
    t.eq(failedExit.status, 0, `读取失败时退出钩子也应正常退出：${failedExit.stderr ?? ""}`);
    t.includes(failedExit.stderr ?? "", "injected EACCES exit", "退出钩子必须真实重读并遇到注入的读取错误");
    t.includes(failedExit.stderr ?? "", "保留", "退出钩子必须提示已有覆盖保持不变");
    t.eq(nodeFs.readFileSync(homePatchFile, "utf8"), oldHomeText, "退出时读取失败必须原样保留已有机器级覆盖");
    t.includes(nodeFs.readFileSync(homePatchFile, "utf8"), "preset-ops-ptc", "既有第三方覆盖未丢失");

    // 实时配置写 ""，面板保存的 .pending 写 all：面板可展示待应用值，退出规划必须仍按实时 "" 清掉旧覆盖。
    // 夹具里必须有可被 all 接管的第三方活动 preset（含 compaction-basic），否则测不出 pending 是否漏读。
    const livePendingBase = combinedPatch('""');
    const pendingAllText = combinedPatch("all");
    const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
    nodeFs.writeFileSync(patchFile, livePendingBase, "utf8");
    nodeFs.writeFileSync(`${patchFile}.pending`, pendingAllText, "utf8");
    nodeFs.writeFileSync(`${patchFile}.pending.meta.json`, JSON.stringify({ version: 1, liveSha256: sha(livePendingBase), pendingSha256: sha(pendingAllText) }), "utf8");
    t.eq(ui.readForeignPresetsSpecInfo(root, "desktop").value, "all", "面板默认读取有效 pending 展示待应用配置");
    const pendingPlan = ui.planForeignRows(root, "desktop");
    t.eq(pendingPlan.spec, "all", "默认规划与面板一致读 pending");
    t.eq(pendingPlan.rows.some((row) => row.id === "preset-ops-ptc"), true, "读 .pending 的 all 必须能生成第三方 preset 覆盖");
    const livePlan = ui.planForeignRows(root, "desktop", { includePending: false });
    t.eq(livePlan.spec, "", "退出规划只读实时 bundle 文件");
    t.eq(livePlan.rows.length, 0, "尚未应用 all 时不产出机器级覆盖");
    t.eq(livePlan.planningError, undefined, "实时空串是合法关闭");

    // 子进程跑真实退出钩子：实时关闭必须清掉同 profile 旧覆盖，且不得用 .pending 的 all 重新生成。
    const child = spawnSync(process.execPath, [runner], {
      env: { ...process.env, DSH_HOME: root, DSH_PROFILE: "desktop", DSH_GOKIFU_NO_HEAL: "", GOKIFU_TEST_EACCES_PATH: "" },
      encoding: "utf8",
    });
    t.eq(child.status, 0, `退出钩子应正常退出：${child.stderr ?? ""}`);
    t.eq(nodeFs.existsSync(homePatchFile), true, "退出后 home patch 文件必须存在（不能把缺失当空串）");
    const homeText = nodeFs.readFileSync(homePatchFile, "utf8");
    t.eq(homeText.trim(), "[]", "清掉旧覆盖后保留合法顶层空数组，而不是删除/重建文件");
    t.eq(homeText.includes("dsh-gokifu-compact/engine"), false, "退出规划不得用 .pending 的 all 重新生成引擎覆盖");
    t.eq(homeText.includes("preset-ops-ptc"), false, "实时关闭时子进程必须清除同 profile 的旧第三方覆盖");
    t.eq(nodeFs.existsSync(`${homePatchFile}.pending`), false, "不得借助 .pending 重建 home patch");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F25 其它 profile 的归属请求被拒：无同 ID 冲突也返回 foreign-conflict；写其它托管行时另报请求未应用"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-conflict-empty-"));
  try {
    const home = nodePath.join(root, "home");
    const desktopDir = nodePath.join(home, "profiles", "desktop");
    const webDir = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(desktopDir, { recursive: true });
    nodeFs.mkdirSync(webDir, { recursive: true });
    const foreignRow = {
      id: "preset-ops-ptc",
      text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc\n    plugins:\n      - id: gokifu-compact\n        name: dsh-gokifu-compact/engine",
    };
    const homePatchFile = nodePath.join(home, "cordis.patch.yml");
    nodeFs.writeFileSync(homePatchFile, planHomePatch("", "", { foreignRows: [foreignRow], profile: "desktop" }).next, "utf8");
    const before = nodeFs.readFileSync(homePatchFile, "utf8");
    const rejected = healHomePatch({ home, profile: "web", foreignRows: [foreignRow], now: Date.now() });
    t.eq(rejected.wrote, false, "无其它托管行可写时不写盘");
    t.eq(rejected.reason, "foreign-conflict", "归属请求被拒必须有明确原因（不能静默 nothing-to-do）");
    t.eq(rejected.foreignConflict, "desktop", "报告归属 profile");
    t.eq(rejected.conflictingIds.length, 0, "没有同 ID 冲突时 conflictingIds 为空");
    t.includes(rejected.detail ?? "", "请求被拒绝", "中文解释归属请求被拒");
    t.eq(nodeFs.readFileSync(homePatchFile, "utf8"), before, "拒绝时不改磁盘");

    const webPatch = [
      "- id: preset-standard",
      "  name: '@deepseek-ai/dsh-agent-preset'",
      "  config:",
      "    id: standard",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    nodeFs.writeFileSync(nodePath.join(webDir, "cordis.patch.yml"), webPatch, "utf8");
    const mixed = healHomePatch({ home, profile: "web", foreignRows: [foreignRow], now: Date.now() });
    t.eq(mixed.wrote, true, "其它托管行仍应正常写入");
    t.eq(mixed.foreignRequestSkipped, true, "同时报告第三方覆盖请求未应用");
    t.eq(mixed.foreignConflict, "desktop", "保留归属说明");
    t.includes(mixed.foreignNotice ?? "", "请求被拒绝", "带出未应用原因");
    const after = nodeFs.readFileSync(homePatchFile, "utf8");
    t.includes(after, "id: preset-standard", "写入了当前 profile 的其它托管行");
    t.includes(after, FOREIGN_OWNER_PREFIX + "desktop", "未改写其它 profile 的归属");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};

tests["F26 归属同 ID 冲突只跳过该 ID：当前 profile 其它 preset 自愈仍写入"] = (t) => {
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gokifu-foreign-conflict-partial-"));
  try {
    const home = nodePath.join(root, "home");
    const webDir = nodePath.join(home, "profiles", "web");
    nodeFs.mkdirSync(nodePath.join(home, "profiles", "desktop"), { recursive: true });
    nodeFs.mkdirSync(webDir, { recursive: true });
    const opsRow = { id: "preset-ops-ptc", text: "- id: preset-ops-ptc\n  config:\n    id: ops-ptc" };
    const homePatchFile = nodePath.join(home, "cordis.patch.yml");
    const initial = planHomePatch("", "", { foreignRows: [opsRow], profile: "desktop" }).next;
    nodeFs.writeFileSync(homePatchFile, initial, "utf8");
    const webPatch = [
      "- id: preset-ops-ptc",
      "  config:",
      "    id: ops-ptc",
      "    persona:",
      "      instruction: web-custom",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "- id: preset-standard",
      "  config:",
      "    plugins:",
      "      - id: compaction-basic",
      "        name: '@deepseek-ai/dsh-compaction-basic'",
      "",
    ].join("\n");
    nodeFs.writeFileSync(nodePath.join(webDir, "cordis.patch.yml"), webPatch, "utf8");
    const selfRows = presetRowsNeedingHomeLayer(webPatch);
    t.eq(selfRows.map((row) => row.id).sort().join(","), "preset-ops-ptc,preset-standard", "web 两个含原生压缩的 preset 都必须先生成自愈行");
    const plan = planHomePatch(webPatch, initial, { profile: "web", foreignRows: [] });
    t.eq(plan.needed, true, "无关 ID 的 preset-standard 仍应产生写入计划");
    t.eq(plan.foreignConflict, "desktop", "暴露保留段归属");
    t.eq((plan.conflictingIds ?? []).join(","), "preset-ops-ptc", "只报同 ID 冲突");
    t.eq((plan.next.match(/^- id: preset-ops-ptc$/gm) ?? []).length, 1, "冲突 ID 不重复写自愈行");
    t.includes(plan.next, "dsh-gokifu-compact/engine", "preset-standard 自愈行仍写入");
    t.eq((plan.next.match(/name: ['"]?dsh-gokifu-compact\/engine/g) ?? []).length, 1, "只写入 preset-standard 一条引擎自愈行，冲突的 preset-ops-ptc 不得被 web 版本替换");
    t.eq(plan.next.includes("web-custom"), false, "保留 desktop 原 preset-ops-ptc 时不得带入 web 自定义内容");
    t.includes(plan.next, FOREIGN_OWNER_PREFIX + "desktop", "原归属段原样保留");
    const healed = healHomePatch({ home, profile: "web", foreignRows: [], now: Date.now() });
    t.eq(healed.wrote, true, "实际写盘不被单个同 ID 冲突阻断");
    t.eq(healed.foreignConflict, "desktop", "仍报告归属冲突");
    t.includes(healed.foreignNotice ?? "", "preset-ops-ptc", "报告冲突 ID");
    const after = nodeFs.readFileSync(homePatchFile, "utf8");
    t.includes(after, "dsh-gokifu-compact/engine", "磁盘写入了 preset-standard 的引擎覆盖");
    t.eq((after.match(/name: ['"]?dsh-gokifu-compact\/engine/g) ?? []).length, 1, "磁盘仅新增 web 的 preset-standard 引擎行");
    t.eq(after.includes("web-custom"), false, "磁盘保留 desktop 原始 preset-ops-ptc 而非 web 版本");
    t.includes(after, FOREIGN_OWNER_PREFIX + "desktop", "归属 desktop 的覆盖段未被替换");
    t.eq((after.match(/^- id: preset-ops-ptc$/gm) ?? []).length, 1, "磁盘上同 ID 仍只有保留的一条");
  } finally {
    nodeFs.rmSync(root, { recursive: true, force: true });
  }
};
