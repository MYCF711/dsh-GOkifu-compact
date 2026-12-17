/**
 * config-schema —— 配置的**单一来源**（R15，A2-4，2026-10-30）
 *
 * 背景：同一份配置在 5 个地方各写一遍（`engine.mjs` 的 `Config` 34 键 / `resolveChess()` 28 键
 * （另加 `autoArchiveBackfill` 注入位）/ `ui.mjs` 的 `DEFAULTS` 24 键 + 范围 + 枚举 + 中文名 /
 * `lib/client.js` 的 `FIELDS` 24 键 / `install.mjs` 的 `engineBlock()` 22 键）。它们已经漂移过：`maxTokens` 曾同时是
 * 4096 / 2048 / 8192，`retainRatio >= thresholdRatio` 的修正只在两处里的一处生效。
 *
 * 本房间是**唯一真值**：
 *   · `SCHEMA` 33 行（key / type / default / where / range / values / label / desc）
 *   · `PRESET_KEYS` 23（含顺序 —— `engineBlock()` 的模板顺序必须与它一致，`test/config-schema` 钉住）
 *   · `BASE_KEYS` 11（透传给官方基类的那批同名键）
 *   · `configDefaults()` / `fieldLabels()` / `describe(key)` —— 派生只读表
 *   · `resolveConfig(raw)` —— 引擎侧「原始配置 → 生效配置」（含净化与 `retainRatio` 修正）
 *   · `describeConfig(preset)` / `validatePatch(patch)` —— UI 侧「文件里写了什么 → 生效什么」与
 *     「页面提交的 patch → 规整后的 patch」（中文文案原样保留）
 *
 * 纪律（A2-4）：**零行为**。默认值、范围、枚举、文案、返回形状一个都不许变；
 * `retainTokens` 的默认值必须是 `undefined`（写成 0 会让 `resolveSpec` 走「绝对 token」分支）。
 *
 * 依赖：**零依赖**（不 import 任何东西）—— 它同时被 R09（engine）、R11（ui）、R13（install）消费。
 */

/**
 * ★ AX-01（2026-11-07）：`factGuard` 的**默认值单一来源**。
 *
 * 实验线（K-26 事实守卫）在通过总采纳门槛前必须默认关（任务书 §1「默认状态」）。
 * `src/rooms/fact-guard.mjs` 直接 import 这个常量当 `enabled` 的缺省值，
 * 所以「默认关」只有一处字面量 —— AX-15 若要把默认改 true，只改这里。
 */
export const FACT_GUARD_DEFAULT = false;

/**
 * ★ Q1（2026-11-16）：`queryRecall` 的**默认值单一来源**。
 *
 * 锚点召回是实验线（未做真机采纳评测）：默认必须是**关**。
 * `src/rooms/hot-inject.mjs` 只认 `config.queryRecall === true` 才做召回计算，
 * 所以「默认关」只有一处字面量 —— 将来要改默认，只改这里 + 同步测试。
 */
export const QUERY_RECALL_DEFAULT = false;

/** 35 行唯一真值。顺序 = 官方基类键在前、棋谱扩展在后（与 `engine.mjs` 今天的字段顺序一致）。 */
export const SCHEMA = Object.freeze([
  // —— 与官方后端同名（语义一致，默认值不同）——
  {
    key: "thresholdRatio",
    type: "number",
    default: 0.45,
    where: "preset",
    range: [0.05, 0.95],
    label: "触发阈值（占窗口）",
    desc: "窗口占比：压力超过 min(窗口×该值, 窗口−输出预留−余量) 才 fold",
  },
  {
    key: "firstFoldRatio",
    type: "number",
    default: 0.3,
    where: "preset",
    range: [0, 0.95],
    label: "首折阈值（占窗口）",
    desc: "只作用于本会话第一次 fold 的压力阈值（默认 0.30）；0 = 关闭，直接用 thresholdRatio",
  },
  {
    key: "headroomTokens",
    type: "number",
    default: 65536,
    where: "preset",
    range: [0, 512000],
    label: "压力余量（tokens）",
    desc: "路由输出预留之外的额外压力余量",
  },
  { key: "retainRatio", type: "number", default: 0.16, where: "preset", range: [0, 0.9], label: "逐字保留尾部", desc: "逐字保留的近期尾部（占 窗口−输出预留 的比例）" },
  { key: "retainTokens", type: "number", default: undefined, where: "engine", range: [0, Infinity], desc: "逐字保留的近期尾部（绝对 token）；与 retainRatio 互斥" },
  { key: "summarizationProvider", type: "string", default: "", where: "preset", label: "摘要 provider", desc: "摘要模型 provider；留空=跟随最近一次路由" },
  { key: "summarizationModel", type: "string", default: "", where: "preset", label: "摘要 model", desc: "摘要模型 model；留空=跟随最近一次路由" },
  { key: "maxTokens", type: "number", default: 8192, where: "preset", range: [256, 65536], label: "摘要输出上限（tokens）", desc: "摘要输出上限（注意：不在 preset 模板里，今天的 engineBlock 不含它）" },
  { key: "compactionRetries", type: "number", default: 1, where: "engine", label: "压缩重试次数", desc: "**由宿主消费**（`dsh-compaction` 读它决定 compact 重试几次）；本插件不读，写进 preset 的 config: 块后由宿主生效" },
  { key: "maxOverflowRetries", type: "number", default: 1, where: "engine", label: "溢出重试次数", desc: "**由宿主消费**（`dsh-compaction` 的溢出重试）；本插件不读" },
  { key: "modelPolicies", type: "array", default: [], where: "engine", label: "模型策略表", desc: "**由宿主消费**（按模型覆盖压缩策略）；本插件不读。留空 = 用宿主默认" },
  { key: "auto", type: "boolean", default: true, where: "preset", label: "自动压缩", desc: "自动压缩（between-step 压力触发）" },

  // —— 棋谱扩展 ——
  // ★ C524：**自动补账**。用户不想每次手动点「补账」—— 归档会话的尾巴默认就该自己清掉。
  //   间隔与批量刻意**不开放配置**（30 分钟 / 每轮 1 个），要调就用环境变量：
  //   `DSH_GOKIFU_AUTO_BACKFILL_MIN` / `DSH_GOKIFU_AUTO_BACKFILL_MAX` —— 少一个配置项，
  //   就少一处 golden 与文档漂移（这是吃过教训的：每个新键要同步 6 个 golden）。
  { key: "autoBackfill", type: "boolean", default: true, where: "preset", label: "自动补账", desc: "★ 已停用：这个键引擎不再读取（不在 resolveChess 白名单），拨它没有任何效果。真正的开关是 autoArchiveBackfill（默认关，打开会产生摘要模型费用）；想手动补一次用面板的补账按钮" },
  // ★ C698（用户选 (a)）：付费总闸进面板 —— 默认关、文案带真实费用，让功能可达但不替用户预付。
  { key: "autoArchiveBackfill", type: "boolean", default: false, where: "preset", label: "自动补账（付费，默认关）", desc: "后台自动补折已归档会话的尾巴。★ 打开会**产生摘要模型费用**（真机实测历史花费 $11.05、真实使用 0 次，故默认关闭）；关闭时仍可用面板的补账按钮手动补一次" },
  { key: "summaryMode", type: "enum", values: ["hybrid", "rules", "llm"], default: "hybrid", where: "preset", label: "摘要方式", desc: "hybrid=规则事实+模型润色；rules=零模型调用；llm=完全交给模型" },
  {
    key: "growthFloorTokens",
    type: "number",
    default: 40000,
    where: "preset",
    range: [0, 1000000],
    label: "增长闸（tokens）",
    desc: "距上次 fold 至少新增这么多 token 才再次 fold（0=关闭增长门控）",
  },
  { key: "minFoldTokens", type: "number", default: 8000, where: "preset", range: [0, 1000000], label: "最小 fold 量（tokens）", desc: "被遮蔽内容少于这么多 token 就不 fold（摘要本身要花钱）" },
  { key: "hotLedger", type: "boolean", default: true, where: "preset", label: "热清单", desc: "每轮注入失败清单（热上下文）" },
  { key: "hotLedgerMaxTokens", type: "number", default: 500, where: "preset", range: [0, 20000], label: "热清单预算（tokens）", desc: "失败清单的 token 上限" },
  // ★ C248：注入节流原来写死 40 个事件（`INJECT_MIN_EVENTS`），用户改不了。
  //   实测 2654 次渲染里只有 21 次真的写了清单（0.8%），其中 2514 次是 `throttled-failures` ——
  //   「失败边没多 5 条就不刷新」意味着**位置变了也不刷新**。这是缓存与新鲜度的取舍，
  //   所以把它**交给用户调**（越小越新、越费缓存），默认仍是 40（与旧行为逐字节一致）。
  { key: "hotLedgerMinEvents", type: "number", default: 40, where: "engine", range: [1, 500], label: "清单刷新间隔（事件）", desc: "两次注入至少隔多少事件；越小位置越新，但改写清单会让前缀缓存失效" },
  { key: "hotLedgerMinFailureDelta", type: "number", default: 5, where: "engine", range: [0, 50], label: "清单刷新失败增量", desc: "失败边比上次多这么多条才刷新清单；设 0 = 只按事件间隔节流（位置更实时，但改写清单会让前缀缓存失效）" },
  {
    key: "hotLedgerMarkers",
    type: "enum",
    values: ["semantic", "terse", "off"],
    default: "semantic",
    where: "preset",
    label: "清单标记档位",
    desc: "失败边标记档位：semantic=带语义（blocked:permission）+动态图例；terse=只写三态；off=不打标记",
  },
  {
    key: "hotLedgerTraceRoot",
    type: "string",
    default: "sessions",
    where: "engine",
    desc: "TRACE 行相对路径的根前缀（默认 sessions ⇒ `sessions/<sid>/index.md`；空串 = 只写 `<sid>/index.md`）",
  },
  { key: "hotLedgerReplace", type: "boolean", default: true, where: "preset", label: "就地替换旧清单", desc: "热清单就地替换 surface 上的旧节点（surface 永远只有一条）；false=退回追加（长会话会累积）" },
  { key: "transposition", type: "boolean", default: true, where: "preset", label: "置换检测", desc: "置换检测：同一状态再次到达时不新建节点" },
  { key: "tier2After", type: "number", default: 8, where: "preset", range: [0, 100], label: "checkpoint 合并阈值", desc: "checkpoint 超过这么多时合并最老的两段（tier-2）" },
  { key: "closeoutFold", type: "boolean", default: true, where: "preset", label: "归档收尾折叠", desc: "会话被归档（session/disposed）时补一次折叠，避免 kifu 留有未压缩的尾巴（C210）" },
  { key: "closeoutMinEvents", type: "number", default: 40, where: "preset", range: [1, 10000], label: "归档收尾最小事件数", desc: "距上次 fold 至少这么多事件才补折叠（太少不值得花一次模型调用）" },
  { key: "closeoutTimeoutMs", type: "number", default: 90000, where: "preset", range: [1000, 600000], label: "归档收尾超时(ms)", desc: "收尾折叠的硬超时；超时只记日志，归档继续（C210）" },
  { key: "closeoutMaxFoldTokens", type: "number", default: 150000, where: "preset", range: [20000, 800000], label: "收尾单段上限(tokens)", desc: "分段收尾每段的输入上限；宿主窗口大时调大能减少补账轮次，太大则会被 provider 拒（C316）" },
  { key: "graphDir", type: "string", default: "", where: "engine", desc: "棋谱落盘目录；留空 = <DSH_HOME>/chess-context" },
  { key: "worldHashMaxFiles", type: "number", default: 200, where: "engine", desc: "世界状态哈希最多 stat 多少个文件" },
  // ★ AX-01（2026-11-07）：**事实守卫**（K-26 实验线）。默认关 —— 未通过总采纳门槛前
  //   不许默认开启。引擎作用域（不进 preset 模板）：AX-06 起从 `ctx.config.factGuard` 读。
  //   只有**字面 true** 才开启；字符串 "true" / 1 一律净化成 false（实验开关不靠真值转换）。
  {
    key: "factGuard",
    type: "boolean",
    default: FACT_GUARD_DEFAULT,
    where: "engine",
    label: "事实守卫",
    desc: "实验开关（默认关）：模型摘要里的事实候选必须先过冷代码回证（subject / quote 逐字 / 同会话 seq / 时点）才能落成事实",
  },
  // ★ Q1（2026-11-16）：**锚点召回**（实验线）。默认关 —— 未做真机采纳评测前不许默认开启。
  //   ★ Q1-UI：**preset 作用域**（面板可开关）。进 `DEFAULTS` / `FIELD_LABELS` / `describeConfig`，
  //   并同步进 `PRESET_KEYS` 与 `preset-format.mjs` 的 `engineBlock()`（否则 UI 保存写不回这一行）。
  //   只有**字面 true** 才开启；字符串 "true" / 1 一律净化成 false（实验开关不靠真值转换）。
  {
    key: "queryRecall",
    type: "boolean",
    default: QUERY_RECALL_DEFAULT,
    where: "preset",
    label: "按问题召回代码证据（实验）",
    desc:
      "实验开关（默认关，零额外模型调用）：打开后每轮从本轮最新用户消息里识别明确的文件/符号锚点，" +
      "把机械召回的棋谱条目作为一段附在热清单前（条数与字符上限固定）；无锚点或无匹配时一段都不加。" +
      "关掉（不写或写 false）即恢复逐字不变的旧渲染",
  },
  {
    key: "foreignPresets",
    type: "string",
    default: "",
    where: "preset",
    label: "接管第三方预设的压缩后端",
    desc: "运行期引擎配置字段（位于引擎成员 `gokifu-compact.config.foreignPresets`，不是 `preset-…` 的 config，也不是 preset 顶层 config）。留空=只接管四个官方预设（标准 / PTC / 极简 / 创造）；填 `all` 接管所有声明了 compaction-basic 的第三方 preset，或填 id（逗号分隔，如 `preset-ops-ptc,preset-hub`；可省略 `preset-` 前缀）只接管指定的。覆盖写到机器级 patch（$DSH_HOME/cordis.patch.yml，宿主最后应用的一层）。**生效方式**：面板保存只写 `.pending`，不会直接改实时 preset，引擎也不会读取未应用的 `.pending`；需停机后运行目标 profile 已安装的 CLI：运行前先设置目标变量：`PROFILE` 取面板使用的 profile（即环境变量 `DSH_PROFILE`，未设置时默认 `desktop`）；`DSH_HOME` 未设置时用面板默认的 `~/.dsh`（实际值与面板不一致时请替换）。POSIX（bash/zsh）：`PROFILE=desktop; DSH_HOME=\"$HOME/.dsh\"; export PROFILE DSH_HOME`；Windows PowerShell：`$env:PROFILE = \"desktop\"; $env:DSH_HOME = \"$HOME\\.dsh\"`；Windows CMD：`set \"PROFILE=desktop\"` 与 `set \"DSH_HOME=%USERPROFILE%\\.dsh\"`。然后按终端运行：POSIX：`node \"$DSH_HOME/profiles/$PROFILE/node_modules/dsh-gokifu-compact/scripts/cli.mjs\" apply-pending-preset --write --profile \"$PROFILE\" --home \"$DSH_HOME\"`；PowerShell：`node \"$env:DSH_HOME\\profiles\\$env:PROFILE\\node_modules\\dsh-gokifu-compact\\scripts\\cli.mjs\" apply-pending-preset --write --profile \"$env:PROFILE\" --home \"$env:DSH_HOME\"`；CMD：`node \"%DSH_HOME%\\profiles\\%PROFILE%\\node_modules\\dsh-gokifu-compact\\scripts\\cli.mjs\" apply-pending-preset --write --profile \"%PROFILE%\" --home \"%DSH_HOME%\"`。应用（不走 `npx` 解析当前目录的包），再启动并正常退出一次，让退出钩子按实时 preset 写入/重算机器级覆盖，随后再次启动验证（关闭该项时，这次启动并正常退出用于撤销旧机器级覆盖）。停机时直接改实时 preset 文件则无需 apply-pending，但同样要启动并正常退出一次重算覆盖后再启动验证。**用户层显式配置优先级**：若当前 profile 的用户层 `cordis.patch.yml` 显式写了 `foreignPresets`，它优先于 bundle preset，面板会把它当作配置来源并拒绝改写该项（请直接修改该文件）。**共享同一 DSH_HOME 的多个 profile**：第三方覆盖段与自愈登记按 profile 归属（查看 `$DSH_HOME/cordis.patch.yml` 中的 `# gokifu-compact: 第三方覆盖归属 profile=` / `# gokifu-compact: 自愈登记归属 profile=`）。若 profile A 已写入覆盖，profile B 开启时不会写 B 请求的 preset，B 关闭也不会清除 A 的覆盖；只有归属 profile 能管理该开关。第三方插件升级后重跑一次即可重新对齐",
  },
]);

const BY_KEY = new Map(SCHEMA.map((entry) => [entry.key, entry]));

/** preset 里允许出现的 25 个键（**顺序即 `engineBlock()` 的模板顺序**，`maxTokens` 今天不在模板里）。 */
export const PRESET_KEYS = Object.freeze([
  "auto",
  "thresholdRatio",
  "firstFoldRatio",
  "headroomTokens",
  "retainRatio",
  "growthFloorTokens",
  "minFoldTokens",
  "autoBackfill",
  "autoArchiveBackfill",
  "summaryMode",
  "maxTokens",
  "summarizationProvider",
  "summarizationModel",
  "hotLedger",
  "hotLedgerMaxTokens",
  "hotLedgerMarkers",
  "hotLedgerReplace",
  "queryRecall",
  "transposition",
  "tier2After",
  "closeoutFold",
  "closeoutMinEvents",
  "closeoutTimeoutMs",
  "closeoutMaxFoldTokens",
  "foreignPresets",
]);

/** 透传给官方基类的 11 个同名键。 */
export const BASE_KEYS = Object.freeze([
  "thresholdRatio",
  "headroomTokens",
  "retainRatio",
  "retainTokens",
  "summarizationProvider",
  "summarizationModel",
  "maxTokens",
  "compactionRetries",
  "maxOverflowRetries",
  "modelPolicies",
  "auto",
]);

/** 单键描述（找不到返回 null）。 */
export function describe(key) {
  return BY_KEY.get(key) ?? null;
}

/** preset 可编辑键的默认值（UI 的 `DEFAULTS`；键序与 A2-4 之前逐键相同）。 */
export function configDefaults() {
  const out = {};
  for (const key of PRESET_KEYS) out[key] = describe(key).default;
  return out;
}

/** 中文名的展示顺序（与 A2-4 之前 ui.mjs 的 FIELD_LABELS 逐键同序）。 */
const LABEL_ORDER = Object.freeze([
  "auto",
  "thresholdRatio",
  "firstFoldRatio",
  "headroomTokens",
  "retainRatio",
  "growthFloorTokens",
  "minFoldTokens",
  "autoBackfill",
  // ★ C698：付费总闸进面板 —— 标签顺序里紧跟它替代的那个旧键，读者一眼能看出"新开关在哪"。
  "autoArchiveBackfill",
  "summaryMode",
  "maxTokens",
  "hotLedger",
  "hotLedgerMaxTokens",
  // ★ C252：**这里只放 preset 可编辑键**（= PRESET_KEYS）。引擎作用域的
  //   `hotLedgerMinEvents` / `hotLedgerMinFailureDelta` 曾经被顺手塞进来一条，
  //   于是 UI 的 label 表里有它、`configDefaults()` 里却没有 ⇒ 面板可能出现"有标签没值"的残项。
  //   两个引擎键都能写在 preset 的 `config:` 块里，但**不在这张 UI 表里**。
  "hotLedgerReplace",
  "hotLedgerMarkers",
  // ★ Q1-UI：面板开关 —— 与 `lib/client.js` 的 FIELDS label 必须逐字相同（`ui-config` 的门禁）。
  "queryRecall",
  "transposition",
  "tier2After",
  "closeoutFold",
  "closeoutMinEvents",
  "closeoutTimeoutMs",
  "closeoutMaxFoldTokens",
  "summarizationProvider",
  "summarizationModel",
  // ★ C709：接管第三方预设（默认空 = 不碰别人的预设）。面板可编辑、保存能写回。
  "foreignPresets",
]);

/** preset 可编辑键的中文名（UI 的 `FIELD_LABELS`）。 */
export function fieldLabels() {
  const out = {};
  for (const key of LABEL_ORDER) out[key] = describe(key).label;
  return out;
}

/* ───────────────────────────── 引擎侧 ───────────────────────────── */

function num(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function str(value, fallback) {
  return typeof value === "string" ? value : fallback;
}
function numberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 「原始配置 → 引擎生效配置」。
 *
 * 语义与 A2-4 之前的 `engine.mjs:resolveChess()` **逐键相同**：
 *   · 数字键：非有限数字 ⇒ 默认值；
 *   · 字符串键：非字符串 ⇒ 默认值；
 *   · 枚举键：不在枚举里 ⇒ 默认值；
 *   · 布尔键：`!== false` 语义（不是严格 boolean）；
 *   · `retainTokens`：**没有默认** —— 未提供就是 `undefined`（不是 0）；
 *   · 末尾修正：`retainRatio >= thresholdRatio` ⇒ 压到 `max(0.05, thresholdRatio − 0.05)`。
 *
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>} 19 个键（不含 `onLedgerBudget` —— 那是 engine 的注入位）
 */
export function resolveConfig(raw = {}) {
  const c = raw ?? {};
  const out = {
    summaryMode: describe("summaryMode").values.includes(c.summaryMode) ? c.summaryMode : describe("summaryMode").default,
    thresholdRatio: num(c.thresholdRatio, describe("thresholdRatio").default),
    firstFoldRatio: num(c.firstFoldRatio, describe("firstFoldRatio").default),
    headroomTokens: num(c.headroomTokens, describe("headroomTokens").default),
    retainRatio: num(c.retainRatio, describe("retainRatio").default),
    retainTokens: numberOrUndefined(c.retainTokens),
    summarizationProvider: str(c.summarizationProvider, describe("summarizationProvider").default),
    summarizationModel: str(c.summarizationModel, describe("summarizationModel").default),
    maxTokens: num(c.maxTokens, describe("maxTokens").default),
    growthFloorTokens: num(c.growthFloorTokens, describe("growthFloorTokens").default),
    minFoldTokens: num(c.minFoldTokens, describe("minFoldTokens").default),
    // ★ C524：默认开（只有显式 false 才关）
    autoBackfill: c.autoBackfill !== false,
    // ★ C698（用户选 (a)）：付费总闸 —— **只认字面 true**（与 engine.mjs 的 sanitize 同义），默认关。
    //   进面板 ≠ 默认打开：不写这一行，面板能写但引擎读不到，就又是"假 UI"。
    autoArchiveBackfill: c.autoArchiveBackfill === true,
    hotLedger: c.hotLedger !== false,
    hotLedgerMaxTokens: num(c.hotLedgerMaxTokens, describe("hotLedgerMaxTokens").default),
    // ★ C248：注入节流间隔（默认 40 = 旧行为）
    hotLedgerMinEvents: num(c.hotLedgerMinEvents, describe("hotLedgerMinEvents").default),
    hotLedgerMinFailureDelta: num(c.hotLedgerMinFailureDelta, describe("hotLedgerMinFailureDelta").default),
    hotLedgerMarkers: describe("hotLedgerMarkers").values.includes(c.hotLedgerMarkers) ? c.hotLedgerMarkers : describe("hotLedgerMarkers").default,
    hotLedgerTraceRoot: str(c.hotLedgerTraceRoot, describe("hotLedgerTraceRoot").default),
    hotLedgerReplace: c.hotLedgerReplace !== false,
    transposition: c.transposition !== false,
    tier2After: num(c.tier2After, describe("tier2After").default),
    closeoutFold: c.closeoutFold !== false,
    closeoutMinEvents: num(c.closeoutMinEvents, describe("closeoutMinEvents").default),
    closeoutTimeoutMs: num(c.closeoutTimeoutMs, describe("closeoutTimeoutMs").default),
    graphDir: str(c.graphDir, describe("graphDir").default),
    worldHashMaxFiles: num(c.worldHashMaxFiles, describe("worldHashMaxFiles").default),
    // ★ AX-01：默认 false 的开关 —— 只有字面 true 才开（`!== false` 语义在这里是反的，
    //   写成 `!== false` 会让 undefined / "true" / 1 全部把实验线打开）。
    factGuard: c.factGuard === true,
    // ★ Q1：默认 false 的开关 —— 同样只有**字面 true** 才开（理由同 factGuard）。
    queryRecall: c.queryRecall === true,
  };
  // 与 A2-4 之前 engine.mjs 的结尾修正逐字相同：保留尾部不得 ≥ 触发阈值。
  if (out.retainRatio >= out.thresholdRatio) out.retainRatio = Math.max(0.05, out.thresholdRatio - 0.05);
  return out;
}

/* ───────────────────────────── UI 侧 ───────────────────────────── */

const label = (key) => describe(key)?.label ?? key;

/**
 * 「preset 里写了什么 → 引擎实际生效什么」+ 逐键来源（default / preset / sanitized / adjusted）。
 *
 * 与 A2-4 之前 `ui.mjs:describeConfig()` **逐键相同**（注意：数字键只判「是不是有限数字」，
 * **不判范围** —— 范围只用于页面提交校验，这是既有行为，本刀不改）。
 */
/**
 * ★ C677：**面板要用的完整字段声明**（UI 声明下沉的 host 侧）。
 *
 * 为什么需要它：浏览器半现在手写一份 FIELDS（标签 / 类型 / step / min / max / 枚举），
 * 与 `SCHEMA` 是**两份真值** —— 实测已有 5 处范围不一致（3 处 host 更严 ⇒ 面板放行、保存即 400）。
 * 这里把面板需要的全部元数据**从 SCHEMA 派生**一次交给它：`fields` 一给，client 就不该再手写。
 *
 * 纪律：**只派生，不新增判断**。字段的形状必须与 SCHEMA 一一对应（测试钉住条数与键序）。
 */
export function describeFields() {
  return SCHEMA.map((entry) => ({
    key: entry.key,
    label: entry.label ?? entry.key,
    type: entry.type,
    where: entry.where ?? null,
    default: entry.default ?? null,
    // 数值域：区间原样交出（客户端据此设 min/max/step，不许自己拍）
    range: Array.isArray(entry.range) ? [entry.range[0], entry.range[1] === null ? null : entry.range[1]] : null,
    // 枚举域：可选值原样交出
    options: Array.isArray(entry.values) ? [...entry.values] : null,
    desc: entry.desc ?? "",
  }));
}

export function describeConfig(presetConfig = {}) {
  const src = presetConfig ?? {};
  const defaults = configDefaults();
  const effective = {};
  const origins = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const entry = describe(key);
    const raw = src[key];
    if (raw === undefined) {
      effective[key] = fallback;
      origins[key] = "default";
      continue;
    }
    let valid = true;
    if (entry.type === "number") valid = typeof raw === "number" && Number.isFinite(raw);
    else if (entry.type === "enum") valid = entry.values.includes(raw);
    else if (entry.type === "boolean") valid = typeof raw === "boolean";
    else valid = typeof raw === "string";
    effective[key] = valid ? raw : fallback;
    origins[key] = valid ? "preset" : "sanitized";
  }
  if (typeof effective.retainRatio === "number" && typeof effective.thresholdRatio === "number" && effective.retainRatio >= effective.thresholdRatio) {
    effective.retainRatio = Math.max(0.05, effective.thresholdRatio - 0.05);
    origins.retainRatio = "adjusted";
  }
  const unconfiguredKeys = Object.keys(defaults)
    .filter((key) => src[key] === undefined)
    .sort();
  return { effective, origins, unconfiguredKeys };
}

/**
 * 校验并规整页面提交的 patch（A2-4 之前叫 `ui.mjs:sanitizePatch()`，语义与文案逐字相同）。
 *
 * 两条硬规则：数字空串 ≠ 0；白名单外的键收集到 `skipped`（不静默丢由路由的 400 保证）。
 *
 * @returns {{patch: Record<string, any>, skipped: string[]}}
 */
/**
 * ★ C675：**配置面对外的版本号**（P3 第三张面）。
 *
 * 为什么需要：`SCHEMA` 的**键序**就是 preset 块里 `engine` 段的行序，也是面板渲染顺序 ——
 * 记忆侧与手写 preset 都依赖它。此前只有"单一来源"（好），但没有版本号：**改一格顺序都没人知道**。
 * 浏览器半/记忆侧拿到这个号，就能判断自己按哪一版布局解释（不认识就显式报错，而不是错位渲染）。
 *
 * 变更纪律：只加不改。新增键追加到末尾；删除或重排键必须让版本号 +1 并同步发布说明。
 */
/**
 * 配置面版本号（对外契约）。加键 = +1，删键/重排 = +1 并同步发布说明。
 * C709：2 → 3（新增 `foreignPresets`，追加在末尾 —— 不改动既有键序）。
 */
export const CONFIG_SCHEMA_VERSION = 3;

export function validatePatch(patch = {}) {
  const editable = new Set(Object.keys(configDefaults()));
  const out = {};
  const skipped = [];
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!editable.has(key)) {
      skipped.push(key);
      continue;
    }
    const entry = describe(key);
    if (entry.type === "number" && entry.range) {
      const raw = typeof value === "string" ? value.trim() : value;
      if (raw === null || raw === undefined || raw === "") throw new Error(`${label(key)} 不能为空`);
      let n;
      if (typeof raw === "number") n = raw;
      else if (typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw)) n = Number(raw);
      else throw new Error(`${label(key)} 必须是数字（收到 ${JSON.stringify(value)}）`);
      if (!Number.isFinite(n)) throw new Error(`${label(key)} 必须是有限数字`);
      const [min, max] = entry.range;
      if (n < min || n > max) throw new Error(`${label(key)} 超出范围 [${min}, ${max}]（收到 ${n}）`);
      // ★ C671：取整口径**由声明的区间决定，不许维护一份键名白名单**。
      //   旧写法把 `thresholdRatio` / `retainRatio` 写死成"保留三位小数"，其余一律 `Math.round` ——
      //   于是同样是小数的 `firstFoldRatio` 被静默取整：面板给 0.9（step 0.01、max 0.95，可达），
      //   落盘变成 `1`，**越界且不报错**（实测 `{"firstFoldRatio":0.9} => ok {"patch":{"firstFoldRatio":1}}`）。
      //   白名单的错法与本仓"UI 声明必须单一来源"同源：多一份手写清单，就多一处会对不上。
      const bound = (v) => typeof v === "number" && Number.isFinite(v) && !Number.isInteger(v);
      out[key] = bound(min) || bound(max) ? Math.round(n * 1000) / 1000 : Math.round(n);
      continue;
    }
    if (entry.type === "enum") {
      if (!entry.values.includes(value)) throw new Error(`${label(key)} 必须是 ${entry.values.join(" | ")}`);
      out[key] = value;
      continue;
    }
    if (entry.type === "boolean") {
      if (typeof value === "boolean") out[key] = value;
      else if (value === "true" || value === "false") out[key] = value === "true";
      else throw new Error(`${label(key)} 必须是 true / false（收到 ${JSON.stringify(value)}）`);
      continue;
    }
    out[key] = String(value ?? "");
  }
  return { patch: out, skipped };
}
