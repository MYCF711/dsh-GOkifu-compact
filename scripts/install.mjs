/**
 * install.mjs —— 一条命令让 dsh-gokifu-compact 接管压缩后端（不需要手改任何 YAML）
 *
 * 为什么必须改 preset 文件：DSH 的压缩后端是挂在 **agent preset 的 compaction group 里**
 * 的一行（`@deepseek-ai/dsh-compaction-basic`）。那是 preset 的 `config.plugins` 数组内部，
 * 不是 loader 顶层条目 —— profile 级 / bundle 级的 patch 打不到它
 * （`applyEntryPatches` 只递归 `group: true` 且 `config` 为数组的条目，而 preset 的 plugins
 * 是 `config.plugins`；实测记录见 docs/DSH-技术测绘.md §7.6）。
 *
 * 这个脚本就是替你改那一行，并且：
 *   · 自动找 profile / preset（把 preset 里所有 `- id: compaction-basic` 块换掉）
 *   · 改之前备份（`*.bak-before-gokifu-<ts>`），`revert` 一键还原
 *   · `--dry-run` 只打印不写盘
 *   · 幂等：判「链接解析后的真实目录是不是本目录」，不是判「字符串/键存不存在」；
 *     指向别处、断链、指到不存在的目录 —— 一律重建 + 改写依赖声明（旧值先备份）
 *   · 双模式：从仓库跑（建/修 junction + 依赖声明）/ 从已装的链接跑（判定为安装态，跳过链接）
 *   · 复制安装（node_modules 里是真实目录，例如从 npm registry 装的）不动它的依赖声明
 *
 * 用法：
 *   dsh-gokifu-compact install [--profile desktop] [--preset personal-assistant] [--dry-run]
 *   dsh-gokifu-compact revert  [--profile desktop]
 *
 * 兼容：`node test/install.mjs` 仍然可用（薄封装到这个文件）。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { createDirLink, inspectSpec, realPathOrNull, removeDirLink, samePath, statLink, toLinkSpec } from "./link-path.mjs";
import { createBlockScalarTracker } from "../src/rooms/yaml-block-scalar.mjs";
import { PKG_NAME, ENTRY_ID, replaceCompactionBlock, replaceAllCompactionBlocks, replaceEngineBlockRaw, engineBlock, parseEngineBlock, renderEngineBlock, rewriteEngineName, rewriteEngineNamesDetailed, KEY_COMMENTS } from "../src/rooms/preset-format.mjs";

// ★ A2-1（2026-10-30）：preset 块格式的唯一事实已搬到 src/rooms/preset-format.mjs（R13 子房间）。
//   这里保留**同名兼容再导** —— test/ui.test.mjs、test/ui-config.test.mjs、test/install-link.test.mjs
//   都从 scripts/install.mjs 取这些符号；删掉这行不会让文件加载失败，而是让 ui(38/16)/
//   ui-config(8/5)/ui-security(19/6) 在**运行期**红（导入得 undefined，不是 SyntaxError）。
export { PKG_NAME, ENTRY_ID, replaceCompactionBlock, replaceEngineBlockRaw, engineBlock, parseEngineBlock, renderEngineBlock, KEY_COMMENTS };
export { rewriteEngineName };

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
/**
 * 安装源目录 —— 只能来自**可靠事实**（脚本自己所在的真实目录），不许从包名猜目录名。
 *
 * 为什么写这段：v0.4.0 改名那次，profile 里被写成
 * `link:D:/fixture/projects/dsh-gokifu-compact` —— 那是**跟着包名猜出来的目录**，
 * 真实目录一直叫 `dsh-chess-context`。重装时 pnpm 对不存在的 link 目标只打一行 WARN，
 * **退出码 0、且不建任何链接** ⇒「重装即坏」是静默的（本轮实测见 docs/草稿 §S10a 证据）。
 * realpath 同时解决两件事：从 junction 里跑（安装态）时拿回真身；路径大小写被规范化。
 */
export const PROJECT_DIR = realPathOrNull(nodePath.resolve(HERE, "..")) ?? nodePath.resolve(HERE, "..");

export function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("--") ? args.shift() : "install";
  const get = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  return {
    command,
    dryRun: args.includes("--dry-run"),
    profile: get("profile", process.env.DSH_PROFILE ?? "desktop"),
    preset: get("preset", ""),
    dshHome: get(
      "home",
      process.env.DSH_HOME ?? nodePath.join(process.env.USERPROFILE ?? process.env.HOME ?? ".", "DeepSeek Harness", "home"),
    ),
    log: args.includes("--quiet") ? () => {} : (...m) => console.log(...m),
  };
}

function installedLocation(dshHome, profile) {
  const profilePkg = nodePath.join(dshHome, "profiles", profile, "node_modules", PKG_NAME);
  // 旧写法 `nodePath.resolve(profilePkg) === PROJECT_DIR` 不跟随链接：拿 junction 自己的路径
  // 去比真实仓库路径，永远不相等 —— 判定必须用 realpath。
  const real = realPathOrNull(profilePkg);
  return real !== null && samePath(real, PROJECT_DIR);
}

/** 读 profile 的 `dsh.profile.bundles[]`；任何异常都当成「没有」（发现函数不许抛）。 */
function readProfileBundles(profileDir) {
  const file = nodePath.join(profileDir, "package.json");
  try {
    if (!nodeFs.existsSync(file)) return [];
    const pkg = JSON.parse(nodeFs.readFileSync(file, "utf8"));
    const bundles = pkg?.dsh?.profile?.bundles;
    return Array.isArray(bundles) ? bundles.filter((b) => typeof b === "string" && b.trim() !== "") : [];
  } catch {
    return [];
  }
}

/** 读文本；不存在 / 不是文件 / 读失败 ⇒ null（发现函数不许抛）。 */
function readTextOrNull(file) {
  try {
    return nodeFs.existsSync(file) ? nodeFs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * 找含压缩后端的 preset 文件，**两代兼容**（W4，2026-11-01）。
 *
 * 新版 DSH（0.2.1-rc.5）**没有 `<$DSH_HOME>/preset-bundles` 目录了**：用户 preset 改成
 * 「一个 bundle 包」——包名写进 `<home>/profiles/<p>/package.json` 的 `dsh.profile.bundles[]`，
 * 包根 `cordis.patch.yml` 里用 `name: '@deepseek-ai/dsh-agent-preset'` 的 insert 行声明 preset。
 * 旧 home 仍然只有 `preset-bundles/<dir>/cordis.patch.yml` 这一种形态，必须继续认。
 *
 * 发现顺序（**新一代命中就不再退回旧目录**；两代都空 ⇒ `[]`，不抛）：
 *   ① 新：`profiles/<p>/package.json` → `dsh.profile.bundles[]` →
 *      `profiles/<p>/node_modules/<bundle>/cordis.patch.yml`；
 *      命中判据：含 `@deepseek-ai/dsh-agent-preset` / 含 `- id: compaction-basic` / 含 {@link PKG_NAME}。
 *   ② 旧：`<home>/preset-bundles/<dir>/cordis.patch.yml`（判据与行为逐字不变）。
 *   ③ 都没有 ⇒ `[]`（home 不存在 / package.json 坏 / 读文件失败一律当「没有」）。
 *
 * 返回形状固定 `{ name, file, text }`：`name` 新一代是 bundle 包名，旧一代是目录名。
 * 本包自己的 bundle patch（`name === PKG_NAME`）**只有当它真的声明了 preset 时**才算 preset：
 *   1.15.0 起本包的 `cordis.patch.yml` 同时带 UI 行与 preset 行（一个包装上就接管）；
 *   ≤1.14.0 的旧包只有 UI 行 —— 继续排除，否则在已装好的 home 上重装/回滚会把自己当成 preset 目标（自指噪音）。
 *
 * ⚠ 与 `src/ui.mjs` 的 `findPresetFiles()` 是**同一逻辑的两份实现**（必须行为一致）：
 *   `install.mjs` 要能被单独复制进夹具/已装包运行（test/install-link.test.mjs F1 只复制
 *   `scripts/{install,link-path}.mjs` + `src/rooms/preset-format.mjs`），静态 import `src/ui.mjs`
 *   会让那份副本 ESM 解析失败；R-A 又禁止 `src/**` 反向 import `scripts/`。
 *   `test/preset-discovery.test.mjs` 的「两处一致」用例锁着这两份 —— 改一份必须改另一份。
 *
 * @param {string} dshHome DSH_HOME
 * @param {string} [profile] profile 名，默认 `desktop`
 * @returns {{name:string,file:string,text:string}[]}
 */
export function presetsWithCompaction(dshHome, profile = "desktop") {
  const profileName = profile || "desktop";

  /* ── ① 新一代：profile 的 dsh.profile.bundles → 包的 cordis.patch.yml ── */
  const profileDir = nodePath.join(dshHome, "profiles", profileName);
  const out = [];
  /** 本包自己的 preset 声明（1.15.0+ 才有；单独存着 —— 不许用它遮住旧一代 preset 的发现）。 */
  let ownPreset = null;
  const ownPresets = [];
  /** 活动 bundle 只认 package.json 的 dsh.bundle.patch 声明；未声明即零份补丁，不偷读包根 cordis.patch.yml。 */
  const resolveBundlePatchFiles = (pkgDir) => {
    const manifestPath = nodePath.join(pkgDir, "package.json");
    let manifest;
    try {
      manifest = JSON.parse(nodeFs.readFileSync(manifestPath, "utf8"));
    } catch {
      return { files: [] };
    }
    const bundle = manifest?.dsh?.bundle;
    if (bundle === undefined || bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) return { files: [] };
    if (bundle.patch === undefined) return { files: [] };
    const declared = typeof bundle.patch === "string" ? [bundle.patch] : bundle.patch;
    if (!Array.isArray(declared) || !declared.every((item) => typeof item === "string")) return { files: [] };
    const files = [];
    const seenReal = new Set();
    for (const rel of declared) {
      const patch = nodePath.join(pkgDir, rel);
      try {
        if (!nodeFs.statSync(patch).isFile()) continue;
        // C733（Round18 A1）：不同声明路径可能经符号链接指向同一物理 patch；按 realpath 去重，
        // 避免同一文件被改两次、或回滚时第二次覆盖掉第一次已恢复的状态。返回物理路径确保写入一致。
        const real = nodeFs.realpathSync(patch);
        if (seenReal.has(real)) continue;
        seenReal.add(real);
        files.push(real);
      } catch {
        /* 缺失项跳过（发现函数不抛） */
      }
    }
    return { files };
  };
  for (const bundle of readProfileBundles(profileDir)) {
    const pkgDir = nodePath.join(profileDir, "node_modules", bundle);
    const patchState = resolveBundlePatchFiles(pkgDir);
    for (const file of patchState.files) {
      const text = readTextOrNull(file);
      if (text === null) continue;
      const declaresPreset = text.includes("@deepseek-ai/dsh-agent-preset");
      if (bundle === PKG_NAME) {
        // 1.15.0+：本包 patch = UI 行 + preset 行（一个包装上就接管）；UI-only 的旧包继续排除（见上方注释）。
        if (declaresPreset && text.includes(ENTRY_ID)) ownPresets.push({ name: bundle, file, text });
        continue;
      } else if (!declaresPreset && !text.includes("- id: compaction-basic") && !text.includes(PKG_NAME)) continue;
      out.push({ name: bundle, file, text });
    }
  }
  const allOwn = () => (ownPreset === null ? ownPresets : [ownPreset, ...ownPresets]);
  // 关键：只有本包自己命中时**不许提前返回** —— 旧 home 的 preset 在 preset-bundles/ 里，
  // 提前返回会让安装器/doctor 找不到真正要改的 preset（C5 幂等用例就是踩这个）。
  if (out.length > 0) return [...out, ...allOwn()];

  /* ── ② 旧一代：<home>/preset-bundles/<dir>/cordis.patch.yml（原行为） ── */
  const root = nodePath.join(dshHome, "preset-bundles");
  if (!nodeFs.existsSync(root)) return allOwn();
  try {
    for (const entry of nodeFs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = nodePath.join(root, entry.name, "cordis.patch.yml");
      const text = readTextOrNull(file);
      if (text === null) continue;
      if (text.includes(PKG_NAME) || text.includes("- id: compaction-basic")) out.push({ name: entry.name, file, text });
    }
  } catch {
    return allOwn();
  }
  return [...out, ...allOwn()];
}

export function backupFile(file, ts = Date.now()) {
  const target = `${file}.bak-before-gokifu-${ts}`;
  nodeFs.copyFileSync(file, target);
  return target;
}

export function revertPreset(file, log = console.log) {
  const dir = nodePath.dirname(file);
  const base = nodePath.basename(file);
  // ★ C88：按文件名**里的时间戳数字**排序，不是按字符串 ——
  //   "…-999" 按字典序排在 "…-1000" 之后，直接 sort().reverse() 会挑到**旧的**那份备份。
  const tsOf = (name) => Number((name.match(/(\d+)$/) ?? [])[1] ?? 0);
  const backups = nodeFs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.bak-before-`))
    .sort((a, b) => tsOf(a) - tsOf(b) || a.localeCompare(b))
    .reverse();
  if (backups.length === 0) {
    log(`  ! ${file} 没有备份可恢复`);
    return false;
  }
  nodeFs.copyFileSync(nodePath.join(dir, backups[0]), file);
  log(`  ✓ 已还原 ${file} ← ${backups[0]}`);
  return true;
}

/** 确认属于旧版引擎成员的 id 白名单（UI 成员 gokifu-ui 等绝不在内）。 */
const LEGACY_ENGINE_IDS = new Set(["chess-context"]);
const ENGINE_NAME_FIELD_RE = /^(?:['"]?)(?:dsh-gokifu-compact\/engine)(?:['"]?)$/;

/**
 * 旧版本残留：只迁移确认旧引擎成员（旧 id 白名单 + 同一成员内 `name: dsh-gokifu-compact/engine`）。
 * 仅凭附近几行出现包名会误伤 `gokifu-ui`；块标量正文里的示例也不是真实成员。
 */
function renameLegacyId(text) {
  const lines = text.split("\n");
  const tracker = createBlockScalarTracker();
  const kinds = lines.map((line) => tracker.skipLineKind(line.replace(/\r$/, "")));
  const isSkipped = (i) => kinds[i]?.blockScalar === true;
  const isBlankOrComment = (line) => line.trim() === "" || /^\s*#/.test(line);
  const parseField = (line, expectedIndent) => {
    const clean = line.replace(/\r$/, "");
    const lead = (/^\s*/.exec(clean) ?? [""])[0].length;
    if (expectedIndent !== null && lead !== expectedIndent) return null;
    const content = clean.slice(lead);
    const m = /^(id|name)\s*:\s*(.*?)\s*(?:#.*)?$/.exec(content);
    if (m === null) return null;
    let value = m[2].trim();
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1);
    return { key: m[1], value, lead };
  };
  const memberEngineName = (dashLineIndex, dashIndent, fieldIndent, skipStart = -1) => {
    for (let j = dashLineIndex + 1; j < lines.length; j += 1) {
      if (j === skipStart || isSkipped(j)) continue;
      if (isBlankOrComment(lines[j])) continue;
      const lead = (/^\s*/.exec(lines[j].replace(/\r$/, "")) ?? [""])[0].length;
      if (lead <= dashIndent) break;
      if (lead !== fieldIndent) continue;
      const field = parseField(lines[j], fieldIndent);
      if (field?.key === "name") {
        const value = field.value;
        if (ENGINE_NAME_FIELD_RE.test(value) || value === "dsh-chess-context/engine" || value === PKG_NAME) {
          return { lineIndex: j, value };
        }
        return null;
      }
    }
    return null;
  };
  const migrateConfirmedMemberName = (info) => {
    if (info === null || info.value === `${PKG_NAME}/engine`) return;
    const rawName = lines[info.lineIndex].replace(/\r$/, "");
    const crName = lines[info.lineIndex].endsWith("\r") ? "\r" : "";
    const leadName = (/^\s*/.exec(rawName) ?? [""])[0];
    const rest = rawName.slice(leadName.length);
    const m = /^name([ \t]*:[ \t]*)(.*?)([ \t]+#.*)?$/.exec(rest);
    if (m === null) return;
    lines[info.lineIndex] = `${leadName}name${m[1]}'${PKG_NAME}/engine'${m[3] ? ` ${m[3].trim()}` : ""}${crName}`;
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (isSkipped(i)) continue;
    const raw = lines[i].replace(/\r$/, "");
    const cr = lines[i].endsWith("\r") ? "\r" : "";
    const dashField = /^(\s*)-[ \t]+id[ \t]*:[ \t]*([A-Za-z0-9._-]+)[ \t]*(?:#.*)?$/.exec(raw);
    if (dashField) {
      if (!LEGACY_ENGINE_IDS.has(dashField[2])) continue;
      const dashIndent = dashField[1].length;
      // 正则匹配前缀本身已包含成员的前导空白，直接取前缀长度，不能重复加 dashIndent。
      const fieldIndent = (/^\s*-[ \t]*/.exec(raw) ?? ["- "])[0].length;
      const nameInfo = memberEngineName(i, dashIndent, fieldIndent);
      if (nameInfo === null) continue;
      migrateConfirmedMemberName(nameInfo);
      const comment = /\s+(#.*)$/.exec(raw)?.[1];
      const prefix = /^(\s*-[ \t]+id[ \t]*:[ \t]*)/.exec(raw)?.[1] ?? `${dashField[1]}- id: `;
      const trailingSpace = (!comment && /[ \t]+$/.test(raw)) ? raw.match(/[ \t]+$/)[0] : "";
      lines[i] = `${prefix}${ENTRY_ID}${trailingSpace}${comment ? " " + comment : ""}${cr}`;
      continue;
    }
    const standalone = /^(\s*)-[ \t]*(?:#.*)?$/.exec(raw);
    if (!standalone) continue;
    const dashIndent = standalone[1].length;
    let idIndex = -1;
    let fieldIndent = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isSkipped(j)) continue;
      if (isBlankOrComment(lines[j])) continue;
      const lineLead = (/^\s*/.exec(lines[j].replace(/\r$/, "")) ?? [""])[0].length;
      if (lineLead <= dashIndent) break;
      const field = parseField(lines[j], null);
      if (field !== null && fieldIndent < 0) fieldIndent = field.lead;
      if (field?.key === "id" && fieldIndent === field.lead) { idIndex = j; break; }
    }
    if (idIndex < 0 || fieldIndent < 0) continue;
    const idField = parseField(lines[idIndex], fieldIndent);
    if (!idField || !LEGACY_ENGINE_IDS.has(idField.value)) continue;
    const nameInfo = memberEngineName(i, dashIndent, fieldIndent, idIndex);
    if (nameInfo === null) continue;
    migrateConfirmedMemberName(nameInfo);
    const idRaw = lines[idIndex].replace(/\r$/, "");
    const idCr = lines[idIndex].endsWith("\r") ? "\r" : "";
    const comment = /\s+(#.*)$/.exec(idRaw)?.[1];
    lines[idIndex] = `${" ".repeat(fieldIndent)}id: ${ENTRY_ID}${comment ? " " + comment : ""}${idCr}`;
  }
  const next = lines.join("\n");
  return next === text ? null : next;
}

/**
 * 在 profile 的 cordis.patch.yml 里挂上 UI 的 host 半（`id: gokifu-ui`，裸包名）。
 * 为什么用裸包名：client-modules 只对「包根说明符」做客户端发现（子路径直接跳过），
 * 所以 host 半必须是 `dsh-gokifu-compact`（根 = src/ui.mjs），引擎在 preset 里用 `/engine`。
 */
export function patchProfileForUi(profileDir, log = () => {}, dryRun = false) {
  const file = nodePath.join(profileDir, "cordis.patch.yml");
  if (!nodeFs.existsSync(file)) return { changed: false, reason: "没有 profile cordis.patch.yml" };
  const text = nodeFs.readFileSync(file, "utf8");
  if (text.includes("id: gokifu-ui")) return { changed: false, reason: "已挂载" };
  const block = [
    "",
    "# ★ 上下文压缩详情页（host 半）：注册 /gokifu/api，给客户端页提供数据/写配置。",
    "#   客户端 bundle 由本包的 dsh.client 声明自动加载（左栏「上下文压缩」）。",
    "- insert:",
    "    - id: gokifu-ui",
    `      name: '${PKG_NAME}'`,
    "",
  ].join("\n");
  const next = text.endsWith("\n") ? text + block : text + "\n" + block;
  if (dryRun) {
    log("  [dry] profile cordis.patch.yml 会加 gokifu-ui");
    return { changed: true, dryRun: true };
  }
  const backup = `${file}.bak-before-gokifu-ui-${Date.now()}`;
  nodeFs.copyFileSync(file, backup);
  nodeFs.writeFileSync(file, next, "utf8");
  log(`  ✓ profile cordis.patch.yml 已加 gokifu-ui（备份 ${nodePath.basename(backup)}）`);
  return { changed: true, backup };
}


/* ─────────────── ②·b bundle 通道（task-118） ─────────────── */

/** 手工行的 id（历史值，保持兼容：日志/doctor/文档都用这个口径）。 */
const MANUAL_UI_ID = "gokifu-ui";

/**
 * 在 profile 的 cordis.patch.yml 里定位手工 UI 行（`- insert:` + `- id: gokifu-ui`）。
 *
 * 纯函数：只算行号，不改任何东西（方便测试与 dry-run）。找不到返回 null。
 * 结构不认识时返回 `{ unsupported: true }` —— 调用方必须**拒绝改**，绝不能猜着删。
 * @returns {{startLine:number,endLine:number,start:number,end:number,wholeBlock:boolean}|{unsupported:true,reason:string}|null}
 */
export function findManualUiRow(text) {
  const lines = String(text).split("\n");
  const childIdx = lines.findIndex((l) => new RegExp("^\\s*- id:\\s*" + MANUAL_UI_ID + "\\s*$").test(l));
  if (childIdx < 0) return null;
  // 往上找父级 `- insert:`（最多 12 行内；缩进必须比子行浅）
  const childIndent = lines[childIdx].match(/^\s*/)[0].length;
  let parentIdx = -1;
  for (let i = childIdx - 1; i >= Math.max(0, childIdx - 12); i -= 1) {
    const m = /^(\s*)- insert:\s*$/.exec(lines[i]);
    if (m && m[1].length < childIndent) {
      parentIdx = i;
      break;
    }
  }
  if (parentIdx < 0) return { unsupported: true, reason: "找不到 `- insert:` 父行" };
  // 父块范围 = 从父行到下一条**缩进 ≤ 父缩进**的非空行
  const parentIndent = lines[parentIdx].match(/^\s*/)[0].length;
  let endIdx = lines.length;
  for (let i = parentIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim().length === 0) continue;
    if (lines[i].match(/^\s*/)[0].length <= parentIndent && /^\s*- /.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  // 这个 insert 块里还有别的子行吗？（有 ⇒ 只删本行；没有 ⇒ 整块删）
  const otherChildren = lines
    .slice(parentIdx + 1, endIdx)
    .some((l) => l.match(/^\s*/)[0].length === childIndent && /^\s*- /.test(l) && !new RegExp("^\\s*- id:\\s*" + MANUAL_UI_ID + "\\s*$").test(l));
  return { startLine: childIdx, endLine: childIdx, start: parentIdx, end: endIdx - 1, wholeBlock: !otherChildren };
}

/**
 * 从 profile 的 cordis.patch.yml 删除手工 UI 行（**带备份**）。
 * 只在 `wholeBlock` 时连注释一起删：注释是与那一行配套的说明，留着会变成误导性死注释。
 */
export function removeManualUiRow(profileDir, log = () => {}, dryRun = false) {
  const file = nodePath.join(profileDir, "cordis.patch.yml");
  if (!nodeFs.existsSync(file)) return { changed: false, reason: "没有 profile cordis.patch.yml" };
  const text = nodeFs.readFileSync(file, "utf8");
  const found = findManualUiRow(text);
  if (found === null) return { changed: false, reason: "没有手工 UI 行" };
  if (found.unsupported) return { changed: false, reason: `手工行结构不认识（${found.reason}），拒绝改` };
  const lines = text.split("\n");
  let start = found.start;
  let end = found.end;
  if (found.wholeBlock) {
    // 连带删除紧贴其上、提到 gokifu 的连续注释行
    while (start - 1 >= 0 && /^\s*#/.test(lines[start - 1]) && /gokifu|上下文压缩/i.test(lines[start - 1])) start -= 1;
  } else {
    start = found.startLine;
    end = found.endLine;
  }
  let next = [...lines.slice(0, start), ...lines.slice(end + 1)].join("\n");
  next = next.replace(/\n{3,}/g, "\n\n");
  if (dryRun) {
    log("  [dry] profile cordis.patch.yml 会删掉手工 gokifu-ui 行（改走 bundle 通道）");
    return { changed: true, dryRun: true };
  }
  const backup = `${file}.bak-before-gokifu-ui-${Date.now()}`;
  nodeFs.copyFileSync(file, backup);
  nodeFs.writeFileSync(file, next, "utf8");
  log(`  ✓ profile cordis.patch.yml 已删手工 gokifu-ui 行（备份 ${nodePath.basename(backup)}）`);
  return { changed: true, backup };
}

/**
 * 确保 profile 的 `dsh.profile.bundles` 含本包（**追加在末尾**，保持既有顺序）。
 * 为什么这是主通道：bundle 声明了 patch 层 ⇒ 装载器自动合并本包的 cordis.patch.yml，
 * 与手写那一行语义等价，但用户不用改 YAML，升级也不会漏。
 */
export function patchProfileBundles(profileDir, log = () => {}, dryRun = false) {
  const file = nodePath.join(profileDir, "package.json");
  if (!nodeFs.existsSync(file)) return { changed: false, reason: "没有 profile/package.json" };
  let pkg;
  try {
    pkg = JSON.parse(nodeFs.readFileSync(file, "utf8"));
  } catch (error) {
    return { changed: false, reason: `profile/package.json 不是合法 JSON（${error.message}）` };
  }
  const dsh = pkg.dsh && typeof pkg.dsh === "object" ? pkg.dsh : {};
  const profile = dsh.profile && typeof dsh.profile === "object" ? dsh.profile : {};
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : [];
  if (bundles.includes(PKG_NAME)) return { changed: false, reason: "已在 dsh.profile.bundles" };
  const next = [...bundles, PKG_NAME];
  if (dryRun) {
    log(`  [dry] profile/package.json 的 dsh.profile.bundles 会追加 ${PKG_NAME}（现 ${bundles.length} 项）`);
    return { changed: true, dryRun: true };
  }
  nodeFs.copyFileSync(file, `${file}.bak-before-gokifu-${Date.now()}`);
  pkg.dsh = { ...dsh, profile: { ...profile, bundles: next } };
  nodeFs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  log(`  ✓ profile/package.json 的 dsh.profile.bundles 已追加 ${PKG_NAME}（${bundles.length} → ${next.length} 项）`);
  return { changed: true, bundles: next };
}

/**
 * **bundle 优先**：先把本包写进 `dsh.profile.bundles`，再删掉旧的手工 gokifu-ui 行（带备份）。
 * 顺序不能反：先加 bundle 再删手工行，任何一步中断都**不会**出现「两条通道都没有」的空窗。
 */
export function ensureBundleChannel(profileDir, log = () => {}, dryRun = false) {
  const bundle = patchProfileBundles(profileDir, log, dryRun);
  if (bundle.changed === false) log(`  · UI（bundle 通道）：${bundle.reason}`);
  const manual = removeManualUiRow(profileDir, log, dryRun);
  if (manual.changed === false && manual.reason !== "没有手工 UI 行") log(`  · 手工行：${manual.reason}`);
  return { bundle, manual };
}

export function run(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const { dryRun, profile, dshHome, log } = opts;
  const profileDir = nodePath.join(dshHome, "profiles", profile);

  if (!nodeFs.existsSync(profileDir)) {
    console.error(`找不到 profile 目录：${profileDir}（用 --profile / --home 指定）`);
    return 1;
  }

  // `--preset` 名称筛选之后再按物理文件去重：不同 bundle/声明路径可经软链接指向同一份 preset，
  // 同一物理文件在一次 install/revert 中只能被修改/备份/还原一次。
  const targets = [];
  const seenTargetReal = new Set();
  for (const candidate of presetsWithCompaction(dshHome, profile).filter((p) => (opts.preset ? p.name === opts.preset : true))) {
    let real = candidate.file;
    try { real = nodeFs.realpathSync(candidate.file); } catch { /* 保留原路径 */ }
    if (seenTargetReal.has(real)) continue;
    seenTargetReal.add(real);
    targets.push(candidate);
  }
  if (targets.length === 0) {
    // 两代都找过：新版看 profile 的 dsh.profile.bundles，旧版看 preset-bundles/ —— 报错要把两处都点出来。
    console.error(
      `没找到含 compaction-basic 的 preset（已找 ${nodePath.join(dshHome, "profiles", profile, "package.json")} 的 dsh.profile.bundles 与 ${nodePath.join(dshHome, "preset-bundles")}）`,
    );
    return 1;
  }

  log(`== dsh-gokifu-compact ${opts.command} ==`);
  log(`profile: ${profileDir}`);
  for (const t of targets) log(`preset : ${t.file}`);
  log(dryRun ? "模式: dry-run（不写盘）\n" : "");

  if (opts.command === "revert") {
    for (const t of targets) revertPreset(t.file, log);
    log("\n还原后重启 DSH 生效。");
    return 0;
  }

  if (opts.command !== "install") {
    console.error(`未知命令：${opts.command}（可用：install / revert）`);
    return 1;
  }

  /* ① 确保包装进 profile（链接对就跳过；链接错就重建 —— 不许「存在即跳过」） */
  const dest = nodePath.join(profileDir, "node_modules", PKG_NAME);
  const destLink = statLink(dest);
  /** 复制安装（node_modules 里是真实目录，例如从 npm registry 装的）—— 不是链接安装，不改它的依赖声明。 */
  const copiedInstall = destLink.present && !destLink.isLink;

  if (copiedInstall) {
    log(`  ! ${dest} 是真实目录（复制 / npm 安装）—— 按复制安装处理，不改依赖声明`);
  } else if (installedLocation(dshHome, profile)) {
    log(`  · 链接已指向本目录：${dest} → ${PROJECT_DIR}`);
  } else if (!destLink.present) {
    if (dryRun) log(`  [dry] 会建 junction ${dest} → ${PROJECT_DIR}`);
    else {
      createDirLink(PROJECT_DIR, dest);
      log(`  ✓ junction: ${dest} → ${PROJECT_DIR}`);
    }
  } else {
    // 断链，或指向别的目录：旧代码在这里打印「已存在（不是本目录），跳过链接」然后 ✓ 完成 ——
    // 装完的状态和声明仍然对不上，属于安装器自己的假绿。这里重建。
    const now = destLink.targetExists ? destLink.realPath : "断链";
    if (dryRun) log(`  [dry] 会重建 junction ${dest}（现在 → ${now}）`);
    else {
      removeDirLink(dest);
      createDirLink(PROJECT_DIR, dest);
      log(`  ✓ junction 已重建（原来 → ${now}）：${dest} → ${PROJECT_DIR}`);
    }
  }

  // 链接重建后必须按新 profile 链接重新发现真实补丁路径；否则会继续备份/写入旧 checkout 的目标。
  if (!copiedInstall) {
    targets.length = 0;
    seenTargetReal.clear();
    for (const candidate of presetsWithCompaction(dshHome, profile).filter((p) => (opts.preset ? p.name === opts.preset : true))) {
      let real = candidate.file;
      try { real = nodeFs.realpathSync(candidate.file); } catch { /* 保留原路径 */ }
      if (seenTargetReal.has(real)) continue;
      seenTargetReal.add(real);
      targets.push(candidate);
    }
  }

  /* 依赖声明：不能只看「有没有这个键」，必须解析到真实目标。
     键存在但指向不存在的目录 = 重装即坏（pnpm 只 WARN、退出码 0、不建链接）。 */
  if (!copiedInstall) {
    const pkgFile = nodePath.join(profileDir, "package.json");
    const pkg = JSON.parse(nodeFs.readFileSync(pkgFile, "utf8"));
    const declared = pkg.dependencies?.[PKG_NAME] ?? null;
    const want = toLinkSpec(PROJECT_DIR);
    const spec = declared === null ? null : inspectSpec(declared, profileDir);
    const correct =
      spec !== null &&
      (spec.kind === "link" || spec.kind === "file") &&
      spec.ok &&
      spec.target.packageName === PKG_NAME &&
      samePath(spec.target.realPath, PROJECT_DIR);
    if (correct) {
      log(`  · profile/package.json 的 ${PKG_NAME} 已指向本目录：${declared}`);
      } else if (spec !== null && spec.kind === "other") {
        // ★ task-118：用户把手上的依赖写成 registry / git / tarball 规格时**不许改写成 link**。
        //   那是用户的选择（例如从 npm 装正式版），改写会让「装的是哪个」不可追溯；
        //   本地调试请自己显式写 file:/link:，安装器不替用户做这个决定。
        log(`  · profile/package.json 的 ${PKG_NAME} 是 ${declared} 规格（非 file:/link:）—— 保持原样，不改写成 link`);
    } else if (dryRun) {
      log(`  [dry] 会${declared === null ? "加" : "修"} profile/package.json 的 ${PKG_NAME}：${declared ?? "(无)"} → ${want}`);
    } else {
      nodeFs.copyFileSync(pkgFile, `${pkgFile}.bak-before-gokifu-${Date.now()}`);
      pkg.dependencies = { ...(pkg.dependencies ?? {}), [PKG_NAME]: want };
      nodeFs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n", "utf8");
      log(`  ✓ profile/package.json 已${declared === null ? "加" : "修"} ${PKG_NAME}：${declared ?? "(无)"} → ${want}`);
    }
  }

  /* ② 换 preset 里的压缩后端（按文件内声明成员逐个处理；物理文件已去重） */
  for (const t of targets) {
    let current = t.text;
    const actions = [];
    // 旧 name 迁移必须处理文件里的每个引擎成员，而不是只看第一个块。
    const migrated = rewriteEngineNamesDetailed(current);
    if (!migrated.ok) {
      log(`  ! ${t.file}: 无法确认部分引擎 name 行边界，保留该成员原样（其余成员继续处理）`);
    } else if (migrated.changed) {
      current = migrated.text;
      actions.push(`引擎名迁移为 ${PKG_NAME}/engine`);
    }
    // 旧 id 也逐个成员处理（不限文件里是否已有其它已转换成员）。
    const renamed = renameLegacyId(current);
    if (renamed !== null) {
      current = renamed;
      actions.push(`旧 id 改名为 ${ENTRY_ID}`);
    }
    const converted = replaceAllCompactionBlocks(current, engineBlock());
    if (converted.count > 0) {
      current = converted.text;
      actions.push(`compaction-basic → ${ENTRY_ID}（${converted.count} 处）`);
    }
    if (actions.length === 0) {
      log(`  · ${nodePath.basename(nodePath.dirname(t.file))}: 已是 ${ENTRY_ID}，跳过`);
      continue;
    }
    if (dryRun) {
      log(`  [dry] ${t.file}: ${actions.join("；")}`);
      continue;
    }
    const backup = backupFile(t.file);
    nodeFs.writeFileSync(t.file, current, "utf8");
    log(`  ✓ ${t.file}：${actions.join("；")}（备份 ${nodePath.basename(backup)}）`);
  }

  /* ③ 挂 UI 的 host 半：**bundle 通道优先**（本包自带 cordis.patch.yml，声明在 dsh.bundle.patch）。
     旧做法是手改 profile 的 cordis.patch.yml 加 `- insert: {id: gokifu-ui}`；那条路已废弃 ——
     升级后手工行与 bundle 会同时挂载，两个 host 半抢同一个 /gokifu/api 前缀，启动直接失败。
     ⇒ 这里把本包写进 dsh.profile.bundles，并**备份后删除**旧手工行，保证任何时候只有一条通道。 */
  ensureBundleChannel(profileDir, (m) => log(m), dryRun);

  if (dryRun) {
    log("\n这是预演，什么都没改。真装去掉 --dry-run。");
    return 0;
  }
  log("\n✓ 完成。重启 DSH 后生效（插件在启动时加载）。");
  log("  重启后自检：npx dsh-gokifu-compact doctor");
  log("  回滚：npx dsh-gokifu-compact revert");
  return 0;
}

// 判「是不是被直接执行」必须用 realpath：经 junction 调用时（`node <profile>/node_modules/<pkg>/scripts/install.mjs`）
// `import.meta.url` 已被 Node 解析成真身，而 argv[1] 还是链接路径 ⇒ 旧写法判 false ⇒ **静默什么都不做、退出码 0**。
// 那正是最坏的一种假绿（命令「成功」了但没干活）。verify-install.mjs 末尾同一处也一并改。
const invokedDirectly = process.argv[1] !== undefined && samePath(process.argv[1], fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = run();
