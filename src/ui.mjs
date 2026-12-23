/**
 * ui.mjs —— 「上下文压缩」详情页的 host 半（HTTP 路由 + 状态/配置读写）
 *
 * 为什么需要 host 半：引擎挂在 **agent preset 的 compaction group（isolate realm）** 里，
 * 浏览器页面摸不到它；而配置又写在 preset 的 `cordis.patch.yml`（磁盘文件）。
 * 所以页面只做 UI，数据由这里通过 `ctx.webServer` 的具名路由提供：
 *
 *   POST /gokifu/api  {action:"state"|"models"|"defaults"|"save"|"health"|"update", patch?, profile?, refresh?}
 *
 * 设计约束（都是实机踩出来的）：
 *   · 只走 webServer 具名路由，不用 Typert —— Typert 的 remote-client 是 DSH 构建期生成的，
 *     第三方插件拿不到那条流水线；`register({kind, path, handler})` 是公开的、够用。
 *   · 写配置**必须**走文本级块替换（`src/rooms/preset-format.mjs` 的 renderEngineBlock），
 *     因为 preset 里那一块前后都有别的行；用 YAML 库整份重写会丢注释与顺序。
 *   · 保存后必须重启才生效（插件在 boot 时读 preset），所以返回值带 `restartRequired`。
 *
 * 安全（2026-10-30 实装，WS-UIAUDIT A1/A2）：
 *   · **CSRF**：DSH 的 webServer 不做任何 Origin 校验（`asar/webserver.js` 全文无 origin 字样），
 *     路由 handler 自己负责。这里对每个 POST 校验三件事：
 *       ① Host 必须是回环地址（防 DNS rebinding）——**fail closed**：绑到 `0.0.0.0` 也不放行，
 *          非回环 Host 只有出现在 `DSH_GOKIFU_ALLOWED_HOSTS`（逗号分隔）里才通过
 *          （「绑 0.0.0.0」只表示监听所有网卡，不等于「信任任意域名解析到本机」）
 *       ② 带 Origin 时必须是同源（协议+主机+端口与 Host 一致）
 *       ③ 带 Sec-Fetch-Site 时只允许 same-origin / none（**same-site 也不行**：
 *          127.0.0.1:19401 → 127.0.0.1:19400 的跨站简单请求实测就是 `same-site`）
 *     再要求 `content-type: application/json` —— 表单与 `text/plain` 都进不来。
 *   · **真实调用方核对**（不是凭猜）：唯一的浏览器调用方是 `lib/client.js` 的
 *     `fetch("/gokifu/api", {method:"POST", headers:{"content-type":"application/json"}})`。
 *     本机 Chromium 实测（`tmp/dsh-gokifu-compact/ws-csrf/browser-origin-probe.mjs`）：
 *     同源 POST 必带 `origin: http://127.0.0.1:<port>` + `sec-fetch-site: same-origin`；
 *     跨站 `text/plain` 简单请求带 `origin: <攻击者源>` + `sec-fetch-site: same-site`。
 *     ⇒ 浏览器永远不会「不带 Origin」发 POST，所以**缺 Origin 只可能是非浏览器本机调用**
 *     （curl / node / 测试），策略是「允许，但只允许打回环 Host」。
 *   · **备份**：每次 save 的 `.bak-before-ui-<ts>` 轮转到最多 {@link BACKUP_KEEP} 份；
 *     preset 里一旦出现密钥样式（键名以 key/secret/token/password/credential 结尾，
 *     或值形如 `sk-…` / PEM 私钥），**不生成明文备份**，返回 `backupSkipped` 说明原因。
 *
 * 配置正确性（2026-10-30 实装，WS-UIAUDIT B4/B5/B6）：
 *   · **B4 不许撒谎**：`state.config` 与 `save.effectiveConfig` 给的是**引擎生效值**
 *     （缺失键补默认、非法值按 `engine.mjs` 规则净化、`retainRatio ≥ thresholdRatio` 那条修正也照做），
 *     文件里实际写了什么另走 `presetConfig`；每键来源在 `configOrigins`（preset/default/sanitized/adjusted），
 *     没写的键在 `unconfiguredKeys`。
 *   · **B5 空串不是 0**：数字字段收到 `""`/空白/`null` → 400「…不能为空」；
 *     非十进制字面量（`0x10`/`1e3`/`true`）→ 400「必须是数字」；越界 → 400「超出范围」。
 *     错误信息一律用中文字段名（{@link FIELD_LABELS}）。
 *   · **B6 不静默丢**：`save` 带白名单外的键 → **不写任何东西**，400 且响应体带 `skipped` 列表。
 *
 * 性能（2026-10-30 实装，P4）：
 *   · 首屏 `state` 原本对 133 个 `graph.json`（33MB）**全量 parse**，实测 342~400ms。
 *     现按 `(绝对路径, mtimeMs, size)` 缓存「聚合摘要」（只存 foldMarks / 计数，不存整图）；
 *     同一次请求里 `latest` 与 `today` 共用一次目录扫描；热路径 = 一次 readdir + N 次 stat。
 *   · 失效规则：mtime 或 size 任一变化即重读；坏图缓存「坏」；会话目录消失时清对应缓存。
 */

import nodeCrypto from "node:crypto";
import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
// ★ A2-1（2026-10-30）：preset 块格式的唯一定义在 R13 的 preset-format 子房间（src/rooms/）。
//   旧写法 import "../scripts/install.mjs" 是本仓库唯一的反向依赖（R-A 红点）。
import { countResolvedFailures, isTruncatedFinish } from "./rooms/kifu-model.mjs";
import { bundlesStateFromPackage, isSafeProfileName, readProfileBundlesState, readProfilePackageState, readTextOrNull, resolveProfileName } from "./rooms/profile-io.mjs";
import { repoVersion, repoBuildId, processIsAlive } from "./rooms/build-stamp.mjs";
import { parseEngineBlock, engineBlockPresence, patchEngineBlockConfigRaw, replaceEngineBlockRaw, ENTRY_ID, PKG_NAME } from "./rooms/preset-format.mjs";
// ★ T62：补 import。`recentFoldP90` / `closeoutTimeoutAdvice` 由 closeout-plan 导出，
//   `engine.mjs` 一直正确 import，这里漏了 ⇒ dryRun 的 backfill 路径会 ReferenceError。
//   此前没被测出来，是因为守卫写的是 `t.includes(src, "closeoutTimeoutAdvice(")`（字符串匹配），
//   缺 import 也照样绿 —— 这类「只看字面量」的守卫正是它能活下来的原因。
import { closeoutTimeoutAdvice, recentFoldP90 } from "./rooms/closeout-plan.mjs";
// ★ A2-4（2026-10-30）：默认值/中文名/净化规则全部来自 R15（config-schema），页面不再各留一份。
import { CONFIG_SCHEMA_VERSION, configDefaults, describeFields, fieldLabels, describeConfig as describeConfigFromSchema, validatePatch } from "./rooms/config-schema.mjs";
// ★ C216「补做收尾」：判债务 / 排序限量 / 串行补（取消归档 → resume → 收尾 → 归档回去）都在 R17 房间里，
//   这里只做接线（取会话清单、拿宿主服务、把引擎的 closeoutNow 递进去）。
import { listDebts, backfillArchivedSessions } from "./rooms/closeout-backfill.mjs";
// 读图必须走 R01 的 store（**会重放 delta** —— 与引擎 / doctor / graph-audit 同口径）。
import { createPersistStore, createFsPort, graphRoot } from "./rooms/kifu-persist.mjs";

/**
 * 本文件所在目录（真实路径）。
 *
 * 为什么不用 `new URL(import.meta.url).pathname`：pathname 是**百分号编码**串
 * （`/D:/fixture/…`），拼出来的路径在磁盘上不存在 ⇒
 * `readFileSync` ENOENT ⇒ `readVersion()` 的 catch 吞成 `null` ⇒ 页面标题渲染成 `v?`
 * （`lib/client.js:197` 的 `v${state?.version ?? "?"}`）。
 * `fileURLToPath` 是 Node 官方解码入口（空格 `%20`、中文、`~` 的 `%7E` 一并还原）。
 */
const HERE = nodePath.dirname(fileURLToPath(import.meta.url));

export const name = "dsh-gokifu-compact/ui";
// ★ U1（2026-11-01）：加 `llm`。主人拍板的架构是「插件不自己存凭据、不自己接外部 API」——
//   用户要在 DSH 里加供应商，页面的摘要模型下拉就从**宿主已注册的模型目录**里自动长出来。
//   实测宿主服务名就是 `"llm"`（`dsh-llm/lib/index.js` 的 `LlmRuntime extends Service` 里 `super(ctx, "llm")`）。
export const inject = ["webServer", "llm"];

import nodeOs from "node:os";
import { acquireHomePatchLock, healHomePatch, planHomePatch, isTestRuntime, otherProfilesDefiningPresetUnderHome, profileExistsUnderHome, splitTopLevelBlocks, inspectPresetEntryFields } from "./rooms/user-patch.mjs";
import { findCompactionPluginMembers } from "./rooms/yaml-block-scalar.mjs";
import {
  scanForeignPresetSourcesDetailed,
  selectForeignPresets,
  buildOverrideRows,
  createBlockScalarTracker,
  listBundlePatchFiles,
  extractPresetBlocks,
  hasDirectConfigField,
} from "./rooms/foreign-presets.mjs";

/** 与 R15（config-schema）保持一致的默认值（页面用来显示「默认」）。 */
export const DEFAULTS = Object.freeze(configDefaults());

/** T68：自动归档补折是可选的预付功能，默认关；说明随 defaults/state 一并暴露。 */
export const AUTO_ARCHIVE_BACKFILL_CONFIG = Object.freeze({
  key: "autoArchiveBackfill",
  type: "boolean",
  default: false,
  label: "自动归档补折",
  desc: "自动为已归档会话补做离线折叠；默认关闭。打开后会按既有调度调用摘要模型并产生费用（T68：504 个会话 / 1158 段，真实使用 0 次，已花 $11.0546）；设为 true 打开，设为 false 关闭。实时折叠与当前会话归档收尾不受影响；手工补：node scripts/archive-fold.mjs --session <id> --write",
});
export const CONFIG_ITEMS = Object.freeze([AUTO_ARCHIVE_BACKFILL_CONFIG]);

function uiDefaults() {
  return { ...DEFAULTS, autoArchiveBackfill: AUTO_ARCHIVE_BACKFILL_CONFIG.default };
}

/**
 * DSH home 的**唯一**解析口径。
 *
 * ★ 修复（真机 2026-11-07）：这里原本回落成 `$USERPROFILE/DeepSeek Harness/home`，
 *   而引擎侧（`src/engine.mjs:resolveHome`）回落成 `~/.dsh`。**两个都是「DSH_HOME 没设」时的
 *   正确回落，但它们不是同一个目录**：`~/.dsh` 存在（棋谱 / build.json / 心跳全在里面），
 *   `DeepSeek Harness/home` 根本不存在。
 *
 *   后果是 UI 半看到的是一个**空 home**：`findPresetFiles()` 返回 `[]` ⇒ `health()` 报
 *   `installed:false, mounted:false, notInBundles:true` ⇒ 面板 pill 显示
 *   「未启用 · 插件未安装或未接管」，而同一时刻引擎正在**正常折叠**（`today.folds` 也是 0，
 *   因为扫描扫的是空目录）。自检接口说假话，排障第一眼就被带偏。
 *
 *   现在与引擎**逐字同源**：`DSH_HOME`（非空）→ 否则 `~/.dsh`。
 *   两半读到同一份 home，是 `health()` 能说真话的前提。
 *
 * @returns {string}
 */
export function resolveHome() {
  const env = process.env.DSH_HOME;
  if (typeof env === "string" && env.length > 0) return env;
  return nodePath.join(nodeOs.homedir(), ".dsh");
}

/**
 * 找 preset 文件，**两代兼容**（W4，2026-11-01）。
 *
 * 为什么不能只读 `<$DSH_HOME>/preset-bundles`：新版 DSH（0.2.1-rc.5）**已经没有这个目录**
 * （全 asar grep `preset-bundles` = 0 命中）。新一代的用户 preset 是一个 **bundle 包**：
 *   `<home>/profiles/<p>/package.json` 的 `dsh.profile.bundles[]` 里有包名，
 *   包根 `cordis.patch.yml` 里写 `- insert: [{id: preset-<id>,
 *   name: '@deepseek-ai/dsh-agent-preset', config: {...}}]`
 * （实机记载见 gokifu-2026-11-01/compat-deploy.md §2.4）。
 *
 * 发现顺序（**新一代命中就不再退回旧目录**；两代都空 ⇒ `[]`，不抛）：
 *   ① 新：`profiles/<p>/package.json` → `dsh.profile.bundles[]` →
 *      `profiles/<p>/node_modules/<bundle>/cordis.patch.yml`；
 *      命中判据：含 `@deepseek-ai/dsh-agent-preset` / 含 `- id: compaction-basic` / 含 {@link PKG_NAME}。
 *   ② 旧：`<home>/preset-bundles/<dir>/cordis.patch.yml`（老 home 唯一形态，判据与行为逐字不变）。
 *   ③ 都没有 ⇒ `[]`（home 不存在 / package.json 坏 / 读文件失败一律当「没有」）。
 *
 * 返回形状固定 `{ name, file, text }`：`name` 新一代是 bundle 包名，旧一代是目录名。
 * 本包自己的 bundle patch（`name === PKG_NAME`）**只有当它真的声明了 preset 时**才算 preset：
 *   1.15.0 起本包的 `cordis.patch.yml` 同时带 UI 行与 preset 行（一个包装上就接管）；
 *   ≤1.14.0 的旧包只有 UI 行 —— 继续排除，否则安装器/doctor 会把自己当成要改的 preset（自指噪音）。
 *
 * ⚠ 同一逻辑在 `scripts/install.mjs` 的 `presetsWithCompaction()` 里**复制了一份**，不是偷懒：
 *   `install.mjs` 会被单独复制进夹具/已装包运行（test/install-link.test.mjs F1 只复制
 *   `scripts/{install,link-path}.mjs` + `src/rooms/preset-format.mjs`），静态 import 本文件会让
 *   那份副本 ESM 解析失败；而 R-A（test/rooms.test.mjs）禁止 `src/**` 反向 import `scripts/`，
 *   也没法反过来共享。⇒ 两份必须**行为一致**，`test/preset-discovery.test.mjs` 有「两处一致」
 *   用例锁着：改这里必须同步改 `scripts/install.mjs`。
 *
 * @param {string} home DSH_HOME
 * @param {string} [profile] profile 名，默认 `desktop`
 * @returns {{name:string,file:string,text:string}[]}
 */
export function findPresetFilesDetailed(home = resolveHome(), profile = "desktop", options = {}) {
  const dshHome = home ?? resolveHome();
  const profileName = profile || "desktop";
  const includePending = options?.includePending !== false;
  const errors = [];
  const readTextState = (file) => {
    const state = inspectPendingPreset(file, { includePending });
    if (!state.ok) return { ok: false, error: state.error };
    return { ok: true, text: state.text, pendingState: state.pendingState };
  };

  /* ── ① 新一代：profile 的 dsh.profile.bundles → 包的 cordis.patch.yml ── */
  const profileDir = nodePath.join(dshHome, "profiles", profileName);
  const out = [];
  const orderedFiles = [];
  const orderedSeen = new Set();
  const pushOrdered = (item) => {
    if (!item || orderedSeen.has(item.file)) return;
    orderedSeen.add(item.file);
    orderedFiles.push(item);
  };
  /** 本包自己的 preset 声明（1.15.0+ 才有；单独存着 —— 不许用它遮住旧一代 preset 的发现）。 */
  const ownPresets = [];
  /**
   * 与候选扫描（scanForeignPresetSourcesDetailed）共用同一份 `dsh.bundle.patch` 声明：
   * 声明了 patch 的包严格按声明顺序读取，不再偷读包根 cordis.patch.yml（残留根文件不能
   * 覆盖已声明子目录里的配置）；只有清单缺失或没有声明时，才回退到独立旧布局的包根文件。
   */
  const resolveBundlePatchFiles = (pkgDir) => {
    // 活动 bundle 的清单是唯一授权来源：未声明 dsh.bundle.patch（或清单缺失）就是零份补丁，
    // 绝不能偷读包根 cordis.patch.yml 来接管其它包的 preset。旧一代目录由下方 ② 单独兼容。
    const patchErrors = [];
    const files = listBundlePatchFiles(pkgDir, (message) => patchErrors.push(message));
    if (patchErrors.length > 0) return { files: [], error: patchErrors[0] };
    return { files };
  };
  let bundles = [];
  if (options?.manifestChecked === true && Array.isArray(options?.bundles)) {
    bundles = options.bundles;
  } else {
    const manifestState = readProfileBundlesState(profileDir);
    if (!manifestState.ok) {
      if (manifestState.missing === true) bundles = [];
      else errors.push(`无法读取当前 profile 的活动 bundle 清单：${manifestState.reason}`);
    } else bundles = manifestState.bundles;
  }
  const includeAllActivePatches = options?.allActivePatches === true;
  let ownPresetHit = false;
  let foreignPresetHit = false;
  /** 活动 bundle 的 patch 是否真的声明了 preset（UI-only 的本包清单行不算，普通日志 patch 也不算）。 */
  const hasActivePresetCriterion = (text, ownBundle) => {
    if (text.includes("@deepseek-ai/dsh-agent-preset")) return true;
    if (/^[ \t]*-[ \t]+(?:id|'id'|"id")[ \t]*:[ \t]*(?:'compaction-basic'|"compaction-basic"|compaction-basic)/m.test(text)) return true;
    if (!text.includes(PKG_NAME)) return false;
    if (ownBundle) return text.includes(ENTRY_ID);
    const uiOnly = /(?:id)[ \t]*:[ \t]*['"]?gokifu-ui/.test(text) && !text.includes(ENTRY_ID) && !text.includes("compaction-basic");
    return !uiOnly;
  };
  for (const bundle of bundles) {
    const pkgDir = nodePath.join(profileDir, "node_modules", bundle);
    const patchState = resolveBundlePatchFiles(pkgDir);
    if (patchState.error !== undefined) {
      errors.push(patchState.error);
      continue;
    }
    for (const file of patchState.files) {
      const state = readTextState(file);
      if (!state.ok) {
        errors.push(state.error);
        continue;
      }
      const text = state.text;
      if (text === null) {
        // 活动 bundle 清单已经声明该补丁文件，却读不到内容：发现结果不完整，不能当成“无补丁”。
        errors.push(`活动 bundle ${bundle} 声明的补丁文件不存在或无法读取：${file}`);
        continue;
      }
      const item = { name: bundle, file, text, pendingState: state.pendingState };
      const declaresPreset = text.includes("@deepseek-ai/dsh-agent-preset");
      if (bundle === PKG_NAME) {
        // 1.15.0+：本包 patch = UI 行 + preset 行（一个包装上就接管）；UI-only 的旧包继续排除（见上方注释）。
        if (declaresPreset && text.includes(ENTRY_ID)) {
          ownPresets.push(item);
          pushOrdered(item);
          ownPresetHit = true;
        } else if (includeAllActivePatches) {
          out.push(item);
          pushOrdered(item);
        }
        continue;
      }
      const realPreset = hasActivePresetCriterion(text, false);
      if (!includeAllActivePatches && !declaresPreset && !text.includes("- id: compaction-basic") && !text.includes(PKG_NAME)) continue;
      out.push(item);
      pushOrdered(item);
      if (realPreset) foreignPresetHit = true;
    }
  }
  const finish = () => {
    // 保持活动 bundle 清单中的声明顺序（配置来源解析依赖后置覆盖规则）；面板若需第三方优先，另行排序展示。
    const files = orderedFiles.length > 0 ? orderedFiles.slice() : [];
    return { files, errors, complete: errors.length === 0 };
  };
  // 关键：只有本包自己命中时**不许提前返回** —— 旧 home 的 preset 在 preset-bundles/ 里，
  // 提前返回会让安装器/doctor 找不到真正要改的 preset（C5 幂等用例就是踩的）。
  // 只有活动清单里存在第三方 preset 命中时才提前结束；本包命中仍继续扫描旧目录保持补丁顺序。
  if (foreignPresetHit) return finish();

  /* ── ② 旧一代：<home>/preset-bundles/<dir>/cordis.patch.yml（原行为） ── */
  const root = nodePath.join(dshHome, "preset-bundles");
  try {
    for (const entry of nodeFs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = nodePath.join(root, entry.name, "cordis.patch.yml");
      const state = readTextState(file);
      if (!state.ok) {
        errors.push(state.error);
        continue;
      }
      const text = state.text;
      const pendingOnly = text === null && state.pendingState && state.pendingState.state !== "none";
      if (text === null && !pendingOnly) continue;
      if (pendingOnly || includeAllActivePatches || text.includes(PKG_NAME) || text.includes("- id: compaction-basic")) {
        const item = { name: entry.name, file, text, pendingState: state.pendingState };
        out.push(item);
        pushOrdered(item);
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") errors.push(`无法读取 ${root}：${String(error?.message ?? error)}`);
  }
  return finish();
}

export function findPresetFiles(home = resolveHome(), profile = "desktop", options = {}) {
  // 兼容旧 API 形状：调用方（install/doctor 的两处一致性测试）只期望 {name,file,text}，
  // pendingState 诊断属于 findPresetFilesDetailed 的新增字段，不泄漏到基础结果里。
  return findPresetFilesDetailed(home, profile, options).files.map((item) => (
    item && Object.prototype.hasOwnProperty.call(item, "pendingState")
      ? { name: item.name, file: item.file, text: item.text }
      : item
  ));
}

/* ─────────────────── 棋谱扫描/解析缓存（P4：首屏 state 性能） ───────────────────
 *
 * 现场（perf task-26）：live 132~133 个 graph.json / 33MB，首屏 state 一次要把它们**全部** parse 一遍
 * （todayAggregate），耗时 342~400ms，分解为 existsSync 76.5 + readFile 160.3 + JSON.parse 20.3 + 聚合 2.7。
 * 但 state 只在页面打开/保存后调用，绝大多数文件自上次调用以来根本没变 ⇒ 按 (path, mtimeMs, size) 缓存
 * 「解析后真正被用到的字段」，热路径只剩一次目录扫描 + 133 次 stat。
 *
 * 三条纪律：
 *   · 缓存值**只存聚合用得到的字段**（foldMarks / 计数），不存整张图 —— 133 张图全留会占上百 MB。
 *   · 坏图（JSON.parse 失败）也缓存"坏"这个事实，否则一个坏文件会每次被重新读一遍。
 *   · 同一个请求里 latestGraph 与 todayAggregate **共用一次扫描**（否则 readdir+stat 要跑两遍）。
 */
const GRAPH_CACHE = new Map();
// ★ C282：基础上限 256，并改成**真正的 LRU 淘汰**（满了只逐条淘汰，绝不 clear 雪崩）。
// ★ 面板大工作集修正：256 小于真机 925 个会话时，顺序扫描会循环淘汰 —— 每次打开仍全量重读。
//   因此完整扫描的缓存下限必须覆盖本次 files；小扫描仍用 256，不预设一个永远不够大的硬编码总数。
const GRAPH_CACHE_MAX = 256;

function graphCacheCapacity(scan) {
  const files = Array.isArray(scan?.files) ? scan.files.length : 0;
  return Math.max(GRAPH_CACHE_MAX, files);
}

/**
 * 把 key 放到队尾（= 最近使用），并在超限时淘汰队首（= 最久未用）。
 * 抽成纯函数是为了能单独测：缓存策略错了不会报错，只会**悄悄变慢**。
 */
export function lruSet(map, key, value, max = GRAPH_CACHE_MAX) {
  map.delete(key); // 先删再插 ⇒ 插入序 = 最近使用序
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
  return map;
}

/** 目录扫描：{root, files:[{dir,file,mtimeMs,size}]}（不读文件内容）。 */
export function collectGraphFiles(home = resolveHome()) {
  const root = nodePath.join(home, "chess-context", "sessions");
  const files = [];
  let entries;
  try {
    entries = nodeFs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { root, files };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = nodePath.join(root, entry.name, "graph.json");
    // throwIfNoEntry:false 比 existsSync+statSync 少一次系统调用（这条在 133 个会话上是真金白银）
    const stat = nodeFs.statSync(file, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    files.push({ dir: entry.name, file, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  return { root, files };
}

/**
 * ★ C232：数出「已修正的失败」—— 同一条 `action` 后来又跑通的失败边。
 * 与 `scripts/doctor.mjs` 的「热清单抗干扰」同一条判据（那边数全部会话，这里数单个会话）。
 * 没有任何副作用；坏图返回 0（面板不许因为一张坏图整页坏掉）。
 */
// ★ C300：实现搬到 `rooms/kifu-model.mjs`（doctor 与面板共用一份），这里只再导出，保持对外 API 不变。
export { countResolvedFailures };

/**
 * ★ C260：补账的**在途闸门**（模块级）。同一进程同一时刻只允许一次真补账。
 * 用对象包一层，测试可以读/重置，不需要额外导出整套状态。
 */
export const BACKFILL_GATE = { inFlight: false };

/** ★ C416：欠账清单短缓存（10 秒），避免干跑与真补连着扫两遍。 */
const LIST_DEBTS_CACHE = new Map();

/** 每个文件的聚合摘要缓存（key = 绝对路径 + mtimeMs + size）。 */
function graphSummary(entry, cacheMax = GRAPH_CACHE_MAX) {
  const cached = GRAPH_CACHE.get(entry.file);
  if (cached !== undefined && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) {
    // 小扫描保留原始调用；只有大工作集需要显式容量（C282 的静态接线守卫也锁定这一分支）。
    if (cacheMax === GRAPH_CACHE_MAX) lruSet(GRAPH_CACHE, entry.file, cached);
    else lruSet(GRAPH_CACHE, entry.file, cached, cacheMax);
    return cached;
  }
  let summary = null;
  try {
    const g = JSON.parse(nodeFs.readFileSync(entry.file, "utf8"));
    summary = {
      foldMarks: g.foldMarks ?? [],
      foldCount: g.foldCount ?? 0,
      lastFoldTotalTokens: g.lastFoldTotalTokens ?? 0,
      checkpointSeq: g.checkpointSeq ?? null,
      lastFoldUsage: g.lastFoldUsage ?? null,
      failures: Object.values(g.edges ?? {}).filter((edge) => edge?.result === "failure").length,
      // ★ C232：**已修正的失败**（同一条 action 后来又跑通了）—— 与 doctor 的「抗干扰度」同口径。
      //   面板上直接可见，用户不用跑 doctor 就知道 LEARNED 里有多少行是"自己已经修好"的。
      resolvedFailures: countResolvedFailures(g),
      nodes: Object.keys(g.nodes ?? {}).length,
      edges: Object.keys(g.edges ?? {}).length,
    };
  } catch {
    summary = null; // 坏图：缓存「坏」这个事实，别每次重读
  }
  const row = { mtimeMs: entry.mtimeMs, size: entry.size, summary };
  lruSet(GRAPH_CACHE, entry.file, row, cacheMax);
  return row;
}

/** 丢掉已消失会话的缓存条目（只清当前 root 下的，别的 home 不动）。 */
function pruneGraphCache(root, files) {
  const alive = new Set(files.map((f) => f.file));
  const prefix = root.endsWith(nodePath.sep) ? root : `${root}${nodePath.sep}`;
  for (const key of GRAPH_CACHE.keys()) {
    if (key.startsWith(prefix) && !alive.has(key)) GRAPH_CACHE.delete(key);
  }
}

/** 最近活跃的棋谱（按 graph.json mtime）。 */
export function latestGraphFrom(scan) {
  const cacheMax = graphCacheCapacity(scan);
  const best = scan.files.reduce((acc, file) => (acc === null || file.mtimeMs > acc.mtimeMs ? file : acc), null);
  if (best === null) return null;
  const summary = graphSummary(best, cacheMax).summary;
  if (summary === null) return null;
  return {
    session: best.dir,
    updatedAt: best.mtimeMs,
    foldCount: summary.foldCount,
    totalAfter: summary.lastFoldTotalTokens,
    checkpointSeq: summary.checkpointSeq,
    lastFold: summary.foldMarks.length > 0 ? summary.foldMarks[summary.foldMarks.length - 1] : null,
    lastUsage: summary.lastFoldUsage,
    failures: summary.failures,
    resolvedFailures: summary.resolvedFailures ?? 0,
    nodes: summary.nodes,
    edges: summary.edges,
  };
}

/** 折痕列表只暴露最近 20 条，与图本身的折痕保留上限一致。 */
export const FOLD_LIST_LIMIT = 20;

function finiteNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 页面折痕的字段白名单。保留原始 lastFold 契约不动，列表走 state.foldMarks。
 * usage 也只给页面实际渲染的三个 token 数，不透出摘要正文、路由等无关字段。
 */
export function foldMarksForUi(foldMarks) {
  const marks = Array.isArray(foldMarks) ? foldMarks : [];
  return marks.slice(-FOLD_LIST_LIMIT).reverse().map((mark) => {
    const rawUsage = mark?.usage;
    const usage = rawUsage !== null && typeof rawUsage === "object" && !Array.isArray(rawUsage)
      ? {
          inputTokens: finiteNumberOrNull(rawUsage.inputTokens),
          outputTokens: finiteNumberOrNull(rawUsage.outputTokens),
          totalTokens: finiteNumberOrNull(rawUsage.totalTokens),
        }
      : null;
    return {
      at: finiteNumberOrNull(mark?.at) ?? (typeof mark?.at === "string" && mark.at !== "" ? mark.at : null),
      seqStart: finiteNumberOrNull(mark?.seqStart),
      seqEnd: finiteNumberOrNull(mark?.seqEnd),
      trigger: typeof mark?.trigger === "string" && mark.trigger !== "" ? mark.trigger : null,
      summaryChars: finiteNumberOrNull(mark?.summaryChars),
      usage,
      truncated: typeof mark?.truncated === "boolean" ? mark.truncated : null,
      finishReason: typeof mark?.finishReason === "string" && mark.finishReason !== "" ? mark.finishReason : null,
    };
  });
}

/** 全局最近折痕：跨会话按 foldMark.at 排序，最近 20 条在前；坏图跳过，真空才返回 []。 */
export function latestFoldMarksFrom(scan) {
  const files = Array.isArray(scan?.files) ? scan.files : [];
  const cacheMax = graphCacheCapacity(scan);
  const all = [];
  for (const file of files) {
    const summary = graphSummary(file, cacheMax).summary;
    if (summary === null) continue;
    // 每个会话只取它自己的最近 20 条：全局前 20 不可能落在某个会话的第 21 条之后。
    all.push(...foldMarksForUi(summary.foldMarks));
  }
  const epoch = (mark) => {
    const at = mark?.at;
    if (typeof at === "number" && Number.isFinite(at)) return at;
    if (typeof at === "string" && at !== "") {
      const parsed = Date.parse(at);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  };
  return all
    .map((mark, index) => ({ mark, index, at: epoch(mark) }))
    .sort((left, right) => {
      // 没有合法时刻的旧记录仍保留，但排在有时刻的记录之后；原始相对顺序作为稳定次序。
      if (left.at === null && right.at !== null) return 1;
      if (left.at !== null && right.at === null) return -1;
      if (left.at !== right.at) return right.at - left.at;
      return left.index - right.index;
    })
    .slice(0, FOLD_LIST_LIMIT)
    .map(({ mark }) => mark);
}

/** 今天的 fold 汇总（按 foldMarks.at，不按文件 mtime）。 */
/**
 * ★ C239：折叠成本的**估算**（美元）。价目来自 DeepSeek 官方页（2026-11-02 抓取，deepseek-flash，低峰）：
 *   命中 $0.003 / 未命中 $0.15 / 输出 $0.6（每 1M tokens）。价目会变 ⇒ 这里只给"量级"，页面必须写「估算」。
 * 判据（本机实测）：fold 的输入几乎不命中（3.4%），输出只占 3.7% —— 所以估算主要看未命中的输入。
 * @param {{inputTokens?:number, cacheReadTokens?:number, outputTokens?:number}} usage
 * @returns {number|null} 美元；没有 usage ⇒ null（页面显示 —，不许编 0）
 */
/**
 * ★ C271：价目**只在这里写一次**（美元 / 每 1M tokens），并注明出处与口径。
 * 官方有两档（高峰/低峰），这里用**低峰**（便宜的那档）⇒ 估算是**下限**，不是上限。
 * 依据：docs/knowledge/成本模型-deepseek价格.md（`test/ui-update` C271 会比对两者的数字，漂了就红）。
 */
export const PRICE_USD_PER_MTOK = Object.freeze({
  miss: 0.15, // 输入 cache miss（低峰）
  hit: 0.003, // 输入 cache hit（低峰）—— 比 miss 便宜 50 倍
  out: 0.6, // 输出（低峰）
});

/**
 * ★ C345：**官方是两个模型、两种价**（2026-11-03 抓 <https://api-docs.deepseek.com/quick_start/pricing>）：
 *
 * | 每 1M token（低峰） | deepseek-flash | deepseek-v4-pro |
 * |---|---|---|
 * | 输入 cache hit | $0.003 | $0.022 |
 * | 输入 cache miss | $0.15 | $0.66 |
 * | 输出 | $0.6 | $1.98 |
 *
 * 差别是 **3.3×–4.4×**。此前 `estimateFoldCostUsd` 一律按 flash 算 ——
 * 如果用户跑的是 pro，面板上的"今日折叠成本"会**低报 4 倍多**。
 * 低报比不报更糟：它让人以为很便宜。
 */
/**
 * ★ C452：**峰谷两档价**（官方原文："Off-peak rates are half of the peak rates"）。
 *
 * 我们表里（C271/C345）用的都是**低峰价** ⇒ 估算是**下限**。而高峰时段换算到北京时间恰好是
 * **工作日 09:00–12:00 与 14:00–18:00**（UTC 01–04 / 06–10）—— 正是大家真正在干活的时候。
 * 也就是说：白天算出来的成本可能**低报一倍**。这一行把它说清楚，并给一个能判定的函数。
 */
export const PEAK_MULTIPLIER = 2;

/**
 * 现在（或指定时刻）是不是**高峰时段**。官方口径：UTC 周一~周五 01:00–04:00 与 06:00–10:00。
 *
 * **已知近似**：官方还要排除"中国法定节假日"（原文："excluding Chinese public holidays"），
 * 我们离线没有节假日表 ⇒ 节假日会被算成高峰（**只会高估，不会低估**，方向上是安全的）。
 *
 * @param {Date|number|string} [at]
 * @returns {boolean}
 */
export function isPeakUtc(at) {
  const d = at instanceof Date ? at : new Date(at ?? Date.now());
  if (Number.isNaN(d.getTime())) return false;
  const weekday = d.getUTCDay(); // 0=周日, 6=周六
  if (weekday === 0 || weekday === 6) return false;
  const hour = d.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export const MODEL_PRICES_USD_PER_MTOK = Object.freeze({
  "deepseek-flash": PRICE_USD_PER_MTOK,
  "deepseek-v4-pro": Object.freeze({ miss: 0.66, hit: 0.022, out: 1.98 }),
});

/**
 * 按模型名挑单价。认不出的名字一律回落到 flash（= 下限估算），并在调用方标注"按 flash 估"。
 * @param {string} [model]
 * @returns {{miss:number, hit:number, out:number, matched:boolean}}
 */
export function priceForModel(model, { at = null } = {}) {
  const key = String(model ?? "").trim().toLowerCase();
  const base = key.includes("pro") ? MODEL_PRICES_USD_PER_MTOK["deepseek-v4-pro"] : PRICE_USD_PER_MTOK;
  const matched = key.includes("pro") || key.includes("flash");
  // ★ C452：峰时价 = 低谷价 × 2（官方原文）。
  //   **不传 `at` = 按低谷算（下限），而不是按"现在"** —— 否则同一份 usage 的结果会在一天里翻倍，
  //   历史数字、单测、落盘文档全都会跟着漂（这是比"少算"更糟的一类问题）。
  //   要看高峰价必须**显式**传时刻，调用方自己决定。
  const peak = at === null || at === undefined ? false : isPeakUtc(at);
  const k = peak ? PEAK_MULTIPLIER : 1;
  return { miss: base.miss * k, hit: base.hit * k, out: base.out * k, matched, peak };
}

export function estimateFoldCostUsd(usage, model = usage?.model, { at = null } = {}) {
  const input = Number(usage?.inputTokens);
  if (!Number.isFinite(input) || input < 0) return null;
  const hit = Math.max(0, Number(usage?.cacheReadTokens) || 0);
  const output = Math.max(0, Number(usage?.outputTokens) || 0);
  // ★ C361：**`inputTokens` 到底是"全部输入"还是"未命中输入"？** 真机数据给了答案：
  //   会话文件里一条真实 usage 是 `{inputTokens:2158, outputTokens:257, totalTokens:21999, cacheReadTokens:19584}`，
  //   且 2158 + 19584 + 257 = 21999 ⇒ **inputTokens 只算未命中部分**（miss），total 才是三者之和。
  //   旧实现按"input 含 hit"算（miss = input - hit）⇒ 命中一多 miss 就被算成 0，**成本被严重低估**。
  //   这里用 totalTokens 自证：若 total ≈ miss + hit + out，就按"input 即 miss"；否则退回老口径。
  const total = Number(usage?.totalTokens);
  const looksSplit = Number.isFinite(total) && total > 0 && Math.abs(total - (input + hit + output)) <= 2;
  const miss = looksSplit ? input : Math.max(0, input - hit);
  const hitTokens = looksSplit ? hit : Math.min(input, hit);
  const p = priceForModel(model, { at });
  return (miss * p.miss + hitTokens * p.hit + output * p.out) / 1e6;
}

export function todayAggregateFrom(scan) {
  const cacheMax = graphCacheCapacity(scan);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const from = start.getTime();
  let folds = 0;
  let shadowed = 0;
  let costUsd = 0;
  let costKnown = 0;
  let peakFolds = 0;
  const sessions = new Set();
  let totalSessions = 0;
  let totalFailures = 0;
  let truncated = 0;
  // ★ C609：**「不知道」必须和「没截断」分开数**。旧口径下两者都落在 0 上 ⇒ 仪器静默失灵时面板看起来完全正常。
  let truncatedUnknown = 0;
  // ★ C610：**「输入被裁」单独一个数**，不与上面的输出截断相加。
  //   为什么必须分开：`truncated` 答的是「模型**写没写完**」，`inputTruncated` 答的是「模型**看没看全**」。
  //   真机 526 条 foldMark 里 238 条是 `truncated:false` 而输入侧裁过（假「没截断」，审计见
  //   `scripts/input-truncation-audit.mjs`）—— 混成一个数就再也分不出是"输出短了"还是"输入少了"。
  //   只数**有证据裁过**（`=== true`）；`false` 与缺失（旧记录）都不数。
  let inputTruncated = 0;
  for (const file of scan.files) {
    totalSessions += 1;
    const summary = graphSummary(file, cacheMax).summary;
    if (summary === null) continue;
    const marks = summary.foldMarks.filter((mark) => (mark.at ?? 0) >= from);
    if (marks.length > 0) {
      folds += marks.length;
      sessions.add(file.dir);
      shadowed += marks.reduce((sum, mark) => sum + (mark.shadowedTokens ?? 0), 0);
      for (const mark of marks) {
        // ★ C453：**按这次折叠发生的时刻计价**。C452 把峰谷两档补上了，但如果这里不传时刻，
        //   每一次折叠都会被按低谷价算 —— 白天干活时面板就系统性**低报一倍**。
        //   `foldMark.at` 本来就有，只是以前没人用它定价。
        const cost = estimateFoldCostUsd(mark?.usage, mark?.usage?.model, { at: mark?.at ?? null });
        if (cost !== null) {
          costUsd += cost;
          costKnown += 1;
          // 顺便记一下"今天有几笔是按高峰价算的" —— 让面板能标出来，不然用户没法解释这个数为什么比昨天高
          if (mark?.at !== null && mark?.at !== undefined && isPeakUtc(mark.at)) peakFolds += 1;
        }
      }
    }
    totalFailures += summary.failures;
    // ★ C390：今日**被截断**的折叠数（finishReason = max-tokens/length 类）。
    //   C317–C321 把这个字段装好了，但面板一直没用它 ⇒ 用户看不到"摘要被截断"这件事。
    // ★ C609：**离线补折不写 `finishReason`** —— 它的写入点（`applyOfflineFoldToGraph`）手上只有
    //   「我们判没判它没写完」这个结论（落 `truncated`）；上游 finish 在那个点上**根本取不到**
    //   （`runOfflineFold` 的 chunk 只带 usage/model，没带 finish）。所以只读 `finishReason`
    //   ⇒ 现在的主来路（真机 283/462 条 foldMark 是离线补折）被截断了也看不见。
    //   两个字段**语义不同、永不互相写入**，这里只做"或"，任何一种证据都不漏：
    //     · `finishReason` 是字符串 ⇒ 知道上游怎么结束的（max-tokens/length = 被截断）；
    //     · `truncated === true`     ⇒ 我们的判定是"没写完"；
    //     · `truncated === false`    ⇒ 我们的判定是"写完了"（有证据的"没截断"，不是"不知道"）；
    //     · 两个字段都没有（旧记录 / 该写入点没采集）⇒ **不知道**，单独计数，别混进前两档。
    for (const mark of marks) {
      if (isTruncatedFinish(mark?.finishReason) || mark?.truncated === true) truncated += 1;
      else if (mark?.truncated !== false && typeof mark?.finishReason !== "string") truncatedUnknown += 1;
      // ★ C610：输入侧裁切独立计数（绝不并进 `truncated`）
      if (mark?.inputTruncated === true) inputTruncated += 1;
    }
  }
  // ★ C239：`costUsd` 是**估算**（官方价目 × 真实 usage）；`costKnown` 是有 usage 的 fold 数，供页面标注覆盖率。
  // ★ C609：`truncatedUnknown` 只能**追加在最后**（C390 的接口契约：旧字段顺序不动，新字段必须是数字）。
  return {
    folds,
    shadowed,
    sessions: sessions.size,
    totalSessions,
    totalFailures,
    costUsd,
    costKnown,
    truncated,
    peakFolds,
    truncatedUnknown,
    // ★ C610：今日**输入侧被裁**的折叠数（事件没放进去 / 单条正文被切）。与 `truncated` 语义不同，永不合并。
    inputTruncated,
  };
}

/** 一次扫描 + 清缓存，给同一个请求里的两个聚合用。 */
function scanGraphs(home = resolveHome()) {
  const scan = collectGraphFiles(home);
  pruneGraphCache(scan.root, scan.files);
  return scan;
}

/** 兼容旧调用点（单独调用 = 自己扫一次）。 */
function latestGraph(home = resolveHome()) {
  return latestGraphFrom(scanGraphs(home));
}

/** 兼容旧调用点（单独调用 = 自己扫一次）。 */
function todayAggregate(home = resolveHome()) {
  return todayAggregateFrom(scanGraphs(home));
}

/**
 * 从请求体里取 profile 名（W-D）。只允许安全字符（挡住 `../` 之类的路径穿越）；
 * 缺省 / 非法一律回落 `desktop` —— **保持向后兼容**（老的调用方根本不带这个字段）。
 */
function profileFromRequest(body, fallback = "desktop") {
  return resolveProfileName(body?.profile, fallback);
}

/** 取根 realm 里由引擎挂出的桥（`backfill-subagent` / `backfill` 两处共用；异常按缺失处理）。 */
function engineBridge() {
  try {
    return globalThis[Symbol.for("dsh-gokifu.engine")] ?? null;
  } catch {
    return null;
  }
}

/**
 * 安装/单实例/摘要模型 三项体检（比 test/doctor.mjs 轻，够页面用）。
 *
 * ★ W-D（2026-11-01）：profile 名以前在这里写死成 `desktop` —— 非默认 profile 的实例
 *   （真实测试实例的 profile 叫 `web`）明明装好并进了 `dsh.profile.bundles`，自检却报
 *   `installed:false, notInBundles:true`。而「装了没反应」排障第一眼看的就是这个接口，
 *   它说假话的代价很高。现在与 {@link findPresetFiles} 同一个口径：查 `profiles/<profile>/`。
 *   返回体带 `profile`，一眼能看出读的是哪个 profile。
 *
 * @param {string} home DSH_HOME
 * @param {{name:string,file:string,text:string}[]} presets 已发现的 preset（调用方必须用**同一个** profile 发现）
 * @param {string} [profile] profile 名（默认 desktop；空/非法回落 desktop）
 */
function health(home = resolveHome(), presets = findPresetFiles(home), profile = "desktop") {
  const profileName = profile || "desktop";
  const profileDir = nodePath.join(home, "profiles", profileName);
  // mounted 的判据（1.16 起改口径）：
  //   · 旧架构（≤1.15.x）：靠「preset 声明里出现本引擎行」证明挂上了；
  //   · 新架构（1.16+）：**不需要 preset 文件** —— 压缩后端由 bundle patch 里
  //     `- id: preset-{standard,ptc,minimal,cordis}` 四行整体覆盖直接换掉（见 scripts/make-presets-override.mjs）。
  //     此时若还按 preset 判，明明装好了，页面 pill 仍然写「未接管」⇒ 直接说假话。
  //   ⇒ 两个通道任一成立即算挂载：本包进了 profile 的 `dsh.profile.bundles`（UI 行会启动、patch 会合并），
  //     或仍存在挂了本引擎的 preset 声明（兼容 1.15.x 的 home）。
  // singleInstance：**在这份声明里**没有 compaction-basic（作用域是 preset 内部，不是全局）。
  const withOurs = presets.filter((p) => typeof p.text === "string" && p.text.includes(ENTRY_ID));
  const withNative = withOurs.filter((p) => /^\s*- id: compaction-basic\s*$/m.test(p.text));
  let profileOk = false;
  let inBundles = false;
  const packageState = readProfilePackageState(profileDir);
  if (packageState.ok) {
    const pkg = packageState.pkg;
    profileOk = Boolean(pkg.dependencies?.[PKG_NAME]) || nodeFs.existsSync(nodePath.join(profileDir, "node_modules", PKG_NAME));
    const bundlesState = bundlesStateFromPackage(pkg);
    inBundles = bundlesState.ok && bundlesState.bundles.includes(PKG_NAME);
  }
  return {
    profile: profileName,
    installed: profileOk,
    mounted: inBundles || withOurs.length > 0,
    singleInstance: withNative.length === 0,
    notInBundles: !inBundles,
    presets: presets.map((p) => ({ name: p.name, file: p.file })),
  };
}

/* ───────────────────── 模型目录（U1）：只读宿主，不存凭据 ───────────────────── */

/**
 * 单次宿主调用的时间上限（毫秒）。
 *
 * 为什么要它：不是所有适配器都本地查表 —— `dsh-llm-deepseek` 的 `listModels()` 是
 * `discoverModels?.(provider) ?? []`（发现钩子可能走网络），`resolveModel()` 还要先 `connection()`。
 * 这台机器的组合树里 `llm-deepseek-api-key` / `llm-deepseek-account` 都在（见组合树实测），
 * 所以「首屏等一个网络发现」是真会发生的。**页面宁可少一个下拉项，也不许卡住首屏。**
 */
const CATALOG_CALL_TIMEOUT_MS = 4000;

/**
 * 给一个 promise 套时间上限；超时按「拿不到」处理（调用方的 catch 会接住）。
 * @param {Promise<any>} promise
 * @param {number} [ms] 上限（毫秒）
 * @param {string} [reason] 超时错误文本（默认沿用换模型目录那条；版本检查传自己的）
 */
async function withinBudget(promise, ms = CATALOG_CALL_TIMEOUT_MS, reason = "catalog call timed out") {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        // ⚠ 不许 unref：这个 timer 就是「保证一定会 settle」的那一半。
        //   unref 掉之后，如果宿主调用恰好不产生任何句柄（真实卡死就是这种），
        //   事件循环会先空转退出 ⇒ await 永远不返回（实测：test 里报 unsettled top-level await）。
        timer = setTimeout(() => reject(new Error(reason)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 单个模型的**真实**上下文窗口。
 *
 * 为什么不能从 `listModels()` 直接读：宿主 `LlmRuntime.listModels(provider)` 的返回项实测只有
 * `{ provider, id, name, description?, inputModalities? }` —— **没有窗口字段**。
 * 窗口只出现在 `resolveModelInfo(provider, model)` 的 `context.contextWindow` 里
 * （宿主对它做 `Number.isInteger(w) && w > 0` 校验，非法直接抛 `INVALID_MODEL_CONTEXT`）。
 * 所以这里逐模型再问一次。
 *
 * 拿不到（没这方法 / 抛错 / 超时 / 字段缺失 / 非法）一律返回 `null` —— **绝不伪造数字**：
 * 页面拿 null 就显示 `—`，写死一个 1000000 会把进度条画成假的。
 */
async function contextWindowOf(llm, provider, modelId, timeBudgetMs) {
  try {
    if (typeof llm?.resolveModelInfo !== "function") return null;
    const info = await withinBudget(llm.resolveModelInfo(provider, modelId), timeBudgetMs);
    const window = info?.context?.contextWindow;
    return Number.isInteger(window) && window > 0 ? window : null;
  } catch {
    return null;
  }
}

/**
 * 读宿主已注册的模型目录，聚合成页面下拉要用的稳定形状。
 *
 * 契约（U2 的 `lib/client.js` 靠它衔接，改动要同步）：
 * ```js
 * { providers: [ { provider, name, models: [ { id, name, contextWindow: number|null } ] } ] }
 * ```
 * 不稳定/失败的形态**一律降级**，本函数永不抛：
 *   · 没有 llm 服务 / `listProviders()` 抛错 ⇒ `{ providers: [] }`
 *   · 某个 provider 的 `listModels()` 抛错 ⇒ 只跳过它，其它照常
 *   · 模型项缺 `id` 或 `name` ⇒ 丢弃（不产出半截项）
 * 排序：provider 按 id、模型按 name（同名再按 id），保证同一目录每次输出一致（页面快照可测）。
 *
 * 时间预算：每次宿主调用（listProviders / listModels / resolveModelInfo）都有上限（默认 4 s），
 * 超时按「拿不到」处理 —— 适配器的模型发现可能走网络，首屏不许被它拖住。
 *
 * @param {any} llm 宿主 llm 服务（`LlmRuntime`）；测试可注入假对象
 * @param {{timeBudgetMs?:number}} [options] 单次宿主调用的时间上限（毫秒；测试可调小）
 * @returns {Promise<{providers:{provider:string,name:string,models:{id:string,name:string,contextWindow:number|null}[]}[]}>}
 */
export async function modelCatalog(llm, options = {}) {
  const empty = { providers: [] };
  // 单次宿主调用的时间预算（见 withinBudget 的注释）；测试可传更小的值
  const budget = Number.isFinite(options.timeBudgetMs) && options.timeBudgetMs > 0 ? options.timeBudgetMs : CATALOG_CALL_TIMEOUT_MS;
  // 测试与降级路径都会走到这里（fake ctx 可能根本没有 llm）
  if (llm === null || typeof llm !== "object") return empty;
  let routes;
  try {
    if (typeof llm.listProviders !== "function") return empty;
    routes = await withinBudget(llm.listProviders(), budget);
  } catch {
    return empty; // ③ 连 provider 都列不出来 ⇒ 空目录，绝不抛
  }
  if (!Array.isArray(routes)) return empty;

  const providers = [];
  for (const route of routes) {
    // 实测返回形状是 `[{ id, name }]`（宿主 registration 里的 provider 就是 {id,name}）。
    // 顺手容忍纯字符串（将来若改成 id 列表，也不至于整页空白）——但对象缺 id 就跳过。
    const providerId = typeof route === "string" ? route : typeof route?.id === "string" ? route.id : null;
    if (providerId === null || providerId.length === 0) continue;
    const displayName = typeof route?.name === "string" && route.name.length > 0 ? route.name : providerId;
    let listed;
    try {
      if (typeof llm.listModels !== "function") continue;
      listed = await withinBudget(llm.listModels(providerId), budget);
    } catch {
      continue; // ② 单个 provider 失败 ⇒ 只跳过它
    }
    if (!Array.isArray(listed)) continue;
    // ④ 缺 id / name 的畸形项直接过滤掉（半截项比没有更糟：页面会渲染出一个选不了的 option）
    const usable = listed.filter(
      (model) => typeof model?.id === "string" && model.id.length > 0 && typeof model?.name === "string" && model.name.length > 0,
    );
    // 逐模型取窗口：并发问，单个失败只让那一项变 null（⑤）
    const models = await Promise.all(
      usable.map(async (model) => ({
        id: model.id,
        name: model.name,
        contextWindow: await contextWindowOf(llm, providerId, model.id, budget),
      })),
    );
    models.sort((a, b) => a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id, "en"));
    providers.push({ provider: providerId, name: displayName, models });
  }
  providers.sort((a, b) => a.provider.localeCompare(b.provider, "en"));
  return { providers };
}

/* ───────────────────── 版本检查（U5）：只读 registry，绝不安装 ───────────────────── */

/**
 * 「检查更新」的唯一定义 —— `action:"update"`（点「重新检查」）与 `state.update`（首屏读缓存）共用这一份。
 *
 * **为什么必须只读**：升级要改 `profiles/<profile>/package.json`（`dsh plugin --profile … add`），
 * 装完还得重载宿主才会用上新版本。那是人的动作；这里只负责说清「现在是不是新版本、升级命令长什么样」，
 * 一个字节都不写、一个子进程都不起、也不碰 `node_modules`。
 *
 * 契约（`lib/client.js` 与 `test/ui-update.test.mjs` 靠它衔接，改字段要同步）：
 * ```js
 * { ok:true, current, latest, publishedAt, hasUpdate, command, error, cachedAt }
 * ```
 * 失败**不抛**：`ok:true, latest:null, hasUpdate:false, error:"<原因>"`。
 * registry 不可达是常态（离线 / 公司网 / 上游故障），页面只该显示「检查失败」+ 原因，
 * 不许整页坏掉，更不该让首屏等它。
 */
export const UPDATE_CACHE_MS = 10 * 60 * 1000;

/**
 * 失败快照只留 60 秒（成功留 {@link UPDATE_CACHE_MS}）。
 * 为什么两种 TTL：registry 抖一下不该让那一行 10 分钟都写着「检查失败」；
 * 但也不能每次开页都重打一个已经挂掉的域名（离线时那就是每次开页卡 5 秒）。
 */
const UPDATE_FAILURE_CACHE_MS = 60 * 1000;

/** registry 请求上限（毫秒）—— 外层 `withinBudget` 与 `AbortSignal.timeout` 用同一个数。 */
const UPDATE_TIMEOUT_MS = 5000;

/** 包文档（packument）：`dist-tags.latest` 是 registry 的权威「最新版」，`time[版本]` 是它的发布时间。 */
const REGISTRY_PACKUMENT_URL = `https://registry.npmjs.org/${encodeURIComponent(PKG_NAME)}`;

/**
 * 内存缓存：**键 = profile**。
 * 为什么键里必须带 profile：命令里嵌着 `--profile <name>`，串了就会把 A 机器的升级命令贴给 B。
 */
const UPDATE_CACHE = new Map();

/** 正在飞的请求（同一个 profile 共用；见 {@link checkUpdate} 里的单飞说明）。 */
const UPDATE_INFLIGHT = new Map();

/**
 * 解析 `1.2.3` / `v1.2.3` / `1.2.3-rc.1+build.7`。解析不了 ⇒ `null`（**不猜**）。
 * @param {any} text
 * @returns {{major:number, minor:number, patch:number, prerelease:string}|null}
 */
export function parseVersion(text) {
  const raw = String(text ?? "").trim().replace(/^v/i, "");
  const matched = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw);
  if (matched === null) return null;
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    prerelease: matched[4] ?? "",
  };
}

/** semver §11：预发布标识逐段比，数字段按数值比且优先级低于字母段。 */
function comparePrerelease(left, right) {
  const a = left.split(".");
  const b = right.split(".");
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    const aNumber = /^\d+$/.test(a[index]) ? Number(a[index]) : null;
    const bNumber = /^\d+$/.test(b[index]) ? Number(b[index]) : null;
    if (aNumber !== null && bNumber !== null) {
      if (aNumber !== bNumber) return aNumber < bNumber ? -1 : 1;
      continue;
    }
    if (aNumber !== null) return -1;
    if (bNumber !== null) return 1;
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/**
 * 语义化比较：`-1` / `0` / `1`；任一版本解析不了一律 `null`（调用方按「不判断」处理）。
 *
 * **不许用字符串比较**：字典序里 `"0.8.9" > "0.8.10"`、`"1.9.0" > "1.10.0"`，
 * 版本语义上恰好相反 —— 用字符串比会稳定地告诉用户「有新版本」而实际没有（或反过来）。
 * @param {any} left
 * @param {any} right
 * @returns {-1|0|1|null}
 */
/**
 * ★ C394：告诉人「为什么没有更新」。`hasUpdate:false` 有三种完全不同的原因：
 * 已经是最新、**本地比 registry 还新**（自己装的未发布版本）、根本没查到。
 * 不区分的话，用户会以为"我已经是最新了"。
 * @param {string|null} current 本地版本
 * @param {string|null} latest registry 版本
 * @returns {"ahead"|"behind"|"same"|null}
 */
export function versionRelation(current, latest) {
  if (typeof current !== "string" || current === "" || typeof latest !== "string" || latest === "") return null;
  const cmp = compareVersions(latest, current);
  if (cmp === 1) return "behind";
  if (cmp === -1) return "ahead";
  return "same";
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  // 正式版 > 任何预发布（1.18.0 > 1.18.0-rc.1）
  if (a.prerelease === "") return 1;
  if (b.prerelease === "") return -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** 升级命令：profile 用请求里的那个，版本用 registry 给的 latest（拿不到就 `@latest`，npm 自己解析）。 */
function updateCommand(latest, profile) {
  return `dsh plugin --profile ${profile} add ${PKG_NAME}@${latest || "latest"}`;
}

/**
 * 网络/响应异常 → 一句能显示在面板上的中文原因（**不抛**，也不回显整段 HTML）。
 * 特意把 `error.cause.code`（`ECONNREFUSED` / `ENOTFOUND`）带出来：排障第一眼看的就是它。
 */
function describeUpdateError(error) {
  const message = String(error?.message ?? error).trim() || "未知错误";
  const cause = String(error?.cause?.code ?? error?.cause?.message ?? "").trim();
  const combined = cause === "" || message.includes(cause) ? message : `${message}（${cause}）`;
  const truncated = combined.length > 160 ? `${combined.slice(0, 160)}…` : combined;
  const timedOut =
    error?.name === "TimeoutError" || error?.name === "AbortError" || /timed out|timeout|超时/i.test(message);
  if (timedOut) return message.startsWith("请求 registry") ? message : `请求 registry 超时（${UPDATE_TIMEOUT_MS}ms）`;
  return truncated;
}

/**
 * 问 registry 要最新版与它的发布时间。**只读一个 GET**，不下载 tarball、不校验、不安装。
 * `dist-tags.latest` 缺失时容忍裸 manifest 形态（`/latest` 端点也长这样），两者都没有 ⇒ 抛（由调用方转成 error）。
 */
async function fetchRegistryLatest(fetchImpl) {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(UPDATE_TIMEOUT_MS)
      : undefined;
  const response = await fetchImpl(REGISTRY_PACKUMENT_URL, { signal, headers: { accept: "application/json" } });
  if (response === null || response === undefined || typeof response.ok !== "boolean") {
    throw new Error("registry 返回了非 HTTP 响应");
  }
  if (!response.ok) throw new Error(`registry HTTP ${response.status}`);
  const body = await response.json();
  const latest = String(body?.["dist-tags"]?.latest ?? body?.version ?? "").trim();
  if (latest === "") throw new Error("registry 返回里没有 latest 版本号");
  const stamp = body?.time?.[latest];
  const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
  return { latest, publishedAt: Number.isNaN(at) ? null : new Date(at).toISOString() };
}

/**
 * 只读缓存快照（`state.update` 用）：**绝不发网络**，没有缓存/已过期 ⇒ `null`。
 * 首屏因此永远只是「本地读一个 Map」—— registry 慢或挂掉都不会拖住页面打开。
 * @param {string} [profile]
 */
export function cachedUpdate(profile = "desktop") {
  const entry = UPDATE_CACHE.get(String(profile));
  if (entry === undefined) return null;
  const ttl = entry.value.error ? UPDATE_FAILURE_CACHE_MS : UPDATE_CACHE_MS;
  if (Date.now() - entry.at >= ttl) return null;
  return { ...entry.value, cachedAt: new Date(entry.at).toISOString() };
}

/**
 * 检查有没有新版本（**只读**；10 分钟内存缓存，`refresh` 强制绕过）。
 *
 * 永不抛：连「宿主没有 fetch」都转成 `error`。返回体的 `ok` 恒为 `true` ——
 * 对页面来说「检查不到」是一种**正常结果**，不是请求失败。
 *
 * @param {{profile?:string, refresh?:boolean, current?:any, fetch?:Function, timeoutMs?:number}} [options]
 * @returns {Promise<{ok:true, current:any, latest:string|null, publishedAt:string|null, hasUpdate:boolean, command:string, error:string|null, cachedAt:string}>}
 */
export async function checkUpdate(options = {}) {
  const profile = typeof options.profile === "string" && options.profile.trim() !== "" ? options.profile.trim() : "desktop";
  const refresh = options.refresh === true;
  const current = options.current === undefined ? readVersion() : options.current;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : UPDATE_TIMEOUT_MS;
  const fetchImpl =
    typeof options.fetch === "function"
      ? options.fetch
      : typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : null;
  if (!refresh) {
    const cached = cachedUpdate(profile);
    if (cached !== null) return cached;
  }
  // 单飞（single-flight）：同一个 profile 的并发请求共用一次网络。
  // 为什么需要：React 开发态会把 effect 跑两遍、用户也会连点「重新检查」——
  // 没有这一层，2 次点击就是 2 个 registry 请求（缓存只在**完成之后**才生效）。
  const pending = UPDATE_INFLIGHT.get(profile);
  if (pending !== undefined) return pending;
  const task = (async () => {
    const value = {
      ok: true,
      current,
      latest: null,
      publishedAt: null,
      hasUpdate: false,
      relation: null,
      // 兜底：**不知道**最新版时给 `@latest`（由 npm 解析）。知道「不新」时会清空（见下面的赋值）。
      command: updateCommand(null, profile),
      error: null,
    };
    try {
      if (fetchImpl === null) throw new Error("宿主没有可用的 fetch");
      const info = await withinBudget(fetchRegistryLatest(fetchImpl), timeoutMs, `请求 registry 超时（${timeoutMs}ms）`);
      value.latest = info.latest;
      value.publishedAt = info.publishedAt;
      value.hasUpdate = compareVersions(info.latest, current) === 1;
      // ★ C394：同时告诉人比较结果（behind/same/ahead）—— `hasUpdate:false` 不等于"已是最新"。
      value.relation = versionRelation(current, info.latest);
      // ★ 只有**真的有新版**才给命令：本地比 registry 新（自己装的是未发布版本）时给 `@<latest>` 等于教人降级。
      value.command = value.hasUpdate ? updateCommand(info.latest, profile) : "";
    } catch (error) {
      value.error = describeUpdateError(error);
    }
    const at = Date.now();
    UPDATE_CACHE.set(profile, { at, value: { ...value } });
    return { ...value, cachedAt: new Date(at).toISOString() };
  })();
  UPDATE_INFLIGHT.set(profile, task);
  try {
    return await task;
  } finally {
    UPDATE_INFLIGHT.delete(profile);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim().length === 0) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`invalid JSON: ${String(error?.message ?? error)}`));
      }
    });
    req.on("error", reject);
  });
}

/**
 * ★ C673：**对外 JSON 面的版本号**（P3 契约第一步）。
 *
 * 为什么要有它：面板与宿主是两个进程，`/gokifu/api` 的响应形状是**真契约**，
 * 但此前没有任何版本号 —— 加一个字段、改一个嵌套结构，浏览器半只能"看运气"。
 * 有了它，浏览器半可以先看版本再决定怎么解释（不认识就显式报错，而不是静默显示错的东西）。
 *
 * 变更纪律：**只加不改**（新字段随版本号 +1；删/改字段必须先让旧版浏览器半退役）。
 */
export const UI_API_SCHEMA_VERSION = 2;

function sendJson(res, status, payload) {
  // 所有 JSON 响应统一带 `schemaVersion`；已是对象的才注入（字符串/数组原样发）。
  const stamped =
    payload !== null && typeof payload === "object" && !Array.isArray(payload) && payload.schemaVersion === undefined
      ? { schemaVersion: UI_API_SCHEMA_VERSION, ...payload }
      : payload;
  const body = JSON.stringify(stamped, null, 1);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

/* ───────────────────────── 请求可信度（CSRF 防护） ───────────────────────── */

/** 每个 preset 最多保留几份 `.bak-before-ui-*`（轮转上限）。 */
export const BACKUP_KEEP = 5;
/** 备份文件名标记（保持旧命名，旧备份会被同一轮转逻辑收编）。 */
export const BACKUP_MARK = ".bak-before-ui-";

/** ★ C664：staging 后缀。面板只写它，实时 preset 不碰（运行中写它会热重载 → host exit(1)）。 */
export const PENDING_SUFFIX = ".pending";
/** 面板写入 `.pending` 时同目录记录基线摘要（仅哈希，不含正文），应用前用于确认实时文件未被别人替换。 */
export const PENDING_META_SUFFIX = ".meta.json";
export function pendingTextSha256(text) {
  return nodeCrypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}
/** 暂存恢复确认所绑定的版本标识：覆盖所有目标 preset 的实时/暂存/元数据原始内容。 */
function pendingRecoveryVersionForFiles(files) {
  const hash = nodeCrypto.createHash("sha256");
  const unique = [...new Set((Array.isArray(files) ? files : []).map((file) => String(file)))].sort();
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  for (const file of unique) {
    for (const target of [file, `${file}${PENDING_SUFFIX}`, `${file}${PENDING_SUFFIX}${PENDING_META_SUFFIX}`]) {
      hash.update(target, "utf8");
      hash.update("\u0000");
      let data = null;
      try {
        data = nodeFs.readFileSync(target);
      } catch (error) {
        if (!missing(error)) data = Buffer.from(`!ERR:${String(error?.code ?? error?.message ?? "ERR")}`, "utf8");
      }
      if (data === null) {
        hash.update("missing\u0000");
      } else {
        hash.update(String(data.length));
        hash.update("\u0000");
        hash.update(data);
        hash.update("\u0000");
      }
    }
  }
  return hash.digest("hex");
}

/**
 * 统一判断某个 preset 的实时正文与 `.pending` 是否可继续作为编辑基线。
 * 面板读取、saveConfig 与 apply-pending-preset 共用同一口径：
 *   · active：元数据有效、暂存摘要匹配且实时摘要仍等于首次暂存基线 → 使用 pending；
 *   · none/already-same：无暂存或 pending 已与实时逐字相同 → 使用实时；
 *   · legacy/invalid-meta/live-changed：不可继续应用，面板回落到实时正文，并在写盘前要求用户显式确认丢弃旧暂存。
 * @returns {{ok:boolean,text:string|null,liveText:string|null,pendingText:string|null,liveFile:string,pendingPath:string,metaPath:string,meta?:object|null,pendingState?:object,error?:string}}
 */
export function inspectPendingPreset(file, options = {}) {
  const includePending = options.includePending !== false;
  const liveFile = String(file);
  const pendingPath = `${liveFile}${PENDING_SUFFIX}`;
  const metaPath = `${pendingPath}${PENDING_META_SUFFIX}`;
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  const base = { ok: true, liveFile, pendingPath, metaPath };
  let liveText = null;
  try {
    liveText = nodeFs.readFileSync(liveFile, "utf8");
  } catch (error) {
    if (!missing(error)) return { ok: false, error: `无法读取 preset 文件 ${liveFile}：${String(error?.message ?? error)}` };
  }
  if (!includePending) return { ...base, text: liveText, liveText, pendingText: null, meta: null, pendingState: { state: "none", reason: null, canReloadLive: false } };
  let pendingText = null;
  try {
    pendingText = nodeFs.readFileSync(pendingPath, "utf8");
  } catch (error) {
    if (missing(error)) return { ...base, text: liveText, liveText, pendingText: null, meta: null, pendingState: { state: "none", reason: null, canReloadLive: false } };
    return { ok: false, error: `无法读取已有暂存 ${pendingPath}：${String(error?.message ?? error)}` };
  }
  // 与实时完全一致说明上次已实际应用，只是清理暂存前中断；无需应用，也不必阻塞保存。
  if (liveText !== null && pendingText === liveText) {
    return { ...base, text: liveText, liveText, pendingText, meta: null, pendingState: { state: "already-same", reason: "暂存内容已与实时文件逐字相同，无需应用", canReloadLive: false } };
  }
  if (liveText === null) {
    return { ...base, text: null, liveText, pendingText, meta: null, pendingState: { state: "live-missing", reason: "实时 preset 不存在，只有孤立暂存", canReloadLive: false } };
  }
  let metaRaw = null;
  try {
    metaRaw = nodeFs.readFileSync(metaPath, "utf8");
  } catch (error) {
    if (!missing(error)) return { ok: false, error: `无法读取暂存元数据 ${metaPath}：${String(error?.message ?? error)}` };
  }
  if (metaRaw === null) {
    return { ...base, text: liveText, liveText, pendingText, meta: null, pendingState: { state: "legacy", reason: "暂存缺少元数据（旧版本或上次发布未完成）", canReloadLive: true } };
  }
  let meta = null;
  try { meta = JSON.parse(metaRaw); } catch { meta = null; }
  if (
    meta === null ||
    typeof meta !== "object" ||
    meta.version !== 1 ||
    typeof meta.liveSha256 !== "string" ||
    typeof meta.pendingSha256 !== "string" ||
    pendingTextSha256(pendingText) !== meta.pendingSha256
  ) {
    return { ...base, text: liveText, liveText, pendingText, meta, pendingState: { state: "invalid-meta", reason: "暂存正文与元数据摘要不一致或元数据无效", canReloadLive: true } };
  }
  if (pendingTextSha256(liveText) !== meta.liveSha256) {
    return { ...base, text: liveText, liveText, pendingText, meta, pendingState: { state: "live-changed", reason: "实时 preset 已在首次暂存后发生变化，不能再应用旧暂存", canReloadLive: true } };
  }
  return { ...base, text: pendingText, liveText, pendingText, meta, pendingState: { state: "active", reason: null, canReloadLive: false } };
}

/** 旧调用名保留给测试/兼容：只返回生效文本（不可继续的暂存不再遮蔽实时文件）。 */
function readPresetTextOrNull(file) {
  const state = inspectPendingPreset(file);
  if (!state.ok) throw new Error(state.error);
  return state.text;
}

/** 键名以这些词结尾 ⇒ 视为密钥载体（注意 `headroomTokens` 之类复数不会被误判）。 */
const SECRET_KEY_RE = /(key|secret|password|passwd|credential|token)$/i;
/** 值层面的密钥样式（常见 token 前缀 + PEM 私钥头）。 */
const SECRET_VALUE_RE = /(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpsr]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/** 去掉 IPv6 的方括号并转小写，便于比较 Host 与 Origin。 */
function normalizeHostname(value) {
  return String(value ?? "").toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
}

/** 补零到 4 位（IPv6 分组比较用）。 */
const pad16 = (part) => (part === "" ? "0" : part.padStart(4, "0"));

/**
 * 把主机名归一到可比较的形式：大小写不敏感 + IPv6 展开成 8 组定长。
 * `[::1]` 与 `[0:0:0:0:0:0:0:1]` 必须被当成同一台机器，否则 Host/Origin 比对会误判成跨源。
 * （只处理字面量，不做 DNS；内嵌 IPv4 的 `::ffff:1.2.3.4` 形式不展开，够用即可。）
 */
export function canonicalHostname(value) {
  const h = normalizeHostname(value);
  if (!h.includes(":")) return h;
  const [headText, tailText] = h.split("::");
  const head = headText === "" ? [] : headText.split(":");
  if (tailText === undefined) return head.map(pad16).join(":");
  const tail = tailText === "" ? [] : tailText.split(":");
  const zeros = Math.max(0, 8 - head.length - tail.length);
  return [...head, ...new Array(zeros).fill("0"), ...tail].map(pad16).join(":");
}

/** `::1` 的规范形（回环 IPv6）。 */
const LOOPBACK_V6 = canonicalHostname("::1");

/** `host:port` / `[::1]:port` → { hostname, port }；缺端口按 http 的 80 算。非法返回 null。 */
export function parseAuthority(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(trimmed);
  if (m === null) return null;
  const hostname = canonicalHostname(m[1]);
  if (hostname === "") return null;
  const port = m[2] === undefined ? "80" : String(Number(m[2]));
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  return { hostname, port };
}

/**
 * 回环主机名（含 localhost 子域、IPv4 127/8、IPv6 ::1 的各种写法）。
 * 注意：`[::1]`、`[0:0:0:0:0:0:0:1]`、`[::0:1]` 经 {@link canonicalHostname} 都归一到同一串。
 */
export function isLoopbackHostname(hostname) {
  const h = canonicalHostname(hostname);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === LOOPBACK_V6) return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return m !== null && m.slice(1).every((part) => Number(part) <= 255);
}

/** content-type 必须是 application/json（允许带 charset 等参数）。 */
export function isJsonContentType(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return false;
  return /^application\/json\s*(;|$)/i.test(raw.trim());
}

/**
 * 判断一个 POST 是否来自可信调用方。
 *
 * 顺序：Host（防 rebinding）→ Sec-Fetch-Site（浏览器自报跨站直接拒）→ Origin（同源比对）。
 * 返回 `{ ok, status?, reason?, mode }`；`mode` 用于区分「浏览器同源」与「本机无 Origin 调用」。
 *
 * ⚠ **fail closed**（task-34）：服务器绑到 `0.0.0.0` 时**不会**因此放行任何 Host ——
 *   非回环 Host 只有在 `allowedHosts`（`DSH_GOKIFU_ALLOWED_HOSTS`）里显式列过才通过。
 *   否则「绑 0.0.0.0」就等于「任何域名只要解析到本机就能打这个写配置接口」（DNS rebinding）。
 *
 * @param {{headers?: Record<string, unknown>}} req
 * @param {{allowedHosts?: string[], boundAllInterfaces?: boolean}} [options]
 */
export function checkRequestTrust(req, options = {}) {
  const headers = req?.headers ?? {};
  const hostRaw = headers.host;
  const host = parseAuthority(hostRaw);
  if (host === null) return { ok: false, status: 403, reason: "缺少或非法的 Host 头", mode: "bad-host" };

  const allowedHosts = (options.allowedHosts ?? []).map(canonicalHostname);
  const explicitlyAllowed = allowedHosts.includes(host.hostname);
  const loopback = isLoopbackHostname(host.hostname);
  if (!loopback && !explicitlyAllowed) {
    const hint = options.boundAllInterfaces === true
      ? `服务器绑在 0.0.0.0 也不无条件放行：要放行请显式设 DSH_GOKIFU_ALLOWED_HOSTS=${host.hostname}`
      : "需要时设 DSH_GOKIFU_ALLOWED_HOSTS";
    return { ok: false, status: 403, reason: `拒绝非本机 Host：${host.hostname}（防 DNS rebinding；${hint}）`, mode: "untrusted-host" };
  }

  const site = Array.isArray(headers["sec-fetch-site"]) ? headers["sec-fetch-site"][0] : headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    return { ok: false, status: 403, reason: `拒绝跨站请求（sec-fetch-site: ${site}）`, mode: "cross-site" };
  }

  const originRaw = headers.origin;
  if (originRaw === undefined) {
    // 浏览器对 POST 必带 Origin（本机 Chromium 实测见文件头注释）⇒ 走到这里的是本机工具。
    return { ok: true, mode: "local-no-origin" };
  }
  const origin = Array.isArray(originRaw) ? originRaw[0] : originRaw;
  if (typeof origin !== "string" || origin === "" || origin === "null") {
    return { ok: false, status: 403, reason: `拒绝非法 Origin：${String(origin)}`, mode: "bad-origin" };
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return { ok: false, status: 403, reason: `非法 Origin：${origin}`, mode: "bad-origin" };
  }
  const originPort = parsed.port === "" ? (parsed.protocol === "https:" ? "443" : "80") : String(Number(parsed.port));
  const originHost = canonicalHostname(parsed.hostname);
  if (explicitlyAllowed) {
    // 运营者显式放行的主机（DSH_GOKIFU_ALLOWED_HOSTS）：只比主机名 ——
    // 因为这种部署通常是「本机 http 被反代/隧道包成 https」，端口与协议在插件这侧看不到真值。
    if (originHost !== host.hostname) {
      return { ok: false, status: 403, reason: `跨源请求被拒（origin=${origin}，host=${String(hostRaw)}）`, mode: "cross-origin" };
    }
    return { ok: true, mode: "allowlisted-host" };
  }
  // DSH 的 webServer 是纯 node:http（无 TLS），所以默认路径只接受 http 同源。
  if (parsed.protocol !== "http:") {
    return { ok: false, status: 403, reason: `只接受 http 同源调用，收到 ${parsed.protocol}`, mode: "bad-origin" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, status: 403, reason: "Origin 不得带凭据", mode: "bad-origin" };
  }
  if (originHost !== host.hostname || originPort !== host.port) {
    return { ok: false, status: 403, reason: `跨源请求被拒（origin=${origin}，host=${String(hostRaw)}）`, mode: "cross-origin" };
  }
  return { ok: true, mode: "same-origin" };
}

/**
 * 找出一段 YAML 文本里的密钥样式内容。
 * **只返回键名，不回传值** —— 这个结果会进 HTTP 响应，值绝不能外泄。
 *
 * @param {string} text
 * @returns {string[]} 命中的键名（值层面的命中记为 `<value-pattern>`）
 */
export function findSecretLike(text) {
  const hits = [];
  const src = String(text ?? "");
  for (const line of src.split(/\r?\n/)) {
    const m = /^\s*(?:-\s*)?([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (m === null) continue;
    if (!SECRET_KEY_RE.test(m[1])) continue;
    const value = m[2].replace(/\s+#.*$/, "").trim();
    if (value === "" || value === "''" || value === '""' || value === "null" || value === "~") continue;
    hits.push(m[1]);
  }
  if (SECRET_VALUE_RE.test(src)) hits.push("<value-pattern>");
  return hits;
}

/** 列出某 preset 的备份（按时间戳升序）。 */
export function listBackups(presetFile) {
  const dir = nodePath.dirname(presetFile);
  const prefix = `${nodePath.basename(presetFile)}${BACKUP_MARK}`;
  let names;
  try {
    names = nodeFs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.startsWith(prefix)).sort().map((n) => nodePath.join(dir, n));
}

/** 只保留最近 `keep` 份备份，返回被删掉的文件名。 */
export function pruneBackups(presetFile, keep = BACKUP_KEEP) {
  const backups = listBackups(presetFile);
  const removed = [];
  while (backups.length > keep) {
    const file = backups.shift();
    try {
      nodeFs.rmSync(file);
      removed.push(nodePath.basename(file));
    } catch {
      /* 删不掉就留着，下一次再试 */
    }
  }
  return removed;
}

/**
 * 中文键名 —— 错误信息里必须出现用户认得的名字，而不是 `tier2After` 这种配置键。
 * 与 `lib/client.js` 的 `FIELDS[].label` 保持一致（host 侧不能 import 浏览器半，只能各留一份；
 * `test/ui-config.test.mjs` 有一致性断言钉住这两份）。
 */
/**
 * 中文键名 —— 错误信息里必须出现用户认得的名字，而不是 `tier2After` 这种配置键。
 * 与 `lib/client.js` 的 `FIELDS[].label` 保持一致（host 侧不能 import 浏览器半，只能各留一份；
 * `test/ui-config.test.mjs` 有一致性断言钉住这两份）。
 */
export const FIELD_LABELS = Object.freeze(fieldLabels());
function uiFieldLabels() {
  return { ...FIELD_LABELS, [AUTO_ARCHIVE_BACKFILL_CONFIG.key]: AUTO_ARCHIVE_BACKFILL_CONFIG.label };
}
/**
 * 把 preset 里「实际写了什么」翻译成「引擎实际生效什么」。
 *
 * 为什么需要它（WS-UIAUDIT B4）：真实 preset 只有 14 个键，而引擎会给缺失键补默认值
 * （`engine.mjs` 的 `Config` 默认 + `resolveChess()` 兜底）。页面按「文件里有没有」渲染，
 * 就会把生效中的 `hotLedgerReplace: true` 显示成未勾选 —— 页面在撒谎。
 * 这里按引擎的规则算出生效值，并逐键标注来源（preset / default / sanitized / adjusted）。
 *
 * ⚠ 这是 `src/engine.mjs`（`Config` 默认值 + `resolveChess()`）的**镜像**，不是真实调用：
 *    ui.mjs 不能 import engine.mjs（那会拉起 dsh-compaction/llm 等 peer 依赖）。
 *    `test/ui-config.test.mjs` 有一条静态断言逐键比对 `DEFAULTS` 与 engine.mjs 的 schema 默认值，
 *    规则若有变动（例如再出现 4096/2048/8192 那种三处不一致）必须同步这里与那条测试。
 *
 * @param {Record<string, unknown>} presetConfig 从 preset 文本解析出来的原始键值
 * @returns {{effective: Record<string, unknown>, origins: Record<string, string>, unconfiguredKeys: string[]}}
 */
/**
 * 「preset 里写了什么 → 引擎实际生效什么」+ 逐键来源（default / preset / sanitized / adjusted）。
 * ★ A2-4：实现已搬到 R15（`config-schema.describeConfig`）—— 这里只保留导出名与返回形状，
 *   避免页面与引擎各算一套（那正是 `hotLedgerReplace` 显示成未勾选的起因）。
 */
function describeSchemaConfig(presetConfig) {
  return describeConfigFromSchema(presetConfig);
}

export function describeConfig(presetConfig = {}) {
  const described = describeSchemaConfig(presetConfig);
  const key = AUTO_ARCHIVE_BACKFILL_CONFIG.key;
  const raw = presetConfig?.[key];
  const valid = typeof raw === "boolean";
  const unconfiguredKeys = [...described.unconfiguredKeys];
  if (raw === undefined) unconfiguredKeys.push(key);
  unconfiguredKeys.sort();
  return {
    effective: { ...described.effective, [key]: valid ? raw : AUTO_ARCHIVE_BACKFILL_CONFIG.default },
    origins: { ...described.origins, [key]: raw === undefined ? "default" : valid ? "preset" : "sanitized" },
    unconfiguredKeys,
  };
}
/**
 * 校验并规整页面提交的 patch。
 *
 * 两条硬规则（WS-UIAUDIT B5/B6）：
 *   · 数字字段：空串 / 空白 / null **不是 0** —— 直接报错，绝不静默写成 0（`Number("")===0` 的坑）。
 *     非十进制字面量（`0x10`、`1e3`、`true`）也拒。
 *   · 白名单外的键**不静默丢**：这里仍然只是收集到 `skipped`（纯函数好测），
 *     真正「不许静默」由 `saveConfig`（默认 strictKeys）与路由的 400 保证。
 */
/**
 * 校验并规整页面提交的 patch。
 *
 * 两条硬规则（WS-UIAUDIT B5/B6）：
 *   · 数字字段：空串 / 空白 / null **不是 0** —— 直接报错，绝不静默写成 0（`Number("")===0` 的坑）。
 *     非十进制字面量（`0x10`、`1e3`、`true`）也拒。
 *   · 白名单外的键**不静默丢**：收集到 `skipped`（纯函数好测），真正「不许静默」由 `saveConfig`
 *     与路由的 400 保证。
 *
 * ★ A2-4：规则与中文文案已搬到 R15（`config-schema.validatePatch`），这里只保留导出名与返回形状。
 */
function sanitizeSchemaPatch(patch) {
  return validatePatch(patch);
}

export function sanitizePatch(patch) {
  const key = AUTO_ARCHIVE_BACKFILL_CONFIG.key;
  if (!Object.prototype.hasOwnProperty.call(Object(patch), key)) return sanitizeSchemaPatch(patch);
  const rest = { ...(patch ?? {}) };
  const raw = rest[key];
  delete rest[key];
  const result = sanitizeSchemaPatch(rest);
  let value;
  if (typeof raw === "boolean") value = raw;
  else if (raw === "true" || raw === "false") value = raw === "true";
  else throw new Error(`${AUTO_ARCHIVE_BACKFILL_CONFIG.label} 必须是 true / false（收到 ${JSON.stringify(raw)}）`);
  return { patch: { ...result.patch, [key]: value }, skipped: result.skipped };
}
/**
 * 把 patch 写进 preset（带轮转备份；含密钥时不落明文备份）；返回改动清单 + 生效值。
 *
 * `strictKeys`（默认开） = WS-UIAUDIT B6 的修法：白名单外的键**不许静默丢弃**。
 * 抛出的错误对象上挂 `.skipped`，路由据此回 400 并把键名带回给页面 ——
 * 这样「提交了不支持的键」在现有页面（`client.js` 只渲染 `error` 文本）里也一定看得见。
 * 只有显式传 `{strictKeys:false}` 才退回旧行为（保留给离线批处理，仓库内无调用方）。
 */
function resolvePhysicalTarget(target) {
  const full = nodePath.resolve(String(target ?? ""));
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  try {
    return nodeFs.realpathSync(full);
  } catch (error) {
    if (!missing(error)) throw error;
    try {
      return nodePath.join(nodeFs.realpathSync(nodePath.dirname(full)), nodePath.basename(full));
    } catch (parentError) {
      if (!missing(parentError)) throw parentError;
      return full;
    }
  }
}

function physicalTargetIdentity(target) {
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  try {
    const st = nodeFs.statSync(target);
    return `inode:${st.dev}:${st.ino}`;
  } catch (error) {
    if (!missing(error)) throw error;
    return `path:${resolvePhysicalTarget(target)}`;
  }
}

function presetFileTargetPaths(file) {
  const pending = `${file}${PENDING_SUFFIX}`;
  return [file, pending, `${pending}${PENDING_META_SUFFIX}`];
}

function resolvedTargetIds(paths) {
  const wanted = new Set();
  for (const target of paths) {
    const resolved = resolvePhysicalTarget(target);
    wanted.add(physicalTargetIdentity(resolved));
  }
  return wanted;
}

function findSharedProfilePresetOwner(home, profile, targets) {
  const profilesRoot = nodePath.join(home, "profiles");
  let entries = [];
  try {
    entries = nodeFs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw new Error(`无法枚举其它 profile 以确认 preset 目标独立性（${String(error?.message ?? error)}）`);
  }
  const wantedTargets = resolvedTargetIds(targets);
  for (const entry of entries) {
    if (entry.name === profile || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name)) continue;
    let isReadableDir = entry.isDirectory();
    if (!isReadableDir && entry.isSymbolicLink()) {
      // profile 目录别名/符号链接（含 Windows junction）必须纳入隔离检查，不能因 dirent 不是目录就跳过。
      try {
        isReadableDir = nodeFs.statSync(nodePath.join(profilesRoot, entry.name)).isDirectory();
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") isReadableDir = false;
        else throw new Error(`无法解析 profile (${entry.name}) 的目录别名以确认 preset 目标独立性（${String(error?.message ?? error)}）`);
      }
    }
    if (!isReadableDir) continue;
    let detail;
    try {
      detail = findPresetFilesDetailed(home, entry.name, { includePending: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
      throw new Error(`无法扫描 profile (${entry.name}) 以确认 preset 目标独立性（${String(error?.message ?? error)}）`);
    }
    if (!detail.complete || detail.errors.length > 0) {
      throw new Error(`无法完整扫描 profile (${entry.name}) 的 preset 目标（${detail.errors[0] ?? "扫描不完整"}）；不能确认目标独立，已拒绝保存`);
    }
    const otherPresets = detail.files;
    for (const other of otherPresets) {
      const otherIds = resolvedTargetIds(presetFileTargetPaths(other.file));
      for (const id of otherIds) if (wantedTargets.has(id)) return entry.name;
    }
  }
  return null;
}

export function assertProfilePresetTargetsIndependent(home, profile, presets) {
  const seen = [];
  const describe = (file) => {
    const targets = presetFileTargetPaths(file);
    const ids = resolvedTargetIds(targets);
    const owner = findSharedProfilePresetOwner(home, profile, targets);
    if (owner !== null) {
      throw new Error(
        `当前 profile (${profile}) 的 preset 与 profile (${owner}) 共享同一物理文件或暂存目标（可能是符号链接指向同一 checkout）：为避免一次保存改动另一个 profile 的暂存配置，已拒绝保存`,
      );
    }
    for (const prev of seen) {
      for (const id of ids) {
        if (prev.targets.has(id)) {
          throw new Error(`当前 profile (${profile}) 的多个 preset 指向同一物理文件或暂存目标（${file} 与 ${prev.file}）：已拒绝保存以免互相覆盖`);
        }
      }
    }
    seen.push({ file, targets: ids });
  };
  for (const preset of presets) describe(typeof preset === "string" ? preset : preset.file);
}

export function saveConfig(patch, options = {}) {
  const home = options.home ?? resolveHome();
  // 与 apply-pending-preset / 退出钩子共用 home 级锁：发布暂存期间应用脚本不能替换实时 preset，
  // 也避免另一端按旧实时状态覆盖本次刚保存的新暂存。
  const lock = acquireHomePatchLock(nodePath.join(home, "cordis.patch.yml"));
  if (!lock.ok) throw new Error(`无法获取 home patch 锁（${lock.reason}${lock.detail ? `：${lock.detail}` : ""}）；未保存配置`);
  try {
    const lease = typeof lock.verify === "function" ? lock.verify() : { ok: true };
    if (!lease.ok) throw new Error(`home patch 锁校验失败（${lease.reason}${lease.detail ? `：${lease.detail}` : ""}）；未保存配置`);
    return saveConfigUnlocked(patch, options);
  } finally {
    lock.release?.();
  }
}

function saveConfigUnlocked(patch, options = {}) {
  const home = options.home ?? resolveHome();
  const profile = typeof options.profile === "string" && options.profile.trim() !== "" ? options.profile.trim() : "desktop";
  const { patch: clean, skipped } = sanitizePatch(patch);
  if (skipped.length > 0 && options.strictKeys !== false) {
    const error = new Error(`不支持的配置键：${skipped.join("、")}（只有 ${Object.keys(DEFAULTS).length} 个已知键可以通过页面写入，这些键一个都没写）`);
    error.skipped = skipped;
    throw error;
  }
  for (const key of Object.keys(clean)) {
    // ★ T62：`label` 在本文件从未定义。这里要打印的是**键名**（不是值），直接用 `key` 即可。
    if (SECRET_KEY_RE.test(key)) throw new Error(`含密钥的键不允许通过页面写入：${key}`);
  }
  // 第三方接管的授权读的是当前 profile：若用户层 patch 显式写了 foreignPresets，
  // 它会压过 bundle preset；此时不能把保存结果假装成“已修改当前授权”，明确让用户改来源。
  if (Object.prototype.hasOwnProperty.call(clean, "foreignPresets")) {
    const foreignState = readForeignPresetsSpecState(home, profile);
    if (foreignState.error !== null) {
      throw new Error(`无法确认当前 profile (${profile}) 的 foreignPresets 配置来源（${foreignState.error}）；修复读取问题前不会保存该项`);
    }
    if (foreignState.source === "user") {
      const userPatch = nodePath.join(home, "profiles", profile, "cordis.patch.yml");
      throw new Error(`当前 profile (${profile}) 的用户层 patch 显式定义了 foreignPresets（优先级高于 bundle preset）：请直接修改 ${userPatch}`);
    }
  }
  const detail = findPresetFilesDetailed(home, profile);
  if (!detail.complete || detail.errors.length > 0) {
    throw new Error(`无法完整发现当前 profile (${profile}) 的 preset 目标：${detail.errors[0] ?? "扫描不完整"}；拒绝暂存整次保存`);
  }
  const presets = detail.files.filter((p) => typeof p.text === "string" && p.text.includes(ENTRY_ID));
  if (presets.length === 0) throw new Error(`没有找到含 ${ENTRY_ID} 的 preset（先跑 install）`);
  const changed = [];
  const staged = [];
  const pruned = [];
  const discardedPending = [];
  const staleCleanup = [];
  let backup = null;
  let backupSkipped = null;
  let lastConfig = null;
  const allowReloadLive = options.pendingRecovery === "reload-live";
  const recoveryVersion = () => pendingRecoveryVersionForFiles(presets.map((preset) => preset.file));
  const currentRecoveryVersion = recoveryVersion();
  const assertRecoveryVersionAtCommit = () => {
    if (!allowReloadLive) return;
    const latestVersion = recoveryVersion();
    if (latestVersion !== currentRecoveryVersion) {
      const error = new Error("暂存内容在确认后已发生变化：请刷新表单并重新确认后再保存");
      error.code = "pending-recovery-changed";
      error.canReloadLive = true;
      error.pendingRecoveryVersion = latestVersion;
      throw error;
    }
  };
  if (allowReloadLive) {
    const suppliedVersion = typeof options.pendingRecoveryVersion === "string" ? options.pendingRecoveryVersion : "";
    if (suppliedVersion === "" || suppliedVersion !== currentRecoveryVersion) {
      const error = new Error(
        suppliedVersion === ""
          ? "缺少暂存版本确认：请刷新表单后重新确认是否丢弃旧暂存"
          : "暂存内容在确认后已发生变化：请刷新表单并重新确认后再保存",
      );
      error.code = suppliedVersion === "" ? "pending-recovery-version-required" : "pending-recovery-changed";
      error.canReloadLive = true;
      error.pendingRecoveryVersion = currentRecoveryVersion;
      throw error;
    }
  }
  // 先解析并校验**全部**目标（语法、密钥、同值跳过），任何一项失败都在写任何备份/暂存前抛错，
  // 避免被拒绝的保存留下前几个 preset 的 .pending 被之后的 apply 命令应用。
  const plans = [];
  for (const preset of presets) {
    const state = inspectPendingPreset(preset.file);
    if (!state.ok) throw new Error(state.error);
    const pendingPath = state.pendingPath;
    const metaPath = state.metaPath;
    const pstate = state.pendingState?.state ?? "none";
    let editText;
    let liveSha256;
    let backupText;
    if (pstate === "active") {
      editText = state.pendingText;
      liveSha256 = state.meta.liveSha256;
      backupText = state.pendingText;
    } else {
      if (state.liveText === null) throw new Error(`实时 preset 不存在，无法从最新内容保存：${preset.file}`);
      editText = state.liveText;
      liveSha256 = pendingTextSha256(state.liveText);
      backupText = state.liveText;
      if (pstate === "legacy" || pstate === "invalid-meta" || pstate === "live-changed") {
        const label = pstate === "live-changed" ? "实时 preset 已在首次暂存后发生变化" : state.pendingState.reason;
        if (!allowReloadLive) {
          const error = new Error(`已有暂存无法继续应用（${label}）：请确认丢弃旧暂存并从最新实时配置重新加载后再保存；实时 preset 本身不会被覆盖`);
          error.code = `pending-${pstate}`;
          error.canReloadLive = true;
          error.pendingRecoveryVersion = recoveryVersion();
          throw error;
        }
        discardedPending.push(pendingPath);
        staleCleanup.push({ pendingPath, metaPath, file: preset.file });
      }
    }
    const parsed = parseEngineBlock(editText);
    if (parsed === null) {
      const presence = engineBlockPresence(editText);
      if (presence.status === "uncertain") {
        throw new Error(`无法确认 ${preset.file} 的引擎块结构（${presence.reason ?? "存在无法解码的结构键"}）；已中止整批保存，未发布任何暂存`);
      }
      continue;
    }
    if (parsed.configError) {
      throw new Error(`无法安全解析 ${preset.file} 的引擎配置块（${parsed.configError}）；拒绝暂存以免丢失其它字段`);
    }
    const next = { ...parsed.config, ...clean };
    lastConfig = next;
    // 只替换本次编辑的字段行，成员外层字段（如 name 上的 YAML 锚点）、未编辑配置与注释原文保持不变；
    // 无法确认如何保留原文时拒绝暂存，绝不整块重写导致锚点/外部字段丢失。
    const updated = patchEngineBlockConfigRaw(parsed, clean);
    if (!updated.ok) {
      throw new Error(`无法在保留原文的前提下更新 ${preset.file} 的引擎配置：${updated.error}；拒绝暂存以免丢失其它字段`);
    }
    const block = updated.raw;
    // 按原文行范围替换（保留 CRLF/块尾分隔换行）；直接字符串替换找不到 LF 化后的 raw 会静默丢弃修改。
    const text = replaceEngineBlockRaw(editText, parsed, block);
    if (text === null) throw new Error(`无法按原文行范围替换 ${preset.file} 的引擎配置块；拒绝暂存`);
    if (text === editText) continue;
    const secretInSource = findSecretLike(editText);
    const secretInNew = findSecretLike(block).filter((key) => !secretInSource.includes(key));
    if (secretInNew.length > 0) {
      throw new Error(`拒绝写入疑似密钥（${secretInNew.join("、")}）：密钥不得进 preset，也不得进备份`);
    }
    plans.push({ preset, text, pendingPath, metaPath, secretInSource, liveSha256, pendingSha256: pendingTextSha256(text), backupText });
  }
  // 配置/语法全部校验通过后再做跨 profile 物理目标独立性检查（只读，不写盘）；
  // 范围覆盖本次将写入（正文/meta）以及只清理旧暂存（reload 且正文未变）的全部目标，
  // 这样非法配置优先报自己的解析错误，也不会在无新写入计划时误删另一 profile 的暂存。
  const isolationFiles = new Set();
  for (const plan of plans) isolationFiles.add(plan.preset.file);
  for (const item of staleCleanup) isolationFiles.add(item.file);
  if (isolationFiles.size > 0) assertProfilePresetTargetsIndependent(home, profile, [...isolationFiles].map((file) => ({ file })));

  const readSnapshot = (filePath) => {
    try {
      const data = nodeFs.readFileSync(filePath);
      let mode = null;
      try { mode = nodeFs.statSync(filePath).mode & 0o777; } catch { /* 权限读取失败交给默认 */ }
      return { exists: true, data, mode };
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { exists: false, data: null, mode: null };
      throw error;
    }
  };
  const restoreSnapshot = (filePath, snapshot) => {
    if (!snapshot.exists) {
      nodeFs.rmSync(filePath, { force: true });
      return;
    }
    const restoreTmp = `${filePath}.restore-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    nodeFs.writeFileSync(restoreTmp, snapshot.data, { mode: 0o600 });
    if (snapshot.mode !== null && snapshot.mode !== undefined) {
      try { nodeFs.chmodSync(restoreTmp, snapshot.mode); } catch { /* 尽力保留权限 */ }
    }
    nodeFs.renameSync(restoreTmp, filePath);
  };
  const cleanupTemp = (tmp) => { try { nodeFs.rmSync(tmp, { force: true }); } catch { /* 保留原错误 */ } };

  // 先把所有 presets 的正文与元数据都写到临时文件；这一阶段不动任何最终路径。
  const prepared = [];
  try {
    for (let index = 0; index < plans.length; index += 1) {
      const plan = plans[index];
      const stamp = `${process.pid}-${Date.now()}-${index}`;
      const tmpPending = `${plan.pendingPath}.tmp-${stamp}`;
      const tmpMeta = `${plan.metaPath}.tmp-${stamp}`;
      // 先登记再写：正文写成功、meta 写失败时 catch 也能清掉已落盘的临时正文。
      prepared.push({ plan, tmpPending, tmpMeta });
      nodeFs.writeFileSync(tmpPending, plan.text, { encoding: "utf8", mode: 0o600 });
      nodeFs.writeFileSync(tmpMeta, JSON.stringify({ version: 1, liveSha256: plan.liveSha256, pendingSha256: plan.pendingSha256 }), { encoding: "utf8", mode: 0o600 });
    }
  } catch (error) {
    for (const item of prepared) { cleanupTemp(item.tmpPending); cleanupTemp(item.tmpMeta); }
    throw error;
  }

  const published = [];
  const publishMove = (tmp, finalPath) => {
    const snapshot = readSnapshot(finalPath);
    // 暂存可能从实时文件重载未编辑内容：始终以 0600 私有权限发布，绝不因旧暂存是 0644 而放宽。
    try { nodeFs.chmodSync(tmp, 0o600); } catch { /* 临时文件已按 0600 创建 */ }
    nodeFs.renameSync(tmp, finalPath);
    published.push({ path: finalPath, snapshot });
  };
  const rollbackPublished = () => {
    const failures = [];
    for (const item of [...published].reverse()) {
      try { restoreSnapshot(item.path, item.snapshot); } catch (error) { failures.push(String(error?.message ?? error)); }
    }
    return failures;
  };

  // 提交边界复核：规划/临时文件写入期间其他受支持写入者可能替换了待处理暂存；
  // 版本一旦变化，丢弃本次计划并保留新暂存，要求用户重新确认。
  try {
    assertRecoveryVersionAtCommit();
  } catch (error) {
    for (const item of prepared) { cleanupTemp(item.tmpPending); cleanupTemp(item.tmpMeta); }
    throw error;
  }
  // 发布阶段全有或全无：任一 rename 失败都把已替换的正文/元数据恢复到旧版本。
  // 单份暂存也走同一快照回滚，因此 meta rename 失败不会破坏上一份有效暂存。
  try {
    for (const item of prepared) {
      publishMove(item.tmpPending, item.plan.pendingPath);
      publishMove(item.tmpMeta, item.plan.metaPath);
    }
  } catch (error) {
    const failures = rollbackPublished();
    for (const item of prepared) { cleanupTemp(item.tmpPending); cleanupTemp(item.tmpMeta); }
    if (failures.length > 0) error.message = `${error.message}；回滚旧暂存失败：${failures.join("；")}`;
    throw error;
  } finally {
    for (const item of prepared) { cleanupTemp(item.tmpPending); cleanupTemp(item.tmpMeta); }
  }

  // 用户显式确认“丢弃旧暂存并从实时重载”，但本次没有产生新暂存（例如 patch 与实时相同）时，
  // 仍需清掉旧暂存，避免下一次 apply 继续撞上它；清理失败同样按事务回滚语义处理。
  const changedFiles = new Set(plans.map((plan) => plan.preset.file));
  const toClean = staleCleanup.filter((item) => !changedFiles.has(item.file));
  if (toClean.length > 0) {
    // 清理也属于同一发布事务：记录进 published，若后续清理或备份失败，
    // rollbackPublished 会把已删除的旧暂存恢复，同时撤销已发布的新暂存文件。
    try {
      if (plans.length === 0) assertRecoveryVersionAtCommit();
      for (const item of toClean) {
        for (const path of [item.pendingPath, item.metaPath]) {
          const snapshot = readSnapshot(path);
          if (!snapshot.exists) continue;
          nodeFs.rmSync(path, { force: true });
          published.push({ path, snapshot });
        }
      }
    } catch (error) {
      const failures = rollbackPublished();
      if (failures.length > 0) error.message = `${error.message}；回滚旧暂存/本次新暂存失败：${failures.join("；")}`;
      throw error;
    }
  }

  // 备份与轮转必须等全部暂存事务成功后再做；备份内容取“本次编辑前的真实基线”（旧暂存或实时正文），
  // 不能用已经提交的新 .pending 顶替，否则备份里会混入刚保存的改动。
  const backupFailedFiles = new Set();
  try {
    for (const plan of plans) {
      if (plan.secretInSource.length > 0) {
        backupSkipped = {
          file: plan.preset.file,
          keys: [...new Set(plan.secretInSource)],
          reason: "preset 含疑似密钥，已跳过明文备份（旧备份也不会被这份密钥覆盖）",
        };
        continue;
      }
      let sourceMode;
      try {
        sourceMode = nodeFs.statSync(plan.preset.file).mode & 0o777;
      } catch (error) {
        backupSkipped = {
          file: plan.preset.file,
          keys: [],
          reason: `无法读取源 preset 权限，已跳过备份以避免生成更宽权限副本：${String(error?.message ?? error)}`,
        };
        backupFailedFiles.add(plan.preset.file);
        continue;
      }
      const stamp = `${Date.now()}`;
      let candidate = `${plan.preset.file}${BACKUP_MARK}${stamp}`;
      let n = 1;
      while (nodeFs.existsSync(candidate)) {
        n += 1;
        candidate = `${plan.preset.file}${BACKUP_MARK}${stamp}-${n}`;
      }
      published.push({ path: candidate, snapshot: { exists: false, data: null } });
      try {
        nodeFs.writeFileSync(candidate, plan.backupText, { encoding: "utf8", mode: sourceMode });
        nodeFs.chmodSync(candidate, sourceMode);
      } catch (error) {
        try { nodeFs.rmSync(candidate, { force: true }); } catch { /* 清理失败交给后续回滚快照 */ }
        backupSkipped = {
          file: plan.preset.file,
          keys: [],
          reason: `备份权限保持失败，已清理备份并跳过：${String(error?.message ?? error)}`,
        };
        backupFailedFiles.add(plan.preset.file);
        continue;
      }
      backup = candidate;
    }
    for (const plan of plans) {
      if (plan.secretInSource.length === 0 && !backupFailedFiles.has(plan.preset.file)) {
        pruned.push(...pruneBackups(plan.preset.file, options.backupKeep ?? BACKUP_KEEP));
      }
    }
  } catch (error) {
    const failures = rollbackPublished();
    if (failures.length > 0) error.message = `${error.message}；回滚旧暂存/清理新备份失败：${failures.join("；")}`;
    throw error;
  }
  for (const plan of plans) {
    staged.push({ file: plan.preset.file, pending: plan.pendingPath, meta: plan.metaPath });
    changed.push(plan.preset.file);
  }
  const described = describeConfig(lastConfig ?? {});
  return {
    profile,
    changed,
    staged,
    /** ★ C664：页面写入只到 staging ⇒ 本次运行内什么都没生效。 */
    applied: staged.length === 0,
    skipped,
    backup,
    backupSkipped,
    prunedBackups: pruned,
    discardedPending,
    restartRequired: changed.length > 0,
    // 写完之后「引擎会拿到的生效值」（关闭缺口 B4：页面据此显示真实生效值，而不是文件里有没有）
    effectiveConfig: described.effective,
    configOrigins: described.origins,
    unconfiguredKeys: described.unconfiguredKeys,
  };
}

/**
 * 1.17.1：用户层 patch 遮蔽引擎时，自动在**进程退出时**把 preset 行登记到机器级
 * `$DSH_HOME/cordis.patch.yml`（宿主最后应用的一层，profile 层盖不掉它）。
 *
 * 为什么放在退出时：home 层是**启动装配时**读取的，运行中写只会触发热重载（本机事故）；
 * 退出时同步写一个小文件，不改运行中的树。下次启动即接管 —— 用户不需要跑任何命令。
 */
let homePatchHealScheduled = false;
/**
 * 从 preset 文本里读 `foreignPresets`（配置在引擎块的 `config:` 里）。
 *
 * 不解析 YAML：preset 里有 `!!js` 表达式，round-trip 会改写语义。这里按行缩进只读
 * `- id: gokifu-compact` 块中 `config:` 的直接字段，忽略块标量/嵌套内容里的示例；
 * 标量只允许同一行，引号外的行尾注释不算值。抓不到就当关闭。
 */
function parseForeignPresetScalarInfo(rawRest) {
  const raw = String(rawRest ?? "").replace(/^[ \t]+/, "");
  if (raw === "" || raw.startsWith("#")) return { value: "", quoted: false };
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    let value = "";
    let closed = false;
    let i = 1;
    for (; i < raw.length; i += 1) {
      const ch = raw[i];
      if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
        value += "'";
        i += 1;
        continue;
      }
      if (quote === '"' && ch === "\\") {
        if (i + 1 >= raw.length) return null;
        const esc = raw[i + 1];
        const simple = {
          0: "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r",
          e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029",
        };
        if (Object.prototype.hasOwnProperty.call(simple, esc)) {
          value += simple[esc];
          i += 1;
          continue;
        }
        const hexLen = esc === "x" ? 2 : esc === "u" ? 4 : esc === "U" ? 8 : 0;
        if (hexLen > 0) {
          const hex = raw.slice(i + 2, i + 2 + hexLen);
          if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
          const cp = Number.parseInt(hex, 16);
          if (!Number.isFinite(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
          value += String.fromCodePoint(cp);
          i += 1 + hexLen;
          continue;
        }
        if (esc === "\n" || esc === "\r") {
          let j = i + 2;
          if (esc === "\r" && raw[j] === "\n") j += 1;
          while (j < raw.length && (raw[j] === " " || raw[j] === "\t")) j += 1;
          i = j - 1;
          continue;
        }
        // YAML 双引号里未登记的转义不是「去掉反斜杠」：拒绝解析，保留旧覆盖并报配置错误。
        return null;
      }
      if (quote === '"' && (ch === "\n" || ch === "\r")) {
        // YAML 双引号内未转义换行：折叠成空格，并吞掉下一行缩进。
        if (ch === "\r" && raw[i + 1] === "\n") i += 1;
        while (raw[i + 1] === " " || raw[i + 1] === "\t") i += 1;
        value += " ";
        continue;
      }
      if (ch === quote) {
        closed = true;
        break;
      }
      value += ch;
    }
    if (!closed) return null;
    if (!/^[ \t\r\n]*(?:#.*)?$/.test(raw.slice(i + 1))) return null;
    // 引号内空白是 YAML 字符串的一部分，不能 trim（否则 "\tall" 会被误当成全选 all）。
    return { value, quoted: true };
  }
  // 无引号 YAML 标量中只有空白后的 `#` 才是注释；`all#draft` 是完整字符串。
  const hash = raw.search(/[ \t]#/);
  const plainValue = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
  // 未加引号的流映射/流集合不是字符串 ID/开关值：返回 null 走错误路径保留旧覆盖。
  if (plainValue.startsWith("{") || plainValue.startsWith("[")) return null;
  return { value: plainValue, quoted: false };
}

function parseForeignPresetScalar(rawRest) {
  return parseForeignPresetScalarInfo(rawRest)?.value ?? null;
}

/** 解析 flow 集合中的一项标量（支持空数组/空值显式关闭）。 */
function parseForeignPresetValue(rawRest) {
  const flowRaw = stripFlowComments(String(rawRest ?? "")).trim();
  // flow 列表必须在通用标量截断之前处理：多行列表里的行尾 `# 注释` 不能把后续行一并裁掉。
  if (flowRaw.startsWith("[")) {
    if (!flowRaw.endsWith("]")) return null;
    const inner = flowRaw.slice(1, -1).trim();
    if (inner === "") return "";
    const parts = splitFlowTopLevel(inner, ",");
    // 嵌套集合（如 [[all]] / [{all: true}]）不是合法 ID 列表；报配置错误，绝不当成标量清掉旧覆盖。
    if (parts.some((part) => /^[ 	]*[\[{]/.test(part))) return null;
    const parsedParts = parts.map((part) => parseForeignPresetScalar(part));
    if (parsedParts.some((part) => part === null)) return null; // 任一元素解析失败都报配置错误，绝不退化成空列表
    return parsedParts.filter((part) => part !== "").join(",");
  }
  const info = parseForeignPresetScalarInfo(rawRest);
  if (info === null) return null;
  // 带引号的值始终是 YAML 字符串：保留引号内首尾空白与换行折叠结果，`'[all]'` 不是 flow 列表；
  // 裸 all 与带引号的 "all" 仍按明确的全选值返回。
  if (info.quoted) return info.value;
  const value = stripFlowComments(info.value).trim();
  // 块标量（`|` / `>`）无法用单行标量语义表示；不静默当成字面值 "|"。
  if (value.startsWith("|") || value.startsWith(">")) return null;
  if (value === "[]" || value === "null" || value === "~") return "";
  return value;
}

/** 引号外 YAML 注释：只有空白后的 `#` 才开始注释（`all#draft` 保留）；保留换行供多行 flow 继续扫描。 */
function stripFlowComments(text) {
  const src = String(text ?? "");
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote !== null) {
      out += ch;
      if (quote === "'" && ch === "'" && src[i + 1] === "'") { out += src[i + 1]; i += 1; continue; }
      if (quote === '"' && ch === "\\" && i + 1 < src.length) { out += src[i + 1]; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      while (i < src.length && src[i] !== "\n") i += 1;
      if (i < src.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

function splitFlowTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (quote === "'" && ch === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (quote === '"' && ch === "\\" && i + 1 < text.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

function flowCollectionClosed(text) {
  const src = String(text ?? "");
  let depth = 0;
  let quote = null;
  let seenOpen = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote !== null) {
      if (quote === "'" && ch === "'" && src[i + 1] === "'") { i += 1; continue; }
      if (quote === '"' && ch === "\\" && i + 1 < src.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      const nl = src.indexOf("\n", i);
      if (nl < 0) break;
      i = nl; // 只跳过当前行注释，继续扫描多行 flow 集合
      continue;
    }
    if (ch === "[" || ch === "{") { depth += 1; seenOpen = true; }
    else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      if (seenOpen && depth === 0) return true;
    }
  }
  return seenOpen && depth === 0;
}

function parseInlineFlowMap(rawRest) {
  let text = stripFlowComments(String(rawRest ?? "")).trim();
  if (!text.startsWith("{")) return null;
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  text = text.slice(1, end);
  const map = new Map();
  for (const entry of splitFlowTopLevel(text, ",")) {
    let quote = null;
    let depth = 0;
    let colon = -1;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i];
      if (quote !== null) {
        if (quote === "'" && ch === "'" && entry[i + 1] === "'") { i += 1; continue; }
        if (quote === '"' && ch === "\\" && i + 1 < entry.length) { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ":" && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    const keyRaw = entry.slice(0, colon).trim();
    const keyScalar = parseForeignPresetScalar(keyRaw);
    const key = keyScalar === null ? keyRaw.replace(/^["']|["']$/g, "") : keyScalar;
    if (key !== "") map.set(key, entry.slice(colon + 1));
  }
  return map;
}

/** 把 `key: rest` 行按引号外的第一个冒号拆开（只用于直接配置键扫描）。 */
function splitDirectMappingEntry(content) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (quote !== null) {
      if (quote === "'" && ch === "'" && content[i + 1] === "'") { i += 1; continue; }
      if (quote === '"' && ch === "\\" && i + 1 < content.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) {
      const key = parseForeignPresetScalar(content.slice(0, i));
      if (key === null || key === "") return null;
      return { key, rest: content.slice(i + 1) };
    }
  }
  return null;
}

/** 双引号标量是否在当前文本里闭合（正确处理反斜杠转义）。 */
function doubleQuotedClosed(text) {
  let started = false;
  let escaped = false;
  for (const ch of String(text ?? "")) {
    if (!started) {
      if (ch === '"') started = true;
      else if (ch !== " " && ch !== "\t") return true; // 不是双引号标量，交给普通解析
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') return true;
  }
  return false;
}

function sequenceIdValueAtLine(line) {
  const seq = /^[ \t]*-[ \t]+(.*)$/.exec(String(line ?? ""));
  const body = seq === null ? String(line ?? "").replace(/^[ \t]+/, "") : seq[1];
  const entry = splitDirectMappingEntry(body);
  if (entry === null || entry.key !== "id") return null;
  return parseForeignPresetScalar(entry.rest);
}

/** preset 块内真实插件成员（含 group 递归）里的引擎条目；返回 idIndex → 成员范围元数据。 */
function presetEngineMemberEntries(presetLines, offset = 0) {
  const entries = new Map();
  const found = findCompactionPluginMembers(presetLines);
  if (found.uncertain === true) {
    Object.defineProperty(entries, "uncertain", { value: true, enumerable: false });
    return entries;
  }
  if (!found.structured) return entries;
  const tracker = createBlockScalarTracker();
  const kinds = presetLines.map((line) => tracker.skipLineKind(line));
  const leadOf = (line) => (/^[ \t]*/.exec(String(line ?? "")) ?? [""])[0].length;
  for (const member of found.members) {
    if (sequenceIdValueAtLine(presetLines[member.idIndex] ?? "") !== "gokifu-compact") continue;
    let end = presetLines.length;
    for (let j = member.startIndex + 1; j < presetLines.length; j += 1) {
      const line = presetLines[j];
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      const kind = kinds[j];
      if (kind?.blockScalar && kind.propertyLine !== true) continue;
      if (leadOf(line) < member.fieldIndent) { end = j; break; }
    }
    entries.set(offset + member.idIndex, {
      startIndex: offset + member.startIndex,
      idIndex: offset + member.idIndex,
      seqIndent: leadOf(presetLines[member.startIndex] ?? ""),
      fieldIndent: member.fieldIndent,
      endIndex: offset + end,
    });
  }
  return entries;
}

/** 仅按结构位置找出真实顶层引擎条目或 preset 直接引擎成员的条目范围，示例对象不算。 */
function structuralForeignPresetEntries(text, lines, skip) {
  const entries = new Map();
  const source = String(text ?? "").replace(/\r\n/g, "\n");
  // 顶层条目先按真实条目边界切块，再从直接字段读取 id：支持独占短横、name 在 id 前，排除嵌套示例。
  for (const block of splitTopLevelBlocks(source).blocks) {
    if (block.start >= lines.length) continue;
    const parsed = inspectPresetEntryFields(block.lines);
    if (parsed.id === "gokifu-compact") {
      const idField = parsed.fields.find((field) => field.key === "id");
      if (idField === undefined) continue;
      entries.set(block.start + idField.lineIndex, {
        startIndex: block.start,
        idIndex: block.start + idField.lineIndex,
        seqIndent: 0,
        fieldIndent: parsed.keyIndent ?? 0,
        endIndex: Math.min(lines.length, block.end + 1),
      });
      continue;
    }
    if (parsed.id === null || !parsed.id.startsWith("preset-")) continue;
    const blockEntries = presetEngineMemberEntries(block.lines, block.start);
    if (blockEntries.uncertain === true) Object.defineProperty(entries, "uncertain", { value: true, enumerable: false });
    for (const [idIndex, entry] of blockEntries) entries.set(idIndex, entry);
  }
  for (const block of extractPresetBlocks(source)) {
    if (block.indent === 0) continue; // 顶层条目已由 splitTopLevelBlocks 按真实条目边界处理
    const blockStart = Number.isInteger(block.startLine) ? block.startLine : -1;
    if (blockStart < 0 || blockStart >= lines.length) continue;
    const blockEntries = presetEngineMemberEntries(block.lines, blockStart);
    if (blockEntries.uncertain === true) Object.defineProperty(entries, "uncertain", { value: true, enumerable: false });
    for (const [idIndex, entry] of blockEntries) {
      entries.set(idIndex, entry);
    }
  }
  return entries;
}

/** 兼容只给行号集合的内部调用：把行号解析为最小条目范围（无成员结构时）。 */
function entriesFromAllowedIdStarts(lines, allowedIdStarts) {
  const entries = new Map();
  for (const i of allowedIdStarts) {
    const line = lines[i];
    if (typeof line !== "string") continue;
    const seq = /^([ \t]*)-[ \t]+(.*)$/.exec(line);
    let seqIndent = 0;
    let fieldIndent;
    let body;
    if (seq !== null) {
      seqIndent = seq[1].length;
      fieldIndent = seqIndent + ((/^[ \t]*-[ \t]*/.exec(line.slice(seqIndent)) ?? ["- "])[0].length);
      body = seq[2];
    } else {
      const plain = /^([ \t]*)(.*)$/.exec(line);
      fieldIndent = plain[1].length;
      body = plain[2];
    }
    const direct = splitDirectMappingEntry(body);
    if (direct === null || direct.key !== "id" || parseForeignPresetScalar(direct.rest) !== "gokifu-compact") continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() === "" || next.trim().startsWith("#")) continue;
      const lead = (/^[ \t]*/.exec(next) ?? [""])[0].length;
      if (lead < fieldIndent) { end = j; break; }
    }
    entries.set(i, { startIndex: i, idIndex: i, seqIndent, fieldIndent, endIndex: end });
  }
  return entries;
}

/** 从任一 patch/preset 文本抓引擎 `config:` 直接配置的 `foreignPresets`（含引号 ID / 内联 config / 显式关闭）。 */
function matchForeignPresetsSpecDetailed(text, options = {}) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const scalars = createBlockScalarTracker();
  const scalarKinds = lines.map((line) => scalars.skipLineKind(line));
  const skip = scalarKinds.map((kind) => kind.skip === true);
  const allowedEntries = options.allowedEntries instanceof Map
    ? options.allowedEntries
    : options.allowedIdStarts instanceof Set
      ? entriesFromAllowedIdStarts(lines, options.allowedIdStarts)
      : structuralForeignPresetEntries(text, lines, skip);
  if (allowedEntries.uncertain === true) {
    return { found: true, value: null, error: "引擎成员结构键无法确认，无法安全读取 config.foreignPresets" };
  }
  for (const [i, entry] of allowedEntries) {
    if (skip[i]) continue;
    const blockIndent = entry.seqIndent ?? 0;
    let directIndent = entry.fieldIndent ?? null;
    let configIndex = -1;
    let configInlineRest = null;
    for (let j = entry.startIndex; j < entry.endIndex; j += 1) {
      // 块标量正文不是成员字段；头/属性行保留，`config: |` 要进入既不支持的错误路径。
      const kind = scalarKinds[j];
      if (kind?.blockScalar && kind.propertyLine !== true) continue;
      const inner = lines[j];
      if (inner.trim() === "") continue;
      if (j === entry.startIndex) {
        const first = /^[ \t]*-[ \t]*(.*)$/.exec(inner);
        if (first === null) continue;
        const direct = splitDirectMappingEntry(first[1]);
        if (direct !== null && direct.key === "config") {
          configIndex = j;
          configInlineRest = direct.rest.trim();
          break;
        }
        continue;
      }
      const innerLead = inner.match(/^[ \t]*/)[0].length;
      const innerContent = inner.slice(innerLead);
      if (innerContent.startsWith("#")) continue;
      if (innerLead <= blockIndent) break;
      if (directIndent === null) directIndent = innerLead;
      if (innerLead === directIndent) {
        const direct = splitDirectMappingEntry(innerContent);
        if (direct !== null && direct.key === "config") {
          configIndex = j;
          configInlineRest = direct.rest.trim();
          break;
        }
      }
    }
    if (configIndex < 0) continue;
    const configIndent = /^[ \t]*/.exec(lines[configIndex])[0].length;
    if (configInlineRest !== null && configInlineRest.startsWith("{") && !configInlineRest.startsWith("#")) {
      let inlineText = configInlineRest;
      if (!flowCollectionClosed(inlineText)) {
        let j = configIndex + 1;
        while (j < entry.endIndex && !flowCollectionClosed(inlineText)) {
          const next = lines[j];
          if (next.trim() === "") { inlineText += "\n"; j += 1; continue; }
          const nextLead = next.match(/^[ \t]*/)[0].length;
          if (nextLead <= configIndent && !/^[\]}](?:[ \t]*(?:#.*)?)?$/.test(next.trim())) break;
          inlineText += "\n" + next;
          j += 1;
        }
        if (!flowCollectionClosed(inlineText)) {
          return { found: true, value: null, error: "内联 config 映射未闭合，无法读取 config.foreignPresets" };
        }
      }
      const map = parseInlineFlowMap(inlineText);
      if (map === null) return { found: true, value: null, error: "无法解析内联 config 映射" };
      if (!map.has("foreignPresets")) continue;
      const value = parseForeignPresetValue(map.get("foreignPresets"));
      if (value === null) return { found: true, value: null, error: "无法解析内联 config.foreignPresets 标量" };
      return { found: true, value, error: null };
    }
    if (configInlineRest !== null && configInlineRest !== "" && !configInlineRest.startsWith("#")) {
      // config 不是块映射也不是可识别的 flow map：不静默当作未配置。
      return { found: true, value: null, error: "config 写法无法识别（既不是块映射也不是内联映射）" };
    }
    let fieldIndent = null;
    for (let k = configIndex + 1; k < entry.endIndex; k += 1) {
      const inner = lines[k];
      if (inner.trim() === "") continue;
      const innerLead = inner.match(/^[ \t]*/)[0].length;
      const innerContent = inner.slice(innerLead);
      if (innerContent.startsWith("#")) continue;
      if (innerLead <= configIndent) break;
      if (fieldIndent === null) fieldIndent = innerLead;
      if (innerLead !== fieldIndent) continue; // 嵌套 map / 块标量正文里的同名字样不算直接配置
      const direct = splitDirectMappingEntry(innerContent);
      if (direct === null || direct.key !== "foreignPresets") continue;
      let fieldRest = direct.rest;
      let consumedNextLines = false;
      const inlineFieldRest = fieldRest.trim();
      if (inlineFieldRest === "" || inlineFieldRest.startsWith("#")) {
        // 下一行缩进标量（如 `foreignPresets:\n  all`）：只收集比字段更深缩进、且不是兄弟键/列表项的行。
        const continued = [];
        for (let j = k + 1; j < entry.endIndex; j += 1) {
          const next = lines[j];
          if (next.trim() === "") continue;
          const nextLead = next.match(/^[ \t]*/)[0].length;
          const nextContent = next.slice(nextLead);
          if (nextContent.startsWith("#")) continue;
          if (nextLead <= fieldIndent) break;
          continued.push(nextContent);
        }
        if (continued.length > 0) {
          const first = continued[0].trim();
          if (/^[-?]/.test(first) && !/^-?[0-9]/.test(first)) {
            return { found: true, value: null, error: "无法解析 config.foreignPresets 标量（块序列/映射写法）" };
          }
          if (first.startsWith("|") || first.startsWith(">")) {
            return { found: true, value: null, error: "无法解析 config.foreignPresets 标量（块标量不支持）" };
          }
          if (first.startsWith("[") || first.startsWith("{") || first.startsWith('"') || first.startsWith("'")) {
            fieldRest = continued.join("\n");
          } else {
            fieldRest = continued.map((line) => line.trim()).join(" ");
          }
          consumedNextLines = true;
        }
      }
      // 同一行已有普通标量文本，后面的更深缩进行是 YAML 折行续行（例如 `preset-hub,\n  preset-ops`）：
      // 必须完整收集；遇到有歧义的结构/注释后无法确认值时返回解析错误，保留旧覆盖而不截断。
      if (!consumedNextLines && inlineFieldRest !== "" && !inlineFieldRest.startsWith("#")
          && !/^[\[{'"]/.test(inlineFieldRest) && !/^[|>]/.test(inlineFieldRest)) {
        const continued = [];
        let ambiguous = false;
        const inlineHasComment = /[ \t]#/.test(inlineFieldRest);
        for (let j = k + 1; j < entry.endIndex; j += 1) {
          const next = lines[j];
          if (next.trim() === "") continue;
          const nextLead = next.match(/^[ \t]*/)[0].length;
          const nextContent = next.slice(nextLead);
          if (nextContent.startsWith("#")) continue;
          if (nextLead <= fieldIndent) break;
          const trimmedNext = nextContent.trim();
          if (/^[-?](?:\s|$)/.test(trimmedNext) || /^[|>]/.test(trimmedNext) || /^[\[\]{}]/.test(trimmedNext)
              || /^[A-Za-z0-9_.-]+\s*:(?:\s|$)/.test(trimmedNext)) {
            ambiguous = true;
            break;
          }
          continued.push(trimmedNext);
        }
        if (ambiguous || (inlineHasComment && continued.length > 0)) {
          return { found: true, value: null, error: "无法解析 config.foreignPresets 标量（续行存在歧义）" };
        }
        if (continued.length > 0) {
          fieldRest = [inlineFieldRest, ...continued].join(" ");
          consumedNextLines = true;
        }
      }
      const trimmedFieldRest = fieldRest.trim();
      // YAML 双引号标量允许跨行：只要还没闭合，就把更深缩进的续行原样并入（保留换行，
      // 由 parseForeignPresetScalarInfo 处理反斜杠续行或普通换行折叠）。
      if (!consumedNextLines && (trimmedFieldRest.startsWith("[") || trimmedFieldRest.startsWith("{")) && !flowCollectionClosed(fieldRest)) {
        let j = k + 1;
        while (j < entry.endIndex && !flowCollectionClosed(fieldRest)) {
          const next = lines[j];
          if (next.trim() === "") {
            fieldRest += "\n";
            j += 1;
            continue;
          }
          const nextLead = next.match(/^[ \t]*/)[0].length;
          if (nextLead <= fieldIndent && !/^[\]}](?:[ \t]*(?:#.*)?)?$/.test(next.trim())) break;
          fieldRest += "\n" + next;
          j += 1;
        }
        if (!flowCollectionClosed(fieldRest)) {
          return { found: true, value: null, error: "无法解析 config.foreignPresets 列表（flow 集合未闭合）" };
        }
      }
      if (!consumedNextLines && /^[ \t]*"/.test(fieldRest) && !doubleQuotedClosed(fieldRest)) {
        let j = k + 1;
        while (j < entry.endIndex && !doubleQuotedClosed(fieldRest)) {
          const next = lines[j];
          if (next.trim() === "") {
            fieldRest += "\n";
            j += 1;
            continue;
          }
          const nextLead = next.match(/^[ \t]*/)[0].length;
          if (nextLead <= fieldIndent && !/^[\]}](?:[ \t]*(?:#.*)?)?$/.test(next.trim())) break;
          fieldRest += "\n" + next;
          j += 1;
        }
        if (!doubleQuotedClosed(fieldRest)) {
          return { found: true, value: null, error: "无法解析 config.foreignPresets 标量（双引号未闭合）" };
        }
      }
      const value = parseForeignPresetValue(fieldRest);
      if (value === null) return { found: true, value: null, error: "无法解析 config.foreignPresets 标量" };
      return { found: true, value, error: null };
    }
  }
  return { found: false, value: null, error: null };
}

function matchForeignPresetsSpec(text) {
  const detail = matchForeignPresetsSpecDetailed(text);
  return detail.found && detail.error === null ? detail.value : null;
}

function readUserForeignPresetsState(home, profile = "desktop") {
  // 用户层 patch 优先：手写配置最常落在这里（doctor 的「用户层 patch 遮蔽」说的就是它）。
  // 命中就不再看 preset；读取失败（非 ENOENT）必须保留错误，不能当“用户没配置”。
  const userPatch = nodePath.join(home, "profiles", profile, "cordis.patch.yml");
  try {
    const text = nodeFs.readFileSync(userPatch, "utf8");
    const hit = matchForeignPresetsSpecDetailed(text);
    if (hit.found) {
      if (hit.error !== null) {
        return { value: "", source: "user", file: userPatch, error: `用户层 patch 的 foreignPresets 写法无法识别：${hit.error}` };
      }
      return { value: hit.value, source: "user", file: userPatch, error: null };
    }
    return null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return {
      value: "",
      source: "default",
      file: null,
      error: `无法读取用户层 patch ${userPatch}：${String(error?.message ?? error)}`,
    };
  }
}

/** 收集一份 patch/bundle 文本里按顺序出现的 foreignPresets 声明（含同预设后置覆盖的重置声明）。 */
function collectForeignPresetDeclarations(text) {
  const source = String(text ?? "").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const declarations = [];
  const topBlocks = splitTopLevelBlocks(source).blocks;
  // ① 顶层直接引擎条目（`- id: gokifu-compact` / 独占短横 / name 在 id 前）。
  for (const block of topBlocks) {
    const parsed = inspectPresetEntryFields(block.lines);
    if (parsed.id !== "gokifu-compact") continue;
    const blockText = block.lines.join("\n");
    const hit = matchForeignPresetsSpecDetailed(blockText);
    if (hit.found) declarations.push({ index: block.start, key: "gokifu-compact", hit });
    else if (parsed.fields.some((field) => field.key === "config")) {
      declarations.push({ index: block.start, key: "gokifu-compact", reset: true });
    }
  }
  // ② 顶层 preset-* 块（同样按真实顶层条目边界定位）。
  for (const block of topBlocks) {
    const parsed = inspectPresetEntryFields(block.lines);
    if (parsed.id === null || !parsed.id.startsWith("preset-")) continue;
    const blockText = block.lines.join("\n");
    const allowedEntries = presetEngineMemberEntries(block.lines, 0);
    const hit = matchForeignPresetsSpecDetailed(blockText, { allowedEntries });
    if (hit.found) {
      declarations.push({ index: block.start, key: parsed.id, hit });
    } else if (parsed.fields.some((field) => field.key === "config")) {
      declarations.push({ index: block.start, key: parsed.id, reset: true });
    }
  }
  // ③ 顶层 insert 直接子项（缩进 > 0）。
  for (const block of extractPresetBlocks(source)) {
    if (block.indent === 0) continue;
    const index = Number.isInteger(block.startLine) ? block.startLine : lines.length;
    const allowedEntries = presetEngineMemberEntries(block.lines, 0);
    const hit = matchForeignPresetsSpecDetailed(block.text, { allowedEntries });
    if (hit.found) {
      declarations.push({ index, key: block.id, hit });
    } else if (block.inserted === true || hasDirectConfigField(block.text, block.indent, block.keyIndent)) {
      declarations.push({ index, key: block.id, reset: true });
    }
  }
  declarations.sort((a, b) => a.index - b.index);
  return declarations;
}

/** 按 bundle patch 文件顺序计算最终生效的 foreignPresets（同一 preset ID 后置声明胜出）。 */
function resolvePresetFilesForeignState(presetFiles, extraError = null) {
  const states = new Map();
  const order = [];
  for (const file of Array.isArray(presetFiles) ? presetFiles : []) {
    if (file === null || typeof file !== "object" || typeof file.text !== "string") continue;
    const declarations = collectForeignPresetDeclarations(file.text);
    for (const decl of declarations) {
      if (decl.reset === true) {
        if (!states.has(decl.key)) continue; // 没有更早声明时，默认关闭不抢先压过其它 preset 的显式配置
        states.set(decl.key, { value: "", error: null, file: file.file ?? null });
        continue;
      }
      if (!states.has(decl.key)) order.push(decl.key);
      states.set(decl.key, { value: decl.hit.value ?? "", error: decl.hit.error ?? null, file: file.file ?? null });
    }
  }
  if (order.length === 0) return null;
  const state = states.get(order[0]);
  if (state.error !== null) {
    const own = `bundle preset 的 foreignPresets 写法无法识别：${state.error}`;
    return {
      value: "",
      source: "preset",
      file: state.file,
      error: extraError !== null ? `${extraError}；${own}` : own,
    };
  }
  return { value: state.value, source: "preset", file: state.file, error: extraError };
}

function readForeignPresetsSpecState(home, profile = "desktop", options = {}) {
  // ① 用户层 patch 优先；② 用户层没写才用活动 bundle 清单发现 preset（安装器 / make-preset 生成的那份）。
  // 不读机器级 `$DSH_HOME/cordis.patch.yml`：那是本插件自己写的产物（覆盖行从别人的 preset 抄来）。
  const userState = options?.userState === undefined ? readUserForeignPresetsState(home, profile) : options.userState;
  if (userState !== null) return userState;
  try {
    const includePending = options?.includePending !== false;
    if (options?.presetScan !== undefined) {
      const scan = options.presetScan;
      if (scan?.complete === false) {
        return {
          value: "",
          source: "default",
          file: null,
          error: `无法读取 bundle preset：${scan.errors?.[0] ?? "未知读取错误"}`,
        };
      }
      const presetFiles = Array.isArray(scan?.files) ? scan.files : [];
      const resolved = resolvePresetFilesForeignState(presetFiles, null);
      return resolved ?? { value: "", source: "default", file: null, error: null };
    }
    let presetFiles;
    if (Array.isArray(options?.presetFiles)) {
      presetFiles = options.presetFiles;
    } else {
      const profileDir = nodePath.join(home, "profiles", profile);
      let manifest = options?.manifest;
      if (manifest === undefined) manifest = readProfileBundlesState(profileDir);
      let manifestError = null;
      if (!manifest.ok && manifest.missing !== true) {
        manifestError = `无法读取当前 profile 的活动 bundle 清单：${manifest.reason}`;
      }
      const detailed = findPresetFilesDetailed(home, profile, {
        includePending,
        allActivePatches: true,
        manifestChecked: true,
        bundles: manifest.ok ? manifest.bundles : [],
      });
      const detailError = !detailed.complete ? `无法读取 bundle preset：${detailed.errors[0] ?? "未知读取错误"}` : null;
      if (detailError !== null && manifestError === null) {
        return { value: "", source: "default", file: null, error: detailError };
      }
      presetFiles = detailed.files;
      if (manifestError !== null) {
        // 清单错误与详细发现错误都要保留，不能后续错误覆盖前者。
        const combinedError = detailError === null ? manifestError : `${manifestError}；${detailError}`;
        const resolved = resolvePresetFilesForeignState(presetFiles, combinedError);
        if (resolved !== null) return resolved;
        return {
          value: "",
          source: "default",
          file: null,
          error: combinedError,
        };
      }
    }
    const resolved = resolvePresetFilesForeignState(presetFiles, null);
    if (resolved !== null) return resolved;
  } catch (error) {
    return { value: "", source: "default", file: null, error: `无法读取 bundle preset：${String(error?.message ?? error)}` };
  }
  return { value: "", source: "default", file: null, error: null };
}

export function readForeignPresetsSpecInfo(home, profile = "desktop", options = {}) {
  const state = readForeignPresetsSpecState(home, profile, options);
  return { value: state.value, source: state.source, file: state.file, error: state.error ?? null };
}

export function readForeignPresetsSpec(home, profile = "desktop") {
  return readForeignPresetsSpecState(home, profile).value;
}

/**
 * 按配置算出「第三方 preset 覆盖行」（已换好引擎、已提升为顶层行）。
 * 扫描只在开关非空时发生 —— 默认路径零 IO 增量。
 * 任何来源读取失败/清单损坏/扫描不完整都返回 planningError，让调用方保留磁盘已有覆盖而不是当成关闭。
 */
export function planForeignRows(home, profile = "desktop", options = {}) {
  const includePending = options?.includePending !== false;
  const closed = { spec: "", rows: [], unknown: [], ambiguous: [], skipped: [] };
  // 用户层明确关闭优先于清单读取：即使 bundle 清单暂时坏了也允许清掉旧覆盖。
  const userState = readUserForeignPresetsState(home, profile);
  if (userState !== null && userState.error !== undefined && userState.error !== null) {
    return { ...closed, planningError: `${userState.error}；保留已有覆盖不变` };
  }
  if (userState !== null && userState.source === "user" && userState.value === "") {
    return { ...closed, spec: userState.value };
  }
  const profileDir = nodePath.join(home, "profiles", profile);
  // 活动清单只读一次，同一份已验证结果传给配置发现与候选扫描，避免两次读取之间被替换。
  const manifest = readProfileBundlesState(profileDir);
  if (!manifest.ok) {
    // 清单坏了也要尽量带出只读诊断值（旧式 preset 发现仍可读），但必须报 planningError 保留旧覆盖。
    const diagnostic = readForeignPresetsSpecState(home, profile, { includePending, userState, manifest });
    return {
      ...closed,
      spec: diagnostic.value ?? "",
      planningError: `无法读取当前 profile 的活动 bundle 清单（${manifest.reason}）；保留已有覆盖不变`,
    };
  }
  const info = readForeignPresetsSpecState(home, profile, { includePending, userState, manifest });
  const spec = info.value;
  const closedWithSpec = { spec, rows: [], unknown: [], ambiguous: [], skipped: [] };
  if (info.error !== null) {
    return { ...closedWithSpec, planningError: `${info.error}；保留已有覆盖不变` };
  }
  if (spec === "") return closedWithSpec;
  const scan = scanForeignPresetSourcesDetailed(profileDir, { activeBundles: manifest.bundles });
  if (!scan.complete) {
    const why = scan.errors[0] ?? "未知读取错误";
    return {
      ...closedWithSpec,
      planningError: `无法完整读取活动 bundle 的 preset 覆盖来源（${why}）；保留已有覆盖不变`,
    };
  }
  const { selected, unknown, ambiguous } = selectForeignPresets(spec, scan.sources);
  const built = buildOverrideRows(selected);
  // 机器级 patch 按 id 全 profile 生效：若其它 profile 的用户层定义同名自定义 preset，
  // 把本 profile 的第三方覆盖写进 home 层会整项替换对方配置。拒绝该 ID（双方都关闭时由归属
  // profile 退出重算清掉旧行；任何持有者退出都会过滤冲突行）。
  const rows = [];
  const skipped = [...built.skipped];
  for (const row of built.rows) {
    let others;
    try {
      others = otherProfilesDefiningPresetUnderHome(home, profile, row.id);
    } catch (error) {
      return {
        ...closedWithSpec,
        planningError: `无法确认其它 profile 是否加载了同名预设（${String(error?.message ?? error)}）；保留已有覆盖不变`,
      };
    }
    if (others.length > 0) {
      skipped.push({ id: row.id, reason: `其它 profile 定义了同名预设（${others.join(", ")}），不生成跨 profile 覆盖` });
      continue;
    }
    rows.push(row);
  }
  return { spec, rows, unknown, ambiguous, skipped };
}

export function scheduleHomePatchHeal(ctx) {
  if (homePatchHealScheduled) return;
  homePatchHealScheduled = true;
  if (String(process.env.DSH_GOKIFU_NO_HEAL ?? "") === "1") return;
  if (isTestRuntime()) return;
  const home = resolveHome();
  const profile = resolveProfileName(process.env.DSH_PROFILE ?? "");
  // 启动时先算一次：需要的话在日志里说清「下次启动生效」，其余情况完全安静。
  let pending = false;
  /** 第三方 preset 覆盖行（exit 钩子里还要用，必须在这里声明）。 */
  let foreignRows = [];
  try {
    const profilePatch = nodePath.join(home, "profiles", profile, "cordis.patch.yml");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    const profileText = nodeFs.existsSync(profilePatch) ? nodeFs.readFileSync(profilePatch, "utf8") : "";
    const homeText = nodeFs.existsSync(homePatch) ? nodeFs.readFileSync(homePatch, "utf8") : "";
    const foreign = planForeignRows(home, profile, { includePending: false });
    foreignRows = foreign.rows;
    const plan = planHomePatch(profileText, homeText, {
      foreignRows,
      profile,
      preserveForeign: typeof foreign.planningError === "string" && foreign.planningError !== "",
      profileExists: (name) => profileExistsUnderHome(home, name),
    });
    pending = plan.needed;
    if (foreign.planningError) {
      ctx?.logger?.warn?.(`[gokifu-compact] ${foreign.planningError}`);
    }
    if (plan.foreignConflict) {
      const conflictIds = Array.isArray(plan.conflictingIds) && plan.conflictingIds.length > 0 ? `（同 ID：${plan.conflictingIds.join(", ")}）` : "";
      ctx?.logger?.warn?.(`[gokifu-compact] 机器级第三方覆盖归属 profile=${plan.foreignConflict}${conflictIds}，当前 profile=${profile} 不会覆盖/清除；共享 DSH_HOME 下请只在归属 profile 管理该开关`);
    }
    if (pending) {
      const ids = Array.isArray(plan.ids) ? plan.ids : [];
      ctx?.logger?.info?.(
        ids.length > 0
          ? `[gokifu-compact] 待写入机器级 patch（${ids.join(", ")}）；退出后写入，下次启动生效`
          : "[gokifu-compact] 待清理机器级托管段；退出后清理，下次启动生效"
      );
    }
    if (foreign.spec !== "" && !foreign.planningError) {
      const parts = [`配置 foreignPresets=${foreign.spec}`, `接管 ${foreign.rows.length} 个第三方 preset`];
      if (foreign.unknown.length > 0) parts.push(`找不到 ${foreign.unknown.join(", ")}`);
      if (foreign.ambiguous.length > 0) parts.push(`同 ID 多来源无法消歧 ${foreign.ambiguous.join(", ")}`);
      if (foreign.skipped.length > 0) parts.push(`跳过 ${foreign.skipped.map((s) => s.id).join(", ")}`);
      ctx?.logger?.info?.(`[gokifu-compact] ${parts.join(" · ")}`);
    }
  } catch {
    pending = false;
  }
  process.once("exit", () => {
    // 宿主/其它插件可能已经带着非零退出码退出；这里只负责把未失败状态标成部分失败，
    // 绝不把已有的具体非零码（如 2）覆盖成 1。
    const priorExitCode = process.exitCode;
    const keepPriorFailure = typeof priorExitCode === "number" && priorExitCode !== 0;
    // 运行期用户可能改过 `foreignPresets`：退出写盘前在锁内按**当前**配置重算覆盖行，
    // 既让新值当次退出就生效，也保证关掉开关后能及时把旧托管段清干净；
    // 清单读取失败时保留磁盘上的已有覆盖，并明确报告未更新原因。
    const resolveExitForeign = () => {
      // 退出规划只认实时 bundle 文件；面板保存的 .pending 尚未应用，不能提前拿来生成机器级覆盖。
      const current = planForeignRows(home, profile, { includePending: false });
      if (current.planningError) return { rows: [], preserveForeign: true, error: current.planningError };
      return { rows: current.rows };
    };
    let result;
    try {
      result = healHomePatch({ home, profile, resolveForeignRows: resolveExitForeign });
    } catch (error) {
      result = { wrote: false, reason: String(error?.message ?? error) };
    }
    try {
      if (result.foreignRequestSkipped || result.selfRequestSkipped || result.reason === "self-conflict") {
        if (!keepPriorFailure) process.exitCode = 1;
        if (result.foreignRequestSkipped) process.stderr.write(`[gokifu-compact] 部分失败：${result.wrote ? "机器级托管段已更新，" : ""}第三方覆盖请求未应用：${result.foreignNotice ?? (result.foreignConflict ? `归属 profile=${result.foreignConflict} 与当前 profile=${profile} 不一致` : "请求未写入最终托管行")}\n`);
        if (result.selfRequestSkipped || result.reason === "self-conflict") process.stderr.write(`[gokifu-compact] 部分失败：${result.selfNotice ?? result.detail ?? "自愈登记请求未写入"}\n`);
        if (result.wrote) {
          const writtenIds = Array.isArray(result.ids) ? result.ids : [];
          if (writtenIds.length > 0) process.stderr.write(`[gokifu-compact] 已登记 ${writtenIds.join(", ")} 到 ${result.path}（下次启动接管压缩引擎）\n`);
        }
      } else if (result.wrote) {
        const writtenIds = Array.isArray(result.ids) ? result.ids : [];
        if (writtenIds.length > 0) {
          process.stderr.write(`[gokifu-compact] 已登记 ${writtenIds.join(", ")} 到 ${result.path}（下次启动接管压缩引擎）\n`);
        } else {
          process.stderr.write(`[gokifu-compact] 已清理 ${result.path} 中的机器级托管段（不再接管相应压缩引擎）\n`);
        }
      } else if (result.reason !== "nothing-to-do" && result.reason !== "no-home") {
        process.stderr.write(`[gokifu-compact] 机器级第三方覆盖未更新（原因：${result.reason}${result.detail ? `：${result.detail}` : ""}）；可关闭 DSH 后重试
`);
      }
      if (result.warning) {
        process.stderr.write(`[gokifu-compact] 本次保留了磁盘上的既有第三方覆盖：${result.warning}
`);
      }
    } catch {
      /* 退出钩子里绝不再抛 */
    }
  });
}

/**
 * ★ C372：**路由自愈**。真机事故：插件在 GUI 进程里被热重载/卸载后，
 * `/gokifu/api` 变成 404/405，而没有任何东西会把它装回去。
 * 这里把注册包成**幂等**的 `ensureUiRoute`：已注册就直接返回；
 * 卸载（dispose）后重置标志 ⇒ 下一次探测能重新装上。
 */
let uiRouteRegistered = false;

export function ensureUiRoute(ctx) {
  if (uiRouteRegistered) return false;
  if (!ctx?.webServer || typeof ctx.webServer.register !== "function") return false;
  apply(ctx);
  return true;
}

/**
 * ★ C380：**apply 不允许「半死」**。真机事故：插件在 GUI 进程里初始化失败后，
 * `/gokifu/api` 变成 404/405 —— **面板连「我为什么坏了」都说不出来**。
 * 现在：初始化抛错时，先装一条**兜底路由**，让面板回 500 + 错误摘要（人一看就知道）。
 */
export function apply(ctx) {
  try {
    return applyInner(ctx);
  } catch (error) {
    try {
      registerFallbackRoute(ctx, error);
    } catch {
      /* 兜底都装不上，只能任它去 */
    }
    throw error;
  }
}

/**
 * ★ C380：初始化失败时的兜底路由。纯注册动作，不依赖初始化的任何状态。
 * @param {object} ctx
 * @param {unknown} error
 */
export function registerFallbackRoute(ctx, error) {
  if (!ctx?.webServer || typeof ctx.webServer.register !== "function") return false;
  const detail = String(error?.message ?? error ?? "").slice(0, 300);
  const route = {
    kind: "prefix",
    path: "/gokifu/api",
    handler: async (req, res) => {
      const body = JSON.stringify({ ok: false, error: "面板初始化失败", detail }, null, 2);
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(body);
    },
  };
  ctx.effect(() => ctx.webServer.register(route), "gokifu-ui(兜底): /gokifu/api");
  return true;
}

function applyInner(ctx) {
  scheduleHomePatchHeal(ctx);
  // 绑定 0.0.0.0 = 本机之外也能访问。**这不构成放行理由**（task-34）：
  // 非回环 Host 仍然必须出现在 DSH_GOKIFU_ALLOWED_HOSTS 里，否则一律按不可信拒绝（fail closed）。
  // 这里的 boundAllInterfaces 只用于把 403 的文案写得更可操作。
  let boundAllInterfaces = false;
  try {
    boundAllInterfaces = String(ctx?.webServer?.host ?? "") === "0.0.0.0";
  } catch {
    boundAllInterfaces = false;
  }
  const allowedHosts = String(process.env.DSH_GOKIFU_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // ★ U1：`inject: ["webServer","llm"]` ⇒ 真实宿主里 ctx.llm 一定在；
  //   但 test/ui*.test.mjs 的假 ctx 只有 webServer，所以这里必须容忍 undefined。
  //   catalog() 再包一层：modelCatalog 本身已设计成不抛，这里是最后一道「页面不能崩」的保险。
  const llm = ctx?.llm;
  const catalog = async () => {
    try {
      return await modelCatalog(llm);
    } catch {
      return { providers: [] };
    }
  };
  const route = {
    kind: "prefix",
    path: "/gokifu/api",
    handler: async (req, res) => {
      try {
        if (req.method === "OPTIONS") return sendJson(res, 204, {});
        if (req.method !== "POST") return sendJson(res, 405, { error: "只接受 POST" });
        const trust = checkRequestTrust(req, { allowedHosts, boundAllInterfaces });
        if (!trust.ok) return sendJson(res, trust.status ?? 403, { error: trust.reason, code: trust.mode });
        if (!isJsonContentType(req.headers?.["content-type"])) {
          return sendJson(res, 415, { error: "只接受 content-type: application/json", code: "bad-content-type" });
        }
        const body = await readBody(req);
        const action = String(body.action ?? "state");
        // ★ W-D：profile 由请求体可选传入；缺省绑定当前运行实例的 DSH_PROFILE（手写环境默认
        // desktop，向后兼容）。若宿主显式给出了 DSH_PROFILE，则面板/保存只允许操作该实例 profile，
        // 防止一个实例的页面去改另一个 profile 的暂存配置。
        const envProfile = String(process.env.DSH_PROFILE ?? "").trim();
        const boundProfile = resolveProfileName(envProfile);
        const rawRequested = typeof body?.profile === "string" ? body.profile.trim() : "";
        const requestedValid = isSafeProfileName(rawRequested);
        const profileName = profileFromRequest(body, boundProfile);
        if (
          envProfile !== "" &&
          requestedValid &&
          (action === "state" || action === "save" || action === "health") &&
          rawRequested !== boundProfile
        ) {
          return sendJson(res, 403, {
            ok: false,
            code: "profile-bound",
            error: `当前面板绑定运行实例 profile=${boundProfile}，不能操作 ${rawRequested}`,
          });
        }
        if (action === "state") {
          const home = resolveHome();
          // 配置与 pendingRecoveryVersion 必须来自同一份文件快照：先读配置，再独立重读版本；
          // 若两者之间发生变更则重新扫描，避免把新令牌配旧配置交给浏览器后被误用来覆盖新暂存。
          let presetScan = null;
          let allPresets = null;
          let presets = null;
          let pendingRecoveryVersion = "";
          let stateStable = false;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const scanned = findPresetFilesDetailed(home, profileName, { allActivePatches: true });
            const scannedFiles = scanned.files;
            const scannedPresets = scannedFiles.filter((p) => typeof p.text === "string" && p.text.includes(ENTRY_ID));
            const scanVersion = pendingRecoveryVersionForFiles(scannedPresets.map((preset) => preset.file));
            const confirmed = findPresetFilesDetailed(home, profileName, { allActivePatches: true });
            const confirmedFiles = confirmed.files;
            const confirmedPresets = confirmedFiles.filter((p) => typeof p.text === "string" && p.text.includes(ENTRY_ID));
            const confirmedVersion = pendingRecoveryVersionForFiles(confirmedPresets.map((preset) => preset.file));
            if (confirmedVersion === scanVersion) {
              presetScan = confirmed;
              allPresets = confirmedFiles;
              presets = confirmedPresets;
              pendingRecoveryVersion = confirmedVersion;
              stateStable = true;
              break;
            }
            presetScan = confirmed;
            allPresets = confirmedFiles;
            presets = confirmedPresets;
            pendingRecoveryVersion = confirmedVersion;
          }
          if (!stateStable) {
            return sendJson(res, 409, {
              ok: false,
              code: "state-unstable",
              error: "预设文件在读取过程中持续变化，无法取得配置与暂存版本的一致快照；请稍后重试",
            });
          }
          const parsed = presets.length > 0 ? parseEngineBlock(presets[0].text) : null;
          const presetConfigRaw = parsed?.config ?? {};
          const foreignInfo = readForeignPresetsSpecInfo(home, profileName, { presetScan });
          // foreignPresets 的生效值/来源一律以 foreignInfo（与退出自愈同一解析器）为准，
          // 不再让 parseEngineBlock 的“键是否写在同一行”另算一套默认值/未配置状态。
          const effectivePresetConfig = { ...presetConfigRaw };
          delete effectivePresetConfig.foreignPresets;
          if (foreignInfo.source !== "default") effectivePresetConfig.foreignPresets = foreignInfo.value;
          const described = describeConfig(effectivePresetConfig);
          const presetConfig = { ...presetConfigRaw };
          if (foreignInfo.source === "preset") presetConfig.foreignPresets = foreignInfo.value;
          else if (foreignInfo.source === "default") delete presetConfig.foreignPresets;
          const effectiveConfig = described.effective;
          const fields = describeFields().map((field) => {
            if (field.key !== "foreignPresets") return field;
            if (typeof foreignInfo.error === "string" && foreignInfo.error !== "") {
              return {
                ...field,
                readOnly: true,
                hint: `无法确认配置来源（${foreignInfo.error}）；修复读取问题前该项不会保存`,
              };
            }
            if (foreignInfo.source === "user") {
              return {
                ...field,
                readOnly: true,
                hint: `当前值来自用户层 patch（${foreignInfo.file}）；该层优先于 bundle preset，请直接修改该文件`,
              };
            }
            return field;
          });
          const pendingIssuePreset = allPresets.find((p) => p.pendingState?.canReloadLive === true);
          const pendingRecovery = pendingIssuePreset === undefined ? null : {
            file: pendingIssuePreset.file,
            state: pendingIssuePreset.pendingState.state,
            reason: pendingIssuePreset.pendingState.reason,
            canReloadLive: true,
          };
          // ★ P4：两个聚合共用一次目录扫描；解析结果按 (path, mtime, size) 命中缓存。
          const scan = scanGraphs(home);
          return sendJson(res, 200, {
            ok: true,
            // ★ C675：配置布局版本（键序即 preset 行序）—— 浏览器半据此判断怎么解释 config。
            configSchemaVersion: CONFIG_SCHEMA_VERSION,
            // ★ C677：面板要用的**完整字段声明**（唯一来源 = SCHEMA）。client 不许再手写一份。
            fields,
            foreignPresetsSource: foreignInfo,
            // ★ W-D：带出实际用的 profile，排障时一眼看出读的是哪个（不传 = desktop，旧行为不变）。
            profile: profileName,
            platform: process.platform,
            pendingRecoveryVersion,
            version: readVersion(),
            // ★ U5：**只读缓存**（不发网络）。没有缓存/已过期 ⇒ null，页面自己决定要不要补一次检查。
            //   这样首屏的耗时与 registry 完全无关。
            update: cachedUpdate(profileName),
            // ★ B4：`config` 给的是**引擎生效值**（缺失键补默认、非法值按引擎规则净化）。
            //   页面直接渲染它就不会再把 true/semantic 显示成「未配置/空」。
            config: effectiveConfig,
            // 文件里实际写了哪些键（诊断用；也是「哪些是用户显式设过」的事实来源）
            presetConfig,
            configOrigins:
              foreignInfo.source === "user"
                ? { ...described.origins, foreignPresets: "user" }
                : described.origins,
            unconfiguredKeys: described.unconfiguredKeys,
            defaults: uiDefaults(),
            fieldLabels: uiFieldLabels(),
            configItems: CONFIG_ITEMS,
            configFile: presets[0]?.file ?? null,
            latest: latestGraphFrom(scan),
            foldMarks: latestFoldMarksFrom(scan),
            today: todayAggregateFrom(scan),
            health: health(home, allPresets, profileName),
            pendingRecovery,
            // ★ U1：首屏一次拿全 —— 摘要模型下拉直接用 state.models，少一个请求。
            //   只**新增**字段：上面所有既有字段语义未动。拿不到就是 { providers: [] }。
            models: await catalog(),
          });
        }
        if (action === "update") {
          // ★ U5「检查更新」：同一个 POST 通道、同一套信任检查与 content-type 门禁（不新开路由）。
          //   失败也是 200 + ok:true + error —— 页面要能显示「检查失败」，而不是把整页打成请求错误。
          //   **这里绝不执行安装/升级**：只拼一条给人执行的命令。
          const refresh = body.refresh === true || body.refresh === 1 || body.refresh === "1" || body.refresh === "true";
          return sendJson(res, 200, await checkUpdate({ profile: profileName, refresh }));
        }
        if (action === "backfill-subagent") {
          // ★ Lead 集成（T76 的客户端/引擎实现已完成，这里补薄分支）：
          //   用户的设计 = 「补折**点一下派个子代理去补折**，可以用免费模型」。
          //   客户端发 `action:"backfill-subagent", summarizationProvider, summarizationModel`，
          //   这里把它接到引擎桥的 `runBackfillWithModel({provider, model})`（一次 startActivation，无定时器）。
          const bridge = engineBridge();
          if (bridge === null || typeof bridge.runBackfillWithModel !== "function") {
            return sendJson(res, 503, {
              ok: false,
              code: "engine-missing",
              error: "压缩引擎不在这个进程里（插件未加载，或代码已更新但还没重载宿主）",
            });
          }
          // ★ 修复（真机 2026-11-07）：引擎挂在 agent preset 的 compaction group（isolate realm）里，
          //   那一层**拿不到** `subagents` / `agents` —— 真机上按「开始补账」直接报
          //   「宿主没有 subagents.startActivation」，按钮永远失败。
          //   而本路由所在的 UI 行（`inject = ["webServer","llm"]`）跑在**根 realm**，根上有这两个服务。
          //   所以这里把根上的服务递进引擎；引擎侧 `options.subagents` / `options.agents`
          //   本来就是为这种情况留的入口（engine.mjs:runBackfillSubagentOnce），只是一直没人传。
          //   取不到就**不传**（保持 `undefined`），引擎照旧走自己的 ctx 兜底 —— 不改变既有语义。
          const rootService = (key) => {
            try {
              return ctx?.get?.(key) ?? ctx?.[key] ?? undefined;
            } catch {
              return undefined;
            }
          };
          const forward = {};
          const rootSubagents = rootService("subagents");
          const rootAgents = rootService("agents");
          if (rootSubagents !== undefined && rootSubagents !== null) forward.subagents = rootSubagents;
          if (rootAgents !== undefined && rootAgents !== null) forward.agents = rootAgents;
          const report = await bridge.runBackfillWithModel({
            provider: body.summarizationProvider,
            model: body.summarizationModel,
            ...forward,
          });
          return sendJson(res, 200, report);
        }
        if (action === "backfill") {
          // ★ C260：**同一时刻只允许一次真补账**。
          //   两个标签页（或手抖双击）同时点"开始补账"，会对同一批归档会话**各 resume 一次**
          //   ⇒ 两次收尾折叠、归档状态来回切（`unarchive → resume → archive` 交叠）。
          //   面板按钮只能防单页双击，防不了多页/curl。这里是唯一的集中闸门。
          //   dryRun 不进闸门（它不 resume、不调模型，随便打）。
          const backfillDryRun = body.dryRun === true;
          // ★ C216「补做收尾」：归档那一刻**没压完**的会话，账是欠着的（宿主的压缩只对 idle agent 有效，
          //   归档会话没有 agent）。这条路把它补齐：取消归档 → resume → 收尾折叠 → 原样归档回去。
          //   dryRun:true 只报清单（不 resume、不调模型），面板上先看一眼再动手。
          const bridge = engineBridge();
          if (bridge === null || typeof bridge.closeoutNow !== "function") {
            return sendJson(res, 503, {
              ok: false,
              code: "engine-missing",
              error: "压缩引擎不在这个进程里（插件未加载，或代码已更新但还没重载宿主）",
            });
          }
          const home = resolveHome();
          // ★ C577（第二轮复核发现）：这里原来**只看 dshHome**，忽略了用户在设置里自定义的
          //   `chess.graphDir`（引擎侧四处都用 `this.chess.graphDir`）⇒ 一旦用户改过棋谱目录，
          //   面板「补做收尾」就会列 0 条（看着像没欠账，其实扫错了目录）。
          const configuredGraphDir = (() => {
            try {
              return String(bridge?.chess?.graphDir ?? "");
            } catch {
              return "";
            }
          })();
          const root = graphRoot({ graphDir: configuredGraphDir, dshHome: home });
          const minEvents = Number.isFinite(Number(body.minEvents)) ? Number(body.minEvents) : 40;
          const limit = Number.isFinite(Number(body.limit)) ? Math.max(1, Math.min(20, Number(body.limit))) : 20;
          // ★ C261：**单个会话的硬超时也要能设**（默认 3 分钟 × 5 个 = 15 分钟挂在一个请求上，
          //   任何一侧超时都会让用户以为失败）。夹紧到 [10s, 180s]，外部脚本仍可用默认值。
          const perItemMs = Number.isFinite(Number(body.perItemMs))
            ? Math.max(10_000, Math.min(180_000, Number(body.perItemMs)))
            : undefined;
          const dryRun = body.dryRun === true;
          const sessionIds = (() => {
            try {
              return nodeFs
                .readdirSync(nodePath.join(root, "sessions"), { withFileTypes: true })
                .filter((d) => d.isDirectory())
                .map((d) => d.name);
            } catch {
              return []; // 还没有任何棋谱：空清单，不是错误
            }
          })();
          const store = createPersistStore({ port: createFsPort(nodeFs), root });
          // ★ C416：**干跑与真补会连着来两次**，而 `listDebts` 要把 90+ 个图各读一遍（真机单次数秒）。
          //   这里加一个**10 秒内重用**的短缓存（键 = minEvents+limit）：
          //   人点完「检查欠账」立即点「开始补账」时，不用再扫一遍。
          const cacheKey = `${minEvents}:${limit}`;
          const cached = LIST_DEBTS_CACHE.get(cacheKey);
          const listed =
            cached !== undefined && Date.now() - cached.at < 10_000
              ? cached.value
              : (() => {
                  const value = listDebts({
                    sessionIds,
                    minEvents,
                    limit,
                    loadGraph: (id) => store.load({ id, cwd: "" }).graph,
                  });
                  LIST_DEBTS_CACHE.set(cacheKey, { at: Date.now(), value });
                  return value;
                })();

          // ★ C408：**可以指定要补哪几个**。原来只能"按 tail 降序取前 N 个"，
          //   想先试一个小会话验证通道都做不到（只能先碰最大的那个）。
          const wantedIds = Array.isArray(body.sessionIds) ? body.sessionIds.map(String).filter((x) => x !== "") : null;
          const picked = wantedIds === null ? listed.items : listed.items.filter((it) => wantedIds.includes(String(it.sessionId)));
          // ★ C529：自动补账正在补的那些会话，面板这边**跳过**（同一会话两次模型调用 = 白花钱 + 两个写者）
          // ★ C588（审核发现，**面板 dead path**）：这里原来写的是 `bridge0` —— 一个不存在的变量。
          //   只要 `bridge` 存在，这一行就抛 `ReferenceError: bridge0 is not defined`
          //   ⇒ 面板「补账」通道 100% 不可用（真机 `accept-after-restart` 报错复现）。
          //   而守卫测试用的是「源码里含有 isBackfillBusy 就算过」，拼错照样绿 —— 已在测试里改严。
          const busyIds = typeof bridge?.isBackfillBusy === "function" ? picked.filter((it) => bridge.isBackfillBusy(it.sessionId) === true) : [];
          const picked2 = picked.filter((it) => !busyIds.includes(it));
          if (busyIds.length > 0 && picked2.length === 0) {
            return sendJson(res, 409, { ok: false, code: "backfill-busy", error: `选中的 ${busyIds.length} 个会话正在自动补账，稍后再试` });
          }
          picked.length = 0;
          picked.push(...picked2);
          if (wantedIds !== null && picked.length === 0) {
            return sendJson(res, 400, { ok: false, error: "指定的 sessionIds 都不在待补清单里（先用 dryRun 看清单）", due: listed.due });
          }
          // ★ C417：**回显实际生效的参数**。官方 Responses API 文档写得很直白：
          //   「Unsupported parameters are silently ignored and do not cause errors」。我们自己的接口䕺也一样 ——
          //   参数没生效时调用方不可能从响应里看出来（C408 那次就差点静默跑 20 个）。
          //   并一份 `applied` 回去，“你要的”和“真正生效的”一目了然。
          const applied = {
            sessionIds: wantedIds,
            limit: wantedIds === null ? limit : picked.length,
            minEvents,
            selected: picked.length,
          };
          if (dryRun) {
            // ★ C392：干跑要**提前告诉你哪几个会超时**。
            //   真机 p90 19s × 6 段 = 114s > `closeoutTimeoutMs`（90s）—— 点下去才发现白跑，
            //   代价是一次模型调用。所以在 dryRun 里把风险名单一并返回。
            const warnings = (() => {
              try {
                const perItemMs = Number(body.perItemMs);
                const timeoutMs = Number.isFinite(perItemMs) && perItemMs > 0 ? Math.max(10_000, Math.min(180_000, perItemMs)) : 90_000;
                const p90 = (() => {
                  const all = [];
                  for (const id of listed.items.map((x) => x.sessionId)) {
                    try {
                      const graph = store.load({ id, cwd: "" }).graph;
                      for (const m of graph?.foldMarks ?? []) if (Number.isFinite(m?.ms) && m.ms > 0) all.push(m.ms);
                    } catch {
                      /* 单会话读失败不影响整体 */
                    }
                  }
                  return recentFoldP90(all.map((ms) => ({ ms })));
                })();
                const risky = [];
                for (const item of listed.items) {
                  const est = Number(item.estTokens);
                  const planned = Number.isFinite(est) ? Math.max(1, Math.ceil(est / 150_000)) : 1;
                  const advice = closeoutTimeoutAdvice(planned, timeoutMs, p90);
                  if (!advice.ok) risky.push({ sessionId: item.sessionId, chunks: planned, worstMs: advice.worstMs });
                }
                if (risky.length === 0) return [];
                return [
                  `${risky.length} 个会话按 p90 估算会超过 ${Math.round(timeoutMs / 1000)}s 单会话超时（建议调大 closeoutTimeoutMs 或 closeoutMaxFoldTokens）`,
                ];
              } catch {
                return [];
              }
            })();
            return sendJson(res, 200, { ok: true, dryRun: true, scanned: listed.scanned, due: listed.due, items: picked, warnings, applied });
          }
          const controller = ctx.get("sessionController");
          const resolveAgent =
            controller && controller.agents && typeof controller.agents.resolveAgent === "function"
              ? (id) => controller.agents.resolveAgent(id)
              : null;
          if (resolveAgent === null) {
            return sendJson(res, 503, {
              ok: false,
              code: "no-session-controller",
              error: "宿主没有 sessionController —— 没法把归档会话 resume 成 live agent",
              scanned: listed.scanned,
              due: listed.due,
              items: picked,
            });
          }
          if (BACKFILL_GATE.inFlight) {
            return sendJson(res, 200, {
              ok: false,
              code: "backfill-busy",
              error: "已经有一次补账在跑 —— 等它结束（面板会显示剩余多少），别同时开第二次",
              scanned: listed.scanned,
              due: listed.due,
            });
          }
          BACKFILL_GATE.inFlight = true;
          try {
          const report = await backfillArchivedSessions({
            items: picked,
            registry: ctx.get("workspaceRegistry"),
            ...(perItemMs === undefined ? {} : { perItemMs }),
            resolveAgent,
            closeout: (agent) => bridge.closeoutNow(agent, { source: "backfill" }),
            // ★ C518：面板也要**读回图上的结局**，不许把"调用成功"当"真的折了"
            readGraph: (id) => {
              try {
                return store.load({ id, cwd: "" })?.graph ?? null;
              } catch {
                return null;
              }
            },
          });
          // ★ C426：真补完之后**必须作废清单缓存**。
          //   C416 的 10 秒缓存在这里会反噬：补完再点一次（十秒内）仍看到旧的 due 与旧清单，
          //   会以为"没补成功"。清一下就能让下一次点击拿到真实结果。
          LIST_DEBTS_CACHE.delete(cacheKey);
          return sendJson(res, 200, { ok: true, scanned: listed.scanned, due: listed.due, ...report });
          } finally {
            BACKFILL_GATE.inFlight = false; // 无论成败都释放，否则一次异常会把闸门永久焊死
          }
        }
        if (action === "models") {
          // ★ U1：单独的 models 动作（页面切换/刷新下拉时用）。永不失败：失败路径都是空目录。
          return sendJson(res, 200, { ok: true, models: await catalog(), at: new Date().toISOString() });
        }
        if (action === "defaults") {
          return sendJson(res, 200, { ok: true, defaults: uiDefaults(), fieldLabels: uiFieldLabels(), configItems: CONFIG_ITEMS });
        }
        if (action === "save") {
          const home = resolveHome();
          const result = saveConfig(body.patch ?? {}, {
            home,
            profile: profileName,
            pendingRecovery: typeof body.pendingRecovery === "string" ? body.pendingRecovery : undefined,
            pendingRecoveryVersion: typeof body.pendingRecoveryVersion === "string" ? body.pendingRecoveryVersion : undefined,
          });
          return sendJson(res, 200, { ok: true, home, ...result });
        }
        if (action === "health") {
          const home = resolveHome();
          // ★ W-D：health 自检按请求里的 profile 走（缺省 desktop）；preset 发现用同一个 profile，
          //   否则非默认 profile 的实例会「装好了却报未装」。返回体带出 profile 方便排障。
          const allPresets = findPresetFiles(home, profileName);
          const scan = scanGraphs(home);
          return sendJson(res, 200, {
            ok: true,
            profile: profileName,
            health: health(home, allPresets, profileName),
            latest: latestGraphFrom(scan),
            today: todayAggregateFrom(scan),
          });
        }
        return sendJson(res, 400, { error: `未知 action: ${action}` });
      } catch (error) {
        const payload = { error: String(error?.message ?? error) };
        if (typeof error?.code === "string" && error.code !== "") payload.code = error.code;
        if (error?.canReloadLive === true) payload.canReloadLive = true;
        if (typeof error?.pendingRecoveryVersion === "string" && error.pendingRecoveryVersion !== "") payload.pendingRecoveryVersion = error.pendingRecoveryVersion;
        // B6：白名单外的键必须可见 —— 键名跟着 400 回给页面。
        if (Array.isArray(error?.skipped) && error.skipped.length > 0) payload.skipped = error.skipped;
        return sendJson(res, 400, payload);
      }
    },
  };
  // ★ C332：路由**心跳**。真机教训（2026-11-02）：插件实例被热重载/卸载后，`/gokifu/api` 变成
  //   GET 404 / POST 405，而 doctor、测试、门禁全都绿 —— 面板静默死掉，没人发现。
  //   所以注册时写一份心跳、**卸载时标记关闭**，doctor 读它就能说「面板在某时刻被卸载了，重启恢复」。
  const heartbeat = routeHeartbeatFile();
  // ★ C396：**无端口的进程不许覆盖心跳**。真机事故（2026-11-03）：
  //   一个没有 web 服务的进程（pid 14088、port null）把正在服务 56319 的心跳写成了空 ⇒
  //   所有"读心跳取端口"的工具（accept-after-restart / post-restart-check / doctor）全部读到无效值。
  //   规则：`state:"open"` 且拿不到端口 ⇒ **不写**（它反正不在服务）；其它状态照写。
  const mark = (payload) => {
    try {
      if (payload?.state === "open" && (payload?.port === null || payload?.port === undefined)) return;
      nodeFs.writeFileSync(heartbeat, JSON.stringify(payload), "utf8");
    } catch {
      /* 心跳写不了不影响路由本身 */
    }
  };
  // 端口也记下来：真机上可能同时有多个 DSH 进程，光凭 pid 分不清"面板注册在哪个端口"。
  const portOf = (ctx) => {
    const p = ctx?.webServer?.port ?? ctx?.webServer?.server?.address?.()?.port;
    return Number.isFinite(Number(p)) ? Number(p) : null;
  };
  // ★ C333：心跳要能回答「**跑的是哪一版**」。真机教训：两个 DSH 进程同时存在时，
  //   光有 pid 分不清谁是谁；带上 version + buildId 就能与磁盘比，判断面板是不是旧实例。
  const stampOf = () => {
    try {
      return { version: repoVersion(), buildId: repoBuildId() };
    } catch {
      return { version: null, buildId: null };
    }
  };
  // ★ C334：`hasWebServer` —— 真机上见过「插件被加载进一个**没有 web 服务**的进程」：
  //   心跳写着 open、buildId 也对，但那个 pid 根本没监听端口，面板自然不可达。
  //   不记这一位，doctor 会把"注册了"读成"能访问"。
  const hasWebServer = Boolean(ctx?.webServer && typeof ctx.webServer.register === "function");
  // ★ C371：心跳**不能先于真正注册**。上一版在 `register()` **之前**就写 `state:"open"` ——
  //   真机上真的遇到了：心跳写着 open、doctor 报"已注册"，而 `/gokifu/api` 实测 **405（路由不存在）**。
  //   现在：注册**成功之后**才写 open；抛错写 `state:"failed"` 并带错误摘要。
  ctx.effect(() => {
    let dispose = null;
    try {
      dispose = ctx.webServer.register(route);
    } catch (error) {
      mark({ state: "failed", at: Date.now(), pid: process.pid, port: portOf(ctx), hasWebServer, error: String(error?.message ?? error).slice(0, 160), ...stampOf() });
      throw error;
    }
    uiRouteRegistered = true;
    mark({ state: "open", at: Date.now(), pid: process.pid, port: portOf(ctx), hasWebServer, ...stampOf() });
    return () => {
      uiRouteRegistered = false;
      mark({ state: "closed", at: Date.now(), pid: process.pid, port: portOf(ctx), hasWebServer, ...stampOf() });
      if (typeof dispose === "function") dispose();
    };
  }, "gokifu-ui: /gokifu/api");
}

/**
 * ★ C332：路由心跳文件的位置（与棋谱同根，便于 doctor 只读不探网）。
 * @returns {string}
 */
export function routeHeartbeatFile(home = resolveHome()) {
  return nodePath.join(home, "chess-context", "ui-route.json");
}

/**
 * 心跳判定的**结论词表**（读侧唯一出口，见 {@link judgeRouteHeartbeat}）。
 *
 * 为什么要把它做成显式的四个词：`closed` 有两种完全相反的含义 ——
 *   · 进程还活着、面板被正常卸载 ⇒ 面板**未在服务**（`not-serving`，可以下结论）；
 *   · 写心跳的那个进程**已经退出** ⇒ 这条心跳是**遗嘱**，它对现状一字不知 ⇒ **无法判断**（`unknown`）。
 * 旧实现把两者混成一句话（`state==="open" ? 在服务 : 不可用`），于是 2026-11-05 真机上
 * 「pid 22508 已退出、64535 无监听，真正活着的是另一个 pid」被读成「面板死了」。
 */
export const ROUTE_HEARTBEAT_VERDICT = Object.freeze({
  /** 心跳说 open，且记录的 pid 仍存活 —— 面板在服务。 */
  SERVING: "serving",
  /** 记录的 pid 仍存活，但它自己说 closed/failed —— 面板未在服务（**可以**下结论）。 */
  NOT_SERVING: "not-serving",
  /** 记录的 pid 已不存在（或没有可用 pid）—— **无法判断**，不是「不可用」。 */
  UNKNOWN: "unknown",
  /** 文件不存在 / 损坏 —— 明确的缺失态（不抛、也不猜）。 */
  MISSING: "missing",
});

/**
 * ★ T5（2026-11-05）：pid 还活着吗？—— 只探测，不发信号。
 *
 * 真机事实（2026-11-05 01:45）：`ui-route.json` 写着 `{state:"closed", pid:22508, port:64535}`，
 * 而 22508 早已退出、64535 无监听；真正活着的 DSH 是另一个 pid、面板在别的端口。
 * 于是所有「只读心跳、把 state 当结论」的工具（doctor / accept-after-restart / panel-probe）
 * **把活着判成了死了**。根因不在 state，在于**没验这份心跳是谁留下的**。
 *
 * 语义与 `scripts/post-restart-check.mjs:pidAlive()` 一致（src 不许反向依赖 scripts，各留一份）：
 *   · `true`  —— 进程存在（`EPERM` = 存在但没权限看，也算活着）
 *   · `false` —— 进程不存在（`ESRCH`）
 *   · `null`  —— 无法判断（pid 不是正整数 / 平台不支持）
 *
 * @param {unknown} pid
 * @returns {boolean|null}
 */
export function pidAlive(pid) {
  // ★ C604（集成去重）：**存活判定只有一份**，在 `src/rooms/build-stamp.mjs` 的 `processIsAlive`。
  //   这里原来是第二份实现（同样 `process.kill(pid,0)` + EPERM/ESRCH 分支）。
  //   两份判据迟早漂移（T4/T5 两条并行线就各自写了一份），所以改成薄委托：
  //   build-stamp = 「读文件 + 判定 state」，ui.mjs = 「把判定渲染成面板文案」。
  // 三态契约（build-stamp 的 `processIsAlive` 是二态）：非法 pid 必须回 `null`（无法判断），
  // 不能回 `false` —— 那会让「没有 pid 的老格式心跳」被误判成「进程已死」。
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  return processIsAlive(n);
}

/**
 * 心跳的**状态判定**（纯函数，不读盘）：把「文件里写了什么」+「pid 还在不在」变成一句人话。
 *
 * 三种必须分开的形状：
 *   ① pid 活着 + `state:"closed"` ⇒ `stale:false` / `verdict:"not-serving"` —— 正常关闭，**照旧**；
 *   ② pid 已退出                  ⇒ `stale:true`  / `verdict:"unknown"`   —— **无法判断**，
 *      绝不能说成「面板不可用」：说话的那个进程已经不在了；
 *   ③ 没有可用 pid（老格式）      ⇒ `alive:null` / `verdict:"unknown"`   —— 同样不下结论。
 *
 * @param {object} heartbeat 已解析的心跳对象
 * @returns {{present:boolean, state:string, pid:number|null, alive:boolean|null, stale:boolean, serving:boolean, verdict:string, text:string, error:string|null}}
 */
export function judgeRouteHeartbeat(heartbeat) {
  const hb = heartbeat !== null && typeof heartbeat === "object" && !Array.isArray(heartbeat) ? heartbeat : {};
  const rawPid = Number(hb.pid);
  const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  const alive = pid === null ? null : pidAlive(pid);
  const stale = alive === false;
  const state = String(hb.state ?? "?");
  const at = Number.isFinite(Number(hb.at)) ? new Date(Number(hb.at)).toISOString() : null;
  const port = hb.port === null || hb.port === undefined ? null : Number(hb.port);
  const serving = state === "open" && alive === true;

  let verdict;
  let text;
  if (stale) {
    // 心跳的**主人**已经不在了：它写下的 closed 只说明「它退出时关了」，不说明现在没有面板。
    verdict = ROUTE_HEARTBEAT_VERDICT.UNKNOWN;
    text = `无法判断面板是否在服务：心跳记录的 pid ${pid} 已不存在（${at ?? "?"} 的遗留心跳，state=${state}）`;
  } else if (alive === null) {
    verdict = ROUTE_HEARTBEAT_VERDICT.UNKNOWN;
    text = `无法判断面板是否在服务：心跳没有可用的 pid（state=${state}）`;
  } else if (serving) {
    verdict = ROUTE_HEARTBEAT_VERDICT.SERVING;
    text = `面板在服务（pid ${pid}${port === null ? "" : `，端口 ${port}`}）`;
  } else if (state === "closed") {
    verdict = ROUTE_HEARTBEAT_VERDICT.NOT_SERVING;
    text = `面板未在服务（pid ${pid} 仍存活，state=closed${at === null ? "" : `，${at} 标记关闭`}）`;
  } else if (state === "failed") {
    verdict = ROUTE_HEARTBEAT_VERDICT.NOT_SERVING;
    text = `面板未在服务（pid ${pid} 仍存活，注册失败：${String(hb.error ?? "无错误信息").slice(0, 160)}）`;
  } else {
    verdict = ROUTE_HEARTBEAT_VERDICT.UNKNOWN;
    text = `无法判断面板是否在服务（pid ${pid} 存活，但 state=${state} 不认识）`;
  }

  return { present: true, state, pid, alive, stale, serving, verdict, text, error: hb.error ?? null };
}

/**
 * ★ T5：读 `ui-route.json` —— **先验 pid 存活，再谈 state**。
 *
 * 这是心跳的**唯一**读侧入口：任何「面板在不在服务」的结论都必须经由它，否则就会重演
 * 2026-11-05 的误判（死 pid 的遗嘱被当成现状）。缺文件 / 半截 JSON / 合法但非对象
 * 一律**不抛**，返回明确的缺失态（`state:"missing" | "corrupt" | "unreadable"`、`verdict:"missing"`）。
 *
 * @param {string} [home]
 * @returns {{file:string, present:boolean, state:string, pid:number|null, alive:boolean|null, stale:boolean, serving:boolean, verdict:string, text:string, error:string|null, heartbeat:object|null}}
 */
export function readRouteHeartbeat(home = resolveHome()) {
  const file = routeHeartbeatFile(home);
  const missing = (state, error, text) => ({
    file,
    present: false,
    state,
    pid: null,
    alive: null,
    stale: false,
    serving: false,
    verdict: ROUTE_HEARTBEAT_VERDICT.MISSING,
    text,
    error: error ?? null,
    heartbeat: null,
  });

  let text;
  try {
    text = nodeFs.readFileSync(file, "utf8");
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 160);
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return missing("missing", null, `没有可用心跳：${file} 不存在`);
    }
    return missing("unreadable", message, `没有可用心跳：${file} 读不了（${message}）`);
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 160);
    return missing("corrupt", message, `没有可用心跳：${file} 不是合法 JSON（${message}）`);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    const kind = payload === null ? "null" : Array.isArray(payload) ? "array" : typeof payload;
    return missing("corrupt", `解析结果不是对象（${kind}）`, `没有可用心跳：${file} 解析结果不是对象（${kind}）`);
  }

  return { file, ...judgeRouteHeartbeat(payload), heartbeat: payload };
}

function readVersion() {
  try {
    const pkg = JSON.parse(nodeFs.readFileSync(nodePath.join(HERE, "..", "package.json"), "utf8"));
    return pkg.version ?? null;
  } catch {
    return null;
  }
}
