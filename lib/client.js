/**
 * client.js —— 「上下文压缩」详情页的浏览器半（客户端插件）
 *
 * 形态与官方 `@deepseek-ai/dsh-client-ui-*` 完全一致：一个 `window.__ModuleLoader__.load`
 * 工厂，导出 cordis 客户端插件（name/inject/apply）。注册两个槽位：
 *
 *   sidebar.panellist  → 左侧「插件 / 自动化任务」那一列下面的一条（图标 + 标签）
 *   main               → 点开后的整页（key 与 panellist 的 id 相同）
 *
 * 数据全部走 host 半注册的 `/gokifu/api`（见 src/ui.mjs），不依赖 Typert 的构建期生成物。
 * 只 require("react")：页面用原生元素 + 内联样式，不依赖 primitives 的具体 props 契约。
 *
 * ★ 面板信息架构：总览 / 折痕 / 配置三枚互斥 tab，复用官方自动化任务页的 filter chip。
 *   总览直接显示状态、今日投入产出与最近折痕；完整列表和配置只在各自 tab 挂载，不再使用折叠条。
 *   宽屏总览的状态/今日并排，最近折痕垂直列表；窄屏回单列。根容器 maxWidth 1600 + 居中。
 *   ② 滚动容器（P0 真实 bug）：宿主把页面塞进 `overflow:hidden` 的居中列，本页以前既没 height
 *      也没 overflow ⇒ 内容超高但滚不动（滚轮/滚动条全废）。现在根容器 height:100% + minHeight:0
 *      + boxSizing:border-box + overflowY:auto（双栏时也是**整页**滚动，两栏各自不滚）。
 *   ③ 焦点环：宿主 `data-input-modality=pointer` 下没有可见焦点。React inline style 不支持
 *      `:focus-visible` ⇒ 所有可交互元素统一经 `focusable()` 渲染，onFocus/onBlur 切 outline。
 *   ④ 摘要模型两级下拉：host 的 `state.models` = `{providers:[{provider,name,models:[{id,name,contextWindow}]}]}`；
 *      provider / model 两个键从自由文本改成 <select>（model 用 <optgroup> 按 provider 分组）；
 *      **目录为空/字段缺失时自动降级回自由文本**（否则新环境里根本配不了）。
 *   ⑤ 去掉假的 100 万窗口：进度条按选中模型的 contextWindow 算；拿不到 ⇒ 显示「—」并隐藏进度条。
 *
 * 测试策略（见 test/ui-layout.test.mjs）：本文件是 classic script（不是 ESM），
 * 布局/窗口来源/选项分组等**纯函数**通过 `exports.__testables` 暴露，测试用 `new Function("window", src)`
 * 加载后直接断言 —— 不渲染 React、不需要 DOM。
 */

window.__ModuleLoader__.load({
  id: "dsh-gokifu-compact",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
    const APPLY_SAFE_PROFILE_RE = /^[A-Za-z0-9._-]+$/;
    const windowsArgQuote = (value) => {
      const text = String(value ?? "");
      if (/^[A-Za-z0-9._:-]+$/.test(text)) return text; // CMD：不含空格的普通参数无需引号
      return '"' + text.replace(/"/g, "") + '"';
    };
    const powershellArgQuote = (value) => {
      // PowerShell 字面量单引号字符串：内部单引号翻倍，$ 不展开；普通标识参数可裸写。
      const text = String(value ?? "");
      if (/^[A-Za-z0-9._:-]+$/.test(text)) return text;
      return "'" + text.replace(/'/g, "''") + "'";
    };
    /** 暂存应用命令：PowerShell 与 CMD 分开引用（PowerShell 用单引号字面量防止 `$` 展开）。 */
    const applyPendingCommands = (profileValue, homeValue, platformValue) => {
      const profile = String(profileValue ?? "desktop");
      const home = typeof homeValue === "string" && homeValue !== "" ? homeValue : null;
      const profilePosix = APPLY_SAFE_PROFILE_RE.test(profile) ? profile : shellQuote(profile);
      const profileWin = APPLY_SAFE_PROFILE_RE.test(profile) ? profile : windowsArgQuote(profile);
      const profilePs = APPLY_SAFE_PROFILE_RE.test(profile) ? profile : powershellArgQuote(profile);
      // 按宿主平台拼接路径；POSIX 上目录名里的反斜杠不是分隔符。
      const sep = platformValue === "win32" ? "\\" : "/";
      const homePath = String(home ?? "~/.dsh").replace(/[\\/]+$/, "");
      // 直接执行目标 profile 中已安装版本的 CLI，避免 npx 按当前目录另解析一个版本。
      const installedCli = homePath + sep + ["profiles", profile, "node_modules", "dsh-gokifu-compact", "scripts", "cli.mjs"].join(sep);
      const posix = `node ${shellQuote(installedCli)} apply-pending-preset --write --profile ${profilePosix}${home !== null ? ` --home ${shellQuote(home)}` : ""}`;
      // CMD 直接执行时即使带双引号也会展开 %VAR%；没有可靠转义方式，遇到 % 就不提供 CMD 版本，
      // 明确引导用户改用 PowerShell，避免看似安全实际把路径改坏。
      const windowsUnsupported = profile.includes("%") || (home !== null && home.includes("%"));
      const windows = windowsUnsupported ? null : `node ${windowsArgQuote(installedCli)} apply-pending-preset --write --profile ${profileWin}${home !== null ? ` --home ${windowsArgQuote(home)}` : ""}`;
      const powershell = `node ${powershellArgQuote(installedCli)} apply-pending-preset --write --profile ${profilePs}${home !== null ? ` --home ${powershellArgQuote(home)}` : ""}`;
      return { posix, windows, powershell, windowsUnsupported };
    };

const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PANEL_ID = "gokifu-compact";
    const API = "/gokifu/api";

    /* ───────────────────────── 纯逻辑（可测，无 DOM 依赖） ───────────────────────── */

    /** 双栏断点（主人拍板）：视口 ≥1280px 双栏，否则单栏。 */
    const TWO_COLUMN_MIN_WIDTH = 1280;
    /** matchMedia 查询串（与断点同源，避免两处写死不同步）。 */
    const VIEWPORT_QUERY = `(min-width: ${TWO_COLUMN_MIN_WIDTH}px)`;

    /**
     * ★ U4 ④ 间距尺度：全站只有 4 / 8 / 12 / 16 四档（4px 网格）。
     * 为什么收敛：U2 时根容器 18、两栏 20、卡片内 8 是「几个数各自为政」，分区感不成体系，
     * 细看会觉得上/下/内三层的节奏对不上。现在：
     *   · 16 = 页面/分区级（根容器、两栏之间、两栏内部卡片之间）—— 原来 18/20 统一到 16；
     *   · 8  = 卡片内部行距（参数行、卡片内元素）；
     *   · 12 = 一行内的控件间距（按钮组、指标横排）；
     *   · 4  = 紧贴标题/说明的微间距（h1 与副标题、指标 label 与值）。
     * 测试会扫 styles 里所有 gap 值，只许落在这四档里（防以后又偷偷加 18/20/26 回来）。
     */
    const SPACING = Object.freeze({ section: 16, card: 8, inline: 12, micro: 4 });

    /**
     * ★ U4 ① 字段行窄屏断点：<600px 时「label + 220px 控件 + 120px 默认值」放不下
     * （600 - 左右 padding 56 = 544px 内容宽，再扣 220+120 只剩 ~200px 给中文 label，会折成多行）。
     * 600 也正好是常见移动端横屏/窄窗的分界，取它比 560/640 更直观。
     */
    const FIELD_STACK_BELOW_WIDTH = 600;

    /**
     * ★ U4 ① 字段行布局（纯函数，边界可测）：
     *   >=600px ⇒ 三列 [label | 控件 | 默认值]；
     *   <600px  ⇒ 单列两行（label 在上、控件在下，默认值变成第三行小字）。
     * 拿不到视口宽度（undefined/NaN）时按窄屏处理 —— 宁可两行也别把控件挤扁。
     * @param {number} viewportWidth
     * @returns {{stacked:boolean, style:object}}
     */
    function fieldGridFor(viewportWidth) {
      const usable = typeof viewportWidth === "number" && Number.isFinite(viewportWidth);
      const stacked = !(usable && viewportWidth >= FIELD_STACK_BELOW_WIDTH);
      const base = {
        display: "grid",
        minWidth: 0,
        // 官方 General selector row：16px 纵向间距、0.5px border-l2。
        // 来源：dsh-ui-official/structure/official-settings-tree.md:108-113。
        padding: "16px 0",
        borderBottom: "0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.12))",
      };
      return stacked
        ? { stacked: true, style: { ...base, gridTemplateColumns: "minmax(0, 1fr)", gap: SPACING.micro, alignItems: "start" } }
        : { stacked: false, style: { ...base, gridTemplateColumns: "1fr 220px 120px", gap: SPACING.card, alignItems: "center" } };
    }

    /**
     * 布局决策（纯函数，1279/1280 边界可测）。
     * @param {number} viewportWidth
     * @returns {"two-col"|"single-col"}
     */
    function layoutFor(viewportWidth) {
      return typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth >= TWO_COLUMN_MIN_WIDTH ? "two-col" : "single-col";
    }

    /** 焦点环样式（inline style 没有 :focus-visible）。 */
    const FOCUS_OUTLINE = "2px solid #4c8dff";
    const FOCUS_OUTLINE_OFFSET = "2px";

    /**
     * 焦点环事件（onFocus/onBlur 直接切 DOM style）。
     * 为什么不用 React state：每个输入各自一份 focused 状态会让 Field/按钮都多一层组件、
     * 而且失焦还原要考虑竞态；这里只改当前元素的内联 style，行为等价且不会丢。
     */
    function focusRing() {
      return {
        onFocus: (event) => {
          const el = event?.currentTarget;
          if (!el || !el.style) return;
          el.style.outline = FOCUS_OUTLINE;
          el.style.outlineOffset = FOCUS_OUTLINE_OFFSET;
        },
        onBlur: (event) => {
          const el = event?.currentTarget;
          if (!el || !el.style) return;
          el.style.outline = "none";
          el.style.outlineOffset = "";
        },
      };
    }

    /**
     * 统一渲染**可交互**原生控件并挂上焦点环（input / select / textarea / button 全部走这里，
     * 保证没有漏网的控件；测试会静态断言页面里不存在裸写的 input/select/button 元素）。
     */
    function focusable(tag, props, ...children) {
      return h(tag, { ...focusRing(), ...(props ?? {}) }, ...children);
    }

    /**
     * 规整宿主模型目录（U1 契约）：
     * `{providers:[{provider,name,models:[{id,name,contextWindow}]}]}` →
     * `[{provider, label, models:[{value,label,contextWindow}]}]`。
     * 语义：provider 必须有不空的 id；模型必须有不空的 id；**label 优先 name、缺了回退 id**；
     * contextWindow 只认正数，其余一律 null（不猜、不伪造）。
     * @param {any} models
     */
    function normalizeModelCatalog(models) {
      const providers = models && Array.isArray(models.providers) ? models.providers : [];
      const out = [];
      for (const provider of providers) {
        if (!provider || typeof provider.provider !== "string" || provider.provider === "") continue;
        const providerLabel = typeof provider.name === "string" && provider.name !== "" ? provider.name : provider.provider;
        const items = [];
        for (const model of Array.isArray(provider.models) ? provider.models : []) {
          if (!model || typeof model.id !== "string" || model.id === "") continue;
          const label = typeof model.name === "string" && model.name !== "" ? model.name : model.id;
          const contextWindow = typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : null;
          items.push({ value: model.id, label, contextWindow });
        }
        out.push({ provider: provider.provider, label: providerLabel, models: items });
      }
      return out;
    }

    /**
     * ★ C690：**数值域的 min/max 一律以 host 为准**（面板手写的只当兜底）。
     *
     * 为什么必须这样：面板手写的 min/max 与 `SCHEMA` 曾经有 **5 处不一致，其中 3 处 host 更严** ——
     * 面板放行、保存时 host 直接 400（`headroomTokens 800000 > 512000`、`closeoutMinEvents 0 < 1`、
     * `closeoutTimeoutMs 0 < 1000`）。用户看到的就是"填了不生效"。
     *
     * 判据（纯函数）：只覆盖面板**已有的键**的 `min`/`max`/`step`；标签、hint、`kind` 仍是面板的
     * （那是呈现决策）。host 没给 range（不可编辑 / 无界）时保持面板原值 —— 不猜。
     */
    function withHostRange(field, hostByKey) {
      if (!field || !hostByKey) return field;
      var host = hostByKey[field.key];
      if (!host || !Array.isArray(host.range)) return field;
      var lo = typeof host.range[0] === "number" ? host.range[0] : undefined;
      var hi = typeof host.range[1] === "number" ? host.range[1] : undefined;
      if (lo === undefined && hi === undefined) return field;
      var next = {};
      for (var k in field) if (Object.prototype.hasOwnProperty.call(field, k)) next[k] = field[k];
      if (lo !== undefined) next.min = lo;
      if (hi !== undefined) next.max = hi;
      // 步长跟域走：小数域给 0.01，整数域给 1 —— 否则"面板能选的值"与"host 认的值"永远对不上。
      var bound = lo !== undefined ? lo : hi;
      var frac = (lo !== undefined && lo % 1 !== 0) || (hi !== undefined && hi % 1 !== 0);
      if (next.kind === "number") next.step = frac ? 0.01 : next.step === undefined ? 1 : next.step;
      if (!frac && bound !== undefined && bound % 1 === 0) next.step = next.step === 0.01 ? 1 : next.step;
      return next;
    }

    /** 把 host 的 `state.fields` 索引成 `{key: descriptor}`。 */
    function fieldsByKey(state) {
      var list = state && Array.isArray(state.fields) ? state.fields : [];
      var map = {};
      for (var i = 0; i < list.length; i += 1) {
        var d = list[i];
        if (d && typeof d.key === "string") map[d.key] = d;
      }
      return map;
    }

    /**
     * 模型目录是否可用于两级下拉（为空 ⇒ 降级自由文本输入）。
     * @param {any} models
     * @returns {boolean}
     */
    function modelsAvailable(models) {
      return normalizeModelCatalog(models).length > 0;
    }

    /**
     * 两级下拉的分组数据（供 <optgroup>）：`[{provider, label, models:[{value,label,contextWindow}]}]`。
     * @param {any} models
     */
    function modelGroups(models) {
      return normalizeModelCatalog(models);
    }

    /**
     * ⑤ 进度条分母的真实来源（不再写死 1000000）：
     *   ① 当前选中的 provider+model 命中且有 contextWindow ⇒ 用它；
     *   ② 否则取模型目录里**第一个**有 contextWindow 的模型；
     *   ③ 都拿不到 ⇒ null（调用方显示「—」并隐藏进度条，绝不除以假数）。
     * @param {any} models
     * @param {string} provider
     * @param {string} model
     * @returns {number|null}
     */
    function resolveWindowTokens(models, provider, model) {
      const groups = normalizeModelCatalog(models);
      const pickedProvider = groups.find((group) => group.provider === provider);
      const picked = pickedProvider ? pickedProvider.models.find((item) => item.value === model) : null;
      if (picked && picked.contextWindow !== null) return picked.contextWindow;
      for (const group of groups) {
        for (const item of group.models) {
          if (item.contextWindow !== null) return item.contextWindow;
        }
      }
      return null;
    }

    /**
     * ★ U4 ② 长模型名截断的兜底：provider 下拉的悬停 title（完整显示名；缺了回退 id）。
     * @returns {string} 未命中/未选 ⇒ ""（调用方回退到原始值/占位文案）
     */
    function describeProviderSelection(models, provider) {
      const group = normalizeModelCatalog(models).find((item) => item.provider === provider);
      return group ? group.label : "";
    }

    /**
     * ★ U4 ② 同上：model 下拉的悬停 title（name + 窗口，完整显示全名）。
     * @returns {string} 未命中 ⇒ ""
     */
    function describeModelSelection(models, provider, model) {
      const group = normalizeModelCatalog(models).find((item) => item.provider === provider);
      // ⚠ find 没命中返回 undefined（不是 null）：这里必须归一，否则「preset 里存着已下架的模型」
      // 会让 title 计算直接抛错（整页白屏）。U4 自测时真踩到过。
      const item = group ? group.models.find((entry) => entry.value === model) ?? null : null;
      if (item === null) return "";
      return item.contextWindow === null ? item.label : `${item.label}（${fmt(item.contextWindow)} tok）`;
    }

    /**
     * ★ U4 ③ 标题行的当前 profile：只读 host 已经给的字段（health.profile 优先，其次 state.profile），
     * 都不给就 "—"。**不新增 host 接口**。
     * @returns {string}
     */
    function profileLabel(state, health) {
      const name = health?.profile ?? state?.profile;
      return typeof name === "string" && name !== "" ? name : "—";
    }

    /* ───────────────────── 首屏分级 / 固定阈值档位（纯函数，可测） ───────────────────── */

    /**
     * 总览 tab 摆状态、今日、最近折痕与运行诊断/操作；完整列表与配置分别在折痕/配置 tab 互斥挂载。
     * 普通总览最近 5 条；更新横幅出现时收回到 3 条。宽屏状态/今日并排，为 tab strip 留出首屏高度。
     */
    const RECENT_FOLD_LIMIT = 5;
    const RECENT_FOLD_LIMIT_WITH_UPDATE = 3;
    const COMMON_FIELD_KEYS = Object.freeze(["thresholdRatio", "summaryMode", "summarizationProvider", "summarizationModel"]);

    /**
     * 固定档位保留现行默认值 45%，否则「恢复默认」会造出一个面板自己都不接受的值。
     * 50/65/75/85% 提供从较早折叠到较晚折叠的明确选择，不再暴露自由数字输入。
     */
    const THRESHOLD_TIERS = Object.freeze([0.45, 0.5, 0.65, 0.75, 0.85]);

    /** 返回固定档位的 canonical 字符串；任何非档位值（包括 0.51、"0.51"）都返回空串。 */
    function thresholdTierValue(value) {
      const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
      const tier = THRESHOLD_TIERS.find((candidate) => candidate === numeric);
      return tier === undefined ? "" : String(tier);
    }

    /** 保存前的最后一道客户端闸门：阈值只要出现在 patch 里，就只能是固定档位。 */
    function thresholdPatchForSave(patch) {
      if (!Object.prototype.hasOwnProperty.call(patch ?? {}, "thresholdRatio")) return { ok: true, patch: { ...(patch ?? {}) } };
      const selected = thresholdTierValue(patch.thresholdRatio);
      if (selected === "") return { ok: false, error: "压缩阈值只能选择固定档位：45% / 50% / 65% / 75% / 85%" };
      return { ok: true, patch: { ...patch, thresholdRatio: Number(selected) } };
    }

    /**
     * 用户第一眼要确认的是「压缩是否在正常工作」，不是 22 个参数。
     * 未接管/关闭自动压缩 = 未启用；后端冲突、host 错误或今日输出截断 = 出错；其余 = 正常。
     * 输入裁切与历史截断状态未知都保留计数，但不等同于当前后端故障；真实错误仍然报红。
     */
    function compressionStatus(state, error) {
      if (state === null || state === undefined) {
        return error ? { kind: "error", label: "出错", hint: "host 状态读取失败" } : { kind: "loading", label: "检查中", hint: "正在读取压缩状态" };
      }
      if (error) return { kind: "error", label: "出错", hint: "状态刷新失败 · 显示旧数据" };
      const health = state.health;
      if (typeof state.error === "string" && state.error !== "") return { kind: "error", label: "出错", hint: state.error };
      if (health?.singleInstance === false) return { kind: "error", label: "出错", hint: "存在多个压缩后端" };
      if (health?.installed === false || health?.mounted !== true) return { kind: "disabled", label: "未启用", hint: "插件未安装或未接管" };
      if (state.config?.auto === false) return { kind: "disabled", label: "未启用", hint: "自动压缩已关闭" };
      const truncated = Number(state.today?.truncated) || 0;
      const inputTruncated = Number(state.today?.inputTruncated) || 0;
      const truncatedUnknown = Number(state.today?.truncatedUnknown) || 0;
      if (truncated > 0) return { kind: "error", label: "出错", hint: `输出截断 ${truncated} · 输入裁切 ${inputTruncated}` };
      const observations = [];
      if (inputTruncated > 0) observations.push(`输入裁切 ${inputTruncated}`);
      if (truncatedUnknown > 0) observations.push(`截断状态未知 ${truncatedUnknown} · 未知不等于未截断`);
      const suffix = observations.length > 0 ? ` · ${observations.join(" · ")}` : "";
      return { kind: "normal", label: "正常", hint: `已接管 · 自动压缩开启${suffix}` };
    }

    /**
     * 旧版总览的高度审计口径。保留给既有布局回归；当前简化总览使用 estimateSimpleOverviewHeight。
     */
    function estimateFirstScreenHeight({ foldCount, updateBanner = true } = {}) {
      // 与 Page 的实际 slice 共用同一组上限：横幅出现时不能仍按普通总览的 5 行估算。
      const foldLimit = updateBanner ? RECENT_FOLD_LIMIT_WITH_UPDATE : RECENT_FOLD_LIMIT;
      const visibleFolds = Math.max(0, Math.min(foldLimit, Number(foldCount ?? foldLimit) || 0));
      const header = 46;
      const tabs = 28;
      const status = 112;
      const today = 112;
      // 总览折痕每行只有 foldMain 一行：官方16px纵padding + 19px trigger + 边框（向上取52）。
      // 标题 + N 行会产生 N 个卡片 gap，不能只算标题后的第一个（只读复核抓过这个漏算）。
      const foldGaps = visibleFolds * SPACING.card;
      const foldRow = 52;
      const foldCard = visibleFolds === 0 ? 24 + 1 + 20 + SPACING.card + 18 : 24 + 1 + 20 + foldGaps + visibleFolds * foldRow;
      // 宽屏状态/今日同排；它们与最近折痕之间只有一个16px分区间距。
      const summary = Math.max(status, today);
      const overview = summary + SPACING.section + foldCard;
      const banner = updateBanner ? 58 : 0;
      // page 的 flex gap：无横幅=header/tabs/overview三节点两个gap；有横幅则四节点三个gap。
      const pageGaps = SPACING.section * (updateBanner ? 3 : 2);
      const total = 48 + header + tabs + banner + pageGaps + overview;
      const availableHeight = 720;
      return { viewport: "1280x720", availableHeight, foldLimit, visibleFolds, header, tabs, status, today, summary, foldCard, foldGaps, foldRow, overview, banner, pageGaps, total, utilization: total / availableHeight, fits: total <= availableHeight };
    }

    /** 当前简化总览：状态/今日一排，折痕与健康/补账一排；宽屏每张卡只占半宽。 */
    function estimateSimpleOverviewHeight({ foldCount, updateBanner = false } = {}) {
      const foldLimit = updateBanner ? RECENT_FOLD_LIMIT_WITH_UPDATE : RECENT_FOLD_LIMIT;
      const visibleFolds = Math.max(0, Math.min(foldLimit, Number(foldCount ?? foldLimit) || 0));
      const summary = 71; // 24 padding + 1 border + 20 title + 8 gap + 18 单行内容
      const foldRow = 28; // compact 行：8 padding + 19 内容 + 1 border
      const foldCard = visibleFolds === 0 ? 71 : 24 + 1 + 20 + visibleFolds * SPACING.card + visibleFolds * foldRow;
      const health = 71;
      const latest = 18;
      const update = 36;
      const backfill = 159; // 旧卡 + 一行 provider/model 选择器（36px + 8px gap）
      const side = health + latest + update + backfill + 3 * SPACING.section;
      const body = Math.max(foldCard, side);
      const overview = summary + SPACING.section + body;
      const banner = updateBanner ? 58 : 0;
      const pageGaps = SPACING.section * (updateBanner ? 3 : 2);
      const total = 48 + 46 + 28 + banner + pageGaps + overview;
      const availableHeight = 720;
      return { viewport: "1280x720", availableHeight, cardColumns: 2, visibleFolds, summary, foldRow, foldCard, side, overview, banner, pageGaps, total, utilization: total / availableHeight, fits: total <= availableHeight };
    }

    /* ───────────────────── 版本检查（U5）：host 的结果 → 展示文本（纯函数，可测） ───────────────────── */

    /**
     * 「检查更新」的状态文案。
     * host 的契约：`{ current, latest, publishedAt, hasUpdate, command, error, cachedAt }`，
     * **检查失败是正常返回值**（`ok:true` + `error`），不是异常 —— 这里只把它翻成一句人话。
     * @param {any} update
     * @returns {"未检查"|"检查失败"|"未知"|"有新版本"|"已是最新"}
     */
    function updateStatusText(update) {
      if (update === null || update === undefined) return "未检查";
      if (typeof update.error === "string" && update.error !== "") return "检查失败";
      if (typeof update.latest !== "string" || update.latest === "") return "未知";
      if (update.hasUpdate === true) return "有新版本";
      // ★ C428：`hasUpdate:false` 有**三种**原因。C394 已经在服务端给出 `relation`，
      //   但界面一直把它全当"已是最新" —— 而真机上本地 1.17.6 比 registry 1.17.5 **更新**。
      const current = typeof update.current === "string" && update.current !== "" ? update.current : "?";
      if (update.relation === "ahead") return `本地更新（${current} > registry ${update.latest}）`;
      if (update.relation === "same") return "已是最新";
      // 没有 relation（旧服务端）：字面相等才能说"已是最新"，否则中立陈述两个版本号
      if (current === update.latest) return "已是最新";
      return `本地 ${current} / registry ${update.latest}`;
    }

    /**
     * 顶部横幅的整句文案；不满足条件给空串（调用方据此决定渲不渲染横幅）。
     * 只陈述事实（哪一版、当前哪一版），不含任何行动指导。
     * @param {any} update
     * @returns {string}
     */
    function updateBannerText(update) {
      if (update === null || update === undefined || update.hasUpdate !== true) return "";
      const latest = typeof update.latest === "string" && update.latest !== "" ? update.latest : "?";
      const current = typeof update.current === "string" && update.current !== "" ? update.current : "?";
      return `有新版本 ${latest}（当前 ${current}）`;
    }

    /** 升级命令（profile 与版本都由 host 拼好）；拿不到 ⇒ 空串（按钮不出现）。 */
    function updateCommandText(update) {
      return typeof update?.command === "string" ? update.command : "";
    }

    /**
     * ★ C234：补账结果 → 给人看的几行（纯函数）。
     * dryRun 给的是「谁欠多少」，真跑给的是「补完几个 / 折叠几个 / 失败几个」。
     * 一律**只陈述事实**，不写"建议你…"（仓库有 boundary-audit 门禁扫这类句式）。
     */
    /**
     * ★ C239：折叠成本估算怎么显示。价目来自 DeepSeek 官方页（deepseek-flash 低峰），
     * 所以**必须写「估算」**——价目会变，且不含宿主侧的 system/tools 开销。
     * @returns {string} `$0.032` / `$1.06` / `—`（没有数据就不编 0）
     */
    /**
     * ★ C267：上次摘要**到底用了谁**。
     * 为什么要显示：C242 之后「永久性错误 ⇒ 强制走规则摘要」是一条真实路径，
     * 而规则摘要意味着**这次压缩没有模型参与**（质量不同）。用户在面板上应该看得见，不用等 doctor。
     * @returns {{value:string, hint:string}}
     */
    function summaryRouteText(lastUsage) {
      if (!lastUsage || typeof lastUsage !== "object") return { value: "—", hint: "还没有 fold" };
      const model = typeof lastUsage.model === "string" ? lastUsage.model : "";
      const provider = typeof lastUsage.provider === "string" ? lastUsage.provider : "";
      // 规则摘要的记账哨兵：provider=chess-context / model=rules（见 engine.summarize 的规则分支）
      if (model === "rules" || provider === "chess-context") {
        return { value: "规则（无模型）", hint: "这次压缩没有调用模型：要么 summaryMode=rules，要么模型路径失败后兜底" };
      }
      if (model === "") return { value: "未知", hint: "foldMark 里没有 route（旧版本写的）" };
      return { value: model.split("/").at(-1) || model, hint: provider === "" ? "provider 未记录" : `provider: ${provider}` };
    }

    function costText(today, detailed = true) {
      const usd = Number(today?.costUsd);
      if (!Number.isFinite(usd) || usd <= 0) return "—";
      const known = Number(today?.costKnown) || 0;
      const shown = usd >= 0.1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
      if (!detailed) return shown;
      // ★ C453：按**每次折叠发生的时刻**计价（C452 的峰谷两档）。有高峰折叠时要标出来 ——
      //   否则用户会纳闷"今天怎么比昨天贵一倍"，而答案是"你今天在 9–12 点干活"。
      const peak = Number(today?.peakFolds) || 0;
      const peakNote = peak > 0 ? ` · ${peak} 次按高峰价` : "";
      return known > 0 ? `${shown}（${known} 次有 usage${peakNote}）` : `${shown}${peakNote}`;
    }

    /**
     * ★ C263：把两批补账结果**合并**（面板一次点击自动跑多批，每批仍然有界）。
     * 纯函数：`done/folded/failed` 相加，`results` 拼接，`due` 取**最后一批**（服务端每次都会重算欠账），
     * `total` 相加（面板文案里的"补完 X / Y"是"这一轮一共处理了几个"）。
     */
    function mergeBackfill(acc, batch) {
      if (!batch || typeof batch !== "object") return acc;
      if (acc === null) return { ...batch, results: Array.isArray(batch.results) ? [...batch.results] : [] };
      if (batch.ok === false) return { ...acc, error: batch.error ?? batch.code ?? "补账失败" };
      return {
        ...acc,
        ok: acc.ok !== false && batch.ok !== false,
        due: Number.isFinite(Number(batch.due)) ? Number(batch.due) : acc.due,
        total: (Number(acc.total) || 0) + (Number(batch.total) || 0),
        done: (Number(acc.done) || 0) + (Number(batch.done) || 0),
        folded: (Number(acc.folded) || 0) + (Number(batch.folded) || 0),
        failed: (Number(acc.failed) || 0) + (Number(batch.failed) || 0),
        results: [...(Array.isArray(acc.results) ? acc.results : []), ...(Array.isArray(batch.results) ? batch.results : [])],
      };
    }

    /** 有 provider 但零有效 model 时也必须退回自由文本，不能给用户一个空弹层。 */
    function backfillCatalogAvailable(models) {
      return modelsAvailable(models) && modelGroups(models).some((group) => Array.isArray(group.models) && group.models.length > 0);
    }

    /** 一次点击的独立模型路由；只填一半时不拼出错路由，而是完整跟随当前路由。 */
    function backfillSubagentRequest(route) {
      const provider = String(route?.summarizationProvider ?? "").trim();
      const model = String(route?.summarizationModel ?? "").trim();
      const explicit = provider !== "" && model !== "";
      return {
        action: "backfill-subagent",
        summarizationProvider: explicit ? provider : "",
        summarizationModel: explicit ? model : "",
      };
    }

    function backfillLines(data) {
      if (!data || typeof data !== "object") return [];
      if (typeof data.error === "string" && data.error !== "") return [`失败：${data.error}`];
      if (data.subagent === true || data.dispatched === true || typeof data.childId === "string") {
        if (data.dispatched !== true) return [typeof data.report === "string" && data.report !== "" ? data.report : "本次没有派生补折子代理"];
        const id = String(data.childId ?? "未知");
        const provider = typeof data.provider === "string" && data.provider !== "" ? data.provider : "当前 provider";
        const model = typeof data.model === "string" && data.model !== "" ? data.model : "当前 model";
        const head = data.ok === true ? `补折子代理 ${id} 已完成 · ${provider}/${model}` : `补折子代理 ${id} 未确认成功 · ${provider}/${model}`;
        return typeof data.report === "string" && data.report !== "" ? [head, data.report] : [head];
      }
      if (data.dryRun === true) {
        const items = Array.isArray(data.items) ? data.items : [];
        const lines = [`欠账 ${fmt(data.due ?? 0)} 个会话（扫了 ${fmt(data.scanned ?? 0)} 个）`];
        // ★ C287：尾巴估算超过常见模型窗口就**先说出来** —— 否则用户点下去会白等十几分钟再失败。
        //   150k 是保守阈值（多数 provider 的窗口在 128k~200k），宁可早提醒。
        const BIG_TAIL_TOKENS = 150_000;
        for (const item of items.slice(0, 8)) {
          const est = Number(item?.estTokens);
          // ★ C290：C289 之后超限不再是"会失败"，而是**自动分段折**（每段 ≤150k tok、单次最多 6 段）——
          //   文案必须跟着改，否则用户会以为这个会话注定补不上。
          const big = Number.isFinite(est) && est > BIG_TAIL_TOKENS ? ` ⚠ 估约 ${(est / 1000).toFixed(0)}k tok，会分成多段折` : "";
          lines.push(`${String(item?.sessionId ?? "").slice(0, 18)} · 尾巴 ${fmt(item?.tail ?? 0)} 事件${big}`);
        }
        if (items.length > 8) lines.push(`…另有 ${fmt(items.length - 8)} 个`);
        if (items.length === 0) lines.push("没有欠账：已归档的会话都已经压过");
        else {
          // ★ C285：官方口径（C284）—— 缓存闲置几小时到几天会自动清空。
          //   补账的对象都是**闲置的归档会话** ⇒ 每个会话的第一次折叠是**冷缓存**，按全额输入计费。
          //   不写这句，用户点下去会以为跟平时一样便宜（平时 98% 命中）。
          // ★ C286：把「大概多少钱」算出来 —— 每个会话的 estTokens 由服务端按**本会话历史 tokens/事件**估的，
          //   再按冷缓存全额输入价（$0.15/M，见 PRICE_USD_PER_MTOK）折算。没有估值的会话不计入，并说明有几个没估。
          const known = items.filter((it) => Number.isFinite(Number(it?.estTokens)) && Number(it.estTokens) > 0);
          const totalTokens = known.reduce((sum, it) => sum + Number(it.estTokens), 0);
          if (known.length > 0) {
            const usd = (totalTokens * 0.15) / 1e6;
            lines.push(
              `预计输入约 ${(totalTokens / 1e6).toFixed(2)} M tok ≈ $${usd >= 0.1 ? usd.toFixed(2) : usd.toFixed(3)}（冷缓存全额价；` +
                `${known.length} 个会话可估${known.length < items.length ? `，另 ${items.length - known.length} 个没有历史 fold 估不了` : ""}）`,
            );
          }
          const bigCount = items.filter((it) => Number.isFinite(Number(it?.estTokens)) && Number(it.estTokens) > BIG_TAIL_TOKENS).length;
          if (bigCount > 0) {
            // ★ C287：**别让用户白花钱**。实测本机 11/11 个可估欠账全部超过 150k tok ⇒ 一次性折叠必然超窗口。
            lines.push(
              `其中 ${bigCount} 个尾巴过大，会**自动分段折叠**（每段 ≤150k tok、单次最多 6 段；装不下就再点一次继续）`,
            );
          }
          lines.push("补账跑的是**冷缓存**（归档会话闲置后缓存已清空）⇒ 每个会话的折叠按全额输入价计费，比平时贵得多");
        }
        // ★ C420：服务端从 C392 就开始返回 `warnings`（「哪几个会超时」），
        //   但**界面一直没显示** —— 算了不显示，等于没算。这里把它们打出来。
        if (Array.isArray(data.warnings) && data.warnings.length > 0) {
          for (const w of data.warnings.slice(0, 3)) lines.push(`⚠ ${String(w)}`);
        }
        // ★ C420：C417 的 `applied`（真正生效的参数）也要可见 —— 参数被忽略时，
        //   用户需要从界面上看出来，而不是去读 JSON。
        const applied = data.applied;
        if (applied && typeof applied === "object" && Array.isArray(applied.sessionIds) && applied.sessionIds.length > 0) {
          lines.push(`本次只处理你指定的 ${fmt(applied.selected ?? applied.sessionIds.length)} 个会话`);
        }
        return lines;
      }
      // ★ C258：失败时**点名**是哪些会话、为什么 —— 只写"失败 3"用户没法处理。
      const head = `补完 ${fmt(data.done ?? 0)} / ${fmt(data.total ?? 0)}（真折叠 ${fmt(data.folded ?? 0)}；失败 ${fmt(data.failed ?? 0)}）`;
      // ★ C259：本次只处理了前 N 个（服务端按 limit 截断）⇒ 明确告诉用户"还剩多少"
      const rest = Number.isFinite(Number(data.due)) ? Math.max(0, Number(data.due) - (Number(data.total) || 0)) : 0;
      const restLine = rest > 0 ? `还有 ${fmt(rest)} 个没补 —— 再点一次「开始补账」继续` : null;
      const failed = (Array.isArray(data.results) ? data.results : []).filter((r) => r && r.ok !== true && r.skipped === undefined);
      if (failed.length === 0) return restLine === null ? [head] : [head, restLine];
      const lines = [head];
      for (const r of failed.slice(0, 5)) {
        lines.push(`✗ ${String(r.sessionId ?? "").slice(0, 18)} · ${String(r.error ?? "未知原因").slice(0, 80)}`);
      }
      if (failed.length > 5) lines.push(`…另有 ${fmt(failed.length - 5)} 个失败`);
      if (restLine !== null) lines.push(restLine);
      return lines;
    }

    /** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`；没有/非法 ⇒ ""（页面显示 —）。 */
    function formatTimestamp(iso) {
      if (typeof iso !== "string" || iso === "") return "";
      const at = Date.parse(iso);
      if (Number.isNaN(at)) return "";
      const date = new Date(at);
      const pad = (value) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    /** 折痕时刻同时兼容落盘的毫秒数与 ISO 字符串；精确到秒，非法值不猜。 */
    function formatFoldTimestamp(at) {
      const epoch = typeof at === "number" && Number.isFinite(at) ? at : typeof at === "string" && at !== "" ? Date.parse(at) : Number.NaN;
      if (Number.isNaN(epoch)) return "—";
      const date = new Date(epoch);
      const pad = (value) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    /** 两种语义必须分开：归档补账 ≠ 在线压力折叠；其它 trigger 保留原名。 */
    function foldTriggerInfo(trigger) {
      if (trigger === "archive-offline") return { kind: "archive-offline", label: "归档补账（archive-offline）", meaning: "已归档会话的离线补折" };
      if (trigger === "pressure") return { kind: "pressure", label: "实时压力折叠（pressure）", meaning: "在线上下文达到压力阈值" };
      return { kind: "other", label: typeof trigger === "string" && trigger !== "" ? trigger : "未知 trigger", meaning: "未分类的折叠来路" };
    }

    function foldUsageText(usage) {
      if (usage === null || typeof usage !== "object") return "";
      return `输入 ${fmt(usage.inputTokens)} / 输出 ${fmt(usage.outputTokens)} / 总计 ${fmt(usage.totalTokens)} tok`;
    }

    function foldCompletionText(mark) {
      const truncated = mark?.truncated === true ? "是" : mark?.truncated === false ? "否" : "未知";
      const finishReason = typeof mark?.finishReason === "string" && mark.finishReason !== "" ? mark.finishReason : "—";
      return `截断：${truncated} · finishReason：${finishReason}`;
    }

    /* ───────────────────────── 网络 ───────────────────────── */

    async function callApi(action, extra) {
      const res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, ...(extra ?? {}) }),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`host 返回了非 JSON（${res.status}）：${text.slice(0, 120)}`);
      }
      if (!res.ok || json.error) {
        const error = new Error(json.error ?? `HTTP ${res.status}`);
        if (typeof json.code === "string") error.code = json.code;
        if (json.canReloadLive === true) error.canReloadLive = true;
        if (typeof json.pendingRecoveryVersion === "string") error.pendingRecoveryVersion = json.pendingRecoveryVersion;
        if (Array.isArray(json.skipped)) error.skipped = json.skipped;
        error.status = res.status;
        throw error;
      }
      return json;
    }

    /**
     * ★ U5「检查更新」专用请求（**故意不复用 callApi**）：
     * 检查失败对 host 是**正常返回** —— `{ ok:true, latest:null, hasUpdate:false, error:"…" }`；
     * 而 callApi 见到 `error` 就抛，那样面板只剩一行红字，
     * 「当前版本 / 最新版本 / 上次检查时间」全都没了。所以这里只认 HTTP 状态。
     */
    async function requestUpdate(refresh) {
      const res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "update", refresh: refresh === true }),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`host 返回了非 JSON（${res.status}）：${text.slice(0, 120)}`);
      }
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      return json;
    }

    /* ───────────────────────── 小工具 ───────────────────────── */

    const fmt = (n) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString() : "—");
    const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? `${Math.round(v * 1000) / 10}%` : "—");

    /* ───────────────────────── 样式 ───────────────────────── */

    /**
     * 根容器（★ U2 ②）：宿主把 main 槽位塞进 `overflow:hidden` 的居中列，
     * 没有 height/minHeight:0/overflow 时内容超高但**滚不动**（P0）。
     * 所以这里必须是「整页滚动容器」：height:100% + minHeight:0 + boxSizing:border-box + overflowY:auto。
     * maxWidth 1600 + margin auto：宽屏不再挤在 980px 左对齐。
     */
    const PAGE_STYLE = {
      padding: "24px 28px",
      display: "flex",
      flexDirection: "column",
      gap: SPACING.section,
      width: "100%",
      maxWidth: "1600px",
      margin: "0 auto",
      height: "100%",
      minHeight: 0,
      boxSizing: "border-box",
      overflowY: "auto",
      overflowX: "hidden",
      color: "inherit",
      // 官方页面底色（design/css/gokifu.css:22）。宿主里 --dsw-alias-bg-base 已定义；
      // 拿不到时透明，仍继承宿主底色 —— 不会画出一块突兀的白。
      background: "var(--dsw-alias-bg-base, transparent)",
    };

    /** ★ U2 ① 两栏 grid（双栏时**整页**滚动，两栏不各自加 overflow）。 */
    const COLUMNS_STYLE = {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 1fr)",
      gap: SPACING.section,
      alignItems: "start",
    };
    const COLUMN_STYLE = { display: "flex", flexDirection: "column", gap: SPACING.section, minWidth: 0 };
    /** 左栏 = 一级状态、今日投入产出、最近5条折痕（更新横幅出现时3条）。 */
    const COLUMN_LEFT_STYLE = { ...COLUMN_STYLE, gridColumn: "1", gridRow: "1" };
    /** 右栏 = 默认收起的二级完整列表/常用配置与三级高级区。 */
    const COLUMN_RIGHT_STYLE = { ...COLUMN_STYLE, gridColumn: "2", gridRow: "1" };

    const styles = {
      page: PAGE_STYLE,
      columns: COLUMNS_STYLE,
      column: COLUMN_STYLE,
      columnLeft: COLUMN_LEFT_STYLE,
      columnRight: COLUMN_RIGHT_STYLE,
      // ★ U4 ④：标题行改成左右两段（左：标题+副标题；右：profile），宽屏右上方不再是空的。
      header: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: SPACING.section, flexWrap: "wrap" },
      headerText: { display: "flex", flexDirection: "column", gap: SPACING.micro, minWidth: 0 },
      headerMeta: { display: "flex", alignItems: "baseline", gap: SPACING.card, flexShrink: 0 },
      h1: { fontSize: "20px", fontWeight: 600, margin: 0, display: "flex", alignItems: "center", gap: SPACING.card },
      // 次要文字用**令牌**而不是 opacity：opacity 在深色主题下会把灰字压成「糊」，两套主题对不上。
      sub: { fontSize: "12px", lineHeight: "18px", margin: 0, color: "var(--dsw-alias-label-secondary, #61666b)" },
      // 官方 Models/Agent preset 卡片：0.5px settings stroke/fill、radius-xl、12/14。
      // 来源：dsh-ui-official/structure/official-settings-tree.md:164-170,219-223。
      card: { border: "0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3, rgba(127,127,127,0.25)))", borderRadius: "var(--dsw-radius-xl, 16px)", background: "var(--dsw-alias-settings-card-fill, transparent)", padding: "12px 14px", display: "flex", flexDirection: "column", gap: SPACING.card },
      // 官方 inventory group title：13/20/500（official-settings-tree.md:204）。
      cardTitle: { fontSize: "13px", lineHeight: "20px", fontWeight: 500 },
      // 卡片头两端对齐（design/css/gokifu.css:128-133 .gk-card__head）：标题在左、状态 pill 在右。
      // styles.actions 是「居左排一行」，放在这里会让 pill 紧贴标题。
      cardHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: SPACING.inline },
      // 官方自动化任务 TaskManagerPage 的 filterTabs/filterTab/filterTabActive，几何与令牌逐项复用。
      // 结构：tmp/settings-gap/official/packages/client/ui-schedule/src/client/TaskManagerPage.tsx:222-235
      //   sha256=32865e3944d5c2496fa39129292194ac0e61560a128884d53491ff86cec10971。
      // 样式：同目录 TaskManagerPage.module.css:143-189，sha256=d63194b333bf9887972822883b546147697db01641838f5f398b42bcaff5d6f2；
      // 安装态素材：tmp/asar-css/070__TaskManagerPage.module.css.mjs.css:1，sha256=332535c3a63218bc3e4d57099c2898edd370fb8aa1ec7532ab781ce9c6ef0247。
      tabBar: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 12px" },
      tab: { display: "inline-flex", flex: "none", alignItems: "center", height: "28px", padding: "0 10px", border: 0, borderRadius: "14px", background: "transparent", color: "var(--dsw-alias-label-secondary, #61666b)", font: "inherit", fontSize: "14px", lineHeight: "22px", whiteSpace: "nowrap", cursor: "pointer", outline: "none" },
      tabActive: { background: "var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,0.08))", color: "var(--dsw-alias-label-primary, currentColor)" },
      tabPanel: { display: "flex", flexDirection: "column", gap: SPACING.section, minWidth: 0 },
      overviewSummary: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: SPACING.section, alignItems: "start" },
      overviewBody: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: SPACING.section, alignItems: "start" },
      overviewSide: { display: "flex", flexDirection: "column", gap: SPACING.section, minWidth: 0 },
      simpleLine: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: SPACING.inline, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary, #61666b)" },
      // 警告条：官方原色（error-primary）配自身浅底只有 3.69:1，深色下「暗红配暗红」更糟。
      // 往正文色混 70% 后两套主题都 ≥4.5:1（design/css/gokifu.css:363-372 同一写法）。
      advancedWarning: { fontSize: "12px", lineHeight: "18px", padding: "8px 12px", borderRadius: "var(--dsw-radius-md, 8px)", background: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 12%, transparent)", border: "0.5px solid var(--dsw-alias-state-error-primary, #e5484d)", color: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 70%, var(--dsw-alias-label-primary, #0f1115))" },
      // 折痕沿用 General 行与 provider tag：16px 行 padding、.5px border-l2、11/16、1/6、radius-xs。
      foldRow: { display: "flex", flexDirection: "column", gap: SPACING.micro, padding: "16px 0", borderBottom: "0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.12))" },
      foldRowCompact: { display: "flex", flexDirection: "column", gap: SPACING.micro, padding: "4px 0", borderBottom: "0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.12))" },
      foldMain: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: SPACING.inline },
      // 折痕行头：整行是一个按钮（design/css/gokifu.css:377-402 .gk-fold__head）。
      // 原来只有一行静态文字，点不开；现在 aria-expanded 驱动下面 foldDetail 的 hidden。
      foldHead: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: SPACING.inline, width: "100%", minHeight: "24px", padding: 0, border: 0, borderRadius: "var(--dsw-radius-sm, 8px)", background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer", outline: "none" },
      foldChevron: { display: "inline-flex", marginLeft: "auto", color: "var(--dsw-alias-label-secondary, #61666b)", transition: "transform 0.15s var(--ds-ease-in-out, cubic-bezier(.4,0,.2,1))" },
      foldChevronOpen: { display: "inline-flex", marginLeft: "auto", color: "var(--dsw-alias-label-secondary, #61666b)", transition: "transform 0.15s var(--ds-ease-in-out, cubic-bezier(.4,0,.2,1))", transform: "rotate(180deg)" },
      // 展开区：用量 + 完成度（摘要**正文**不在这份 payload 里 —— 见 FoldList 注释）。
      foldDetail: { display: "flex", flexDirection: "column", gap: SPACING.micro, paddingTop: SPACING.card, borderTop: "0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.06))" },
      foldTrigger: { fontSize: "12px", lineHeight: "16px", padding: "1px 6px", borderRadius: "var(--dsw-radius-xs, 4px)", border: "0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35))", color: "var(--dsw-alias-label-primary, currentColor)" },
      row: { display: "flex", flexWrap: "wrap", gap: SPACING.inline },
      actions: { display: "flex", gap: SPACING.inline, alignItems: "center", flexWrap: "wrap" },
      metric: { display: "flex", flexDirection: "column", gap: SPACING.micro, minWidth: "130px" },
      metricLabel: { fontSize: "11px", opacity: 0.55 },
      metricValue: { fontSize: "17px", fontWeight: 600, fontVariantNumeric: "tabular-nums" },
      // 进度条：轨道用「正文色 20% 混透明」，浅色/深色都看得见；填充固定走 success 令牌
      // （design/css/gokifu.css:426-440 —— 不再按比例在红/黄/绿三个 hex 之间跳）。
      bar: { height: "6px", borderRadius: "3px", background: "color-mix(in srgb, var(--dsw-alias-label-primary, #0f1115) 20%, transparent)", overflow: "hidden", width: "100%" },
      barFill: (ratio) => ({ display: "block", height: "100%", width: `${Math.min(100, Math.max(0, ratio * 100))}%`, borderRadius: "inherit", background: "var(--dsw-alias-state-success-primary, #3ba55d)" }),
      // 字段行样式由 fieldGridFor(viewportWidth) 生成（U4 ①），这里不再保留固定三列。
      // 官方 General row：标题14/22 primary、说明12/18 tertiary（official-settings-tree.md:108-113）。
      fieldLabel: { fontSize: "14px", lineHeight: "22px", color: "var(--dsw-alias-label-primary, currentColor)" },
      fieldHint: { fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary, #61666b)" },
      modelsNotice: { display: "flex", alignItems: "center", gap: SPACING.card, flexWrap: "wrap", padding: "2px 0" },
      // ★ C508：模型**二级菜单**（provider 一级 / model 二级）——原生 <optgroup> 在深色主题下
      //   只剩一片看不清的灰字，等于「二级菜单没做」。改成自绘弹层，两级都看得见、点得动。
      pickerWrap: { position: "relative", width: "100%" },
      // 官方设置选择器：高36、0/14、gap12、radius-md、module-platform。
      // 来源：official-settings-tree.md:108-113；按钮36/0/14/radius-md 见 :170。
      pickerBtn: { width: "100%", minHeight: "36px", boxSizing: "border-box", textAlign: "left", padding: "0 14px", borderRadius: "var(--dsw-radius-md, 8px)", border: "0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35))", background: "var(--dsw-alias-bg-module-platform, rgba(127,127,127,0.08))", color: "inherit", fontSize: "13px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", gap: SPACING.inline, outline: "none" },
      // 官方 menu 弹层：specific-menu 底 + 背景模糊 + prominent 抬升 + border-l4 + radius-sm。
      // 原来写 Canvas/CanvasText —— 那是**系统色**，不跟 DSH 主题走，深色下就是一块死白。
      // 来源：design/css/gokifu.css:484-532（.gk-pop），值全部带系统色兜底。
      pickerPop: { position: "absolute", zIndex: 40, top: "calc(100% + 4px)", left: 0, minWidth: "100%", maxHeight: "260px", overflowY: "auto", borderRadius: "var(--dsw-radius-sm, 8px)", border: "0.5px solid var(--dsw-alias-border-l4, rgba(127,127,127,0.35))", background: "var(--dsw-specific-menu, Canvas)", color: "var(--dsw-alias-label-primary, CanvasText)", backdropFilter: "var(--dsw-menu-backdrop-filter, none)", WebkitBackdropFilter: "var(--dsw-menu-backdrop-filter, none)", boxShadow: "var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,0.28))", padding: "4px", display: "flex", flexDirection: "column", gap: "2px" },
      pickerGroup: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, #61666b)", padding: "6px 8px 2px", letterSpacing: "0.02em" },
      pickerItem: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: SPACING.card, width: "100%", textAlign: "left", padding: "5px 8px", borderRadius: "6px", border: "none", background: "transparent", color: "inherit", fontSize: "13px", cursor: "pointer", outline: "none" },
      pickerItemOn: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: SPACING.card, width: "100%", textAlign: "left", padding: "5px 8px", borderRadius: "6px", border: "none", background: "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.24))", color: "inherit", fontSize: "13px", cursor: "pointer", fontWeight: 600, outline: "none" },
      pickerEmpty: { fontSize: "12px", color: "var(--dsw-alias-label-secondary, #61666b)", padding: "6px 8px" },
      // 官方 Models editor input：min-height36、6/10、radius-md、border-l3（official-settings-tree.md:169）。
      input: { width: "100%", minHeight: "36px", boxSizing: "border-box", padding: "6px 10px", borderRadius: "var(--dsw-radius-md, 8px)", border: "0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35))", background: "var(--dsw-alias-bg-module-platform, rgba(127,127,127,0.08))", color: "inherit", fontSize: "13px", outline: "none" },
      checkbox: { width: "16px", height: "16px", cursor: "pointer", outline: "none" },
      // ★ 自绘开关（官方 36×20 轨道 + 16 拇指，design/css/gokifu.css:300-319）：
      //   原生 checkbox 在深色主题下只有一个小方块，和「已打开/已关闭」的语义对不上。
      switchOn: { display: "inline-flex", alignItems: "center", justifyContent: "flex-end", width: "36px", height: "20px", borderRadius: "999px", padding: "2px", boxSizing: "border-box", background: "var(--dsw-alias-state-business-primary, #5686fe)", cursor: "pointer", flex: "none", outline: "none" },
      // 关闭态轨道原来用 border-l4（#00000029），**浅色下几乎看不见** —— 改用 idle-primary。
      switchOff: { display: "inline-flex", alignItems: "center", justifyContent: "flex-start", width: "36px", height: "20px", borderRadius: "999px", padding: "2px", boxSizing: "border-box", background: "var(--dsw-alias-state-idle-primary, rgba(127,127,127,0.35))", cursor: "pointer", flex: "none", outline: "none" },
      switchThumb: { display: "block", width: "16px", height: "16px", borderRadius: "50%", background: "var(--dsw-alias-switch-thumb, #fff)" },
      // 字段行脏标记：左侧 2px 竖线（design/css/gokifu.css:557-571）。
      // inline style 没有 ::before ⇒ 真渲染一个绝对定位的 span（aria-hidden）。
      dirtyMark: { position: "absolute", left: "-8px", top: "16px", bottom: "16px", width: "2px", borderRadius: "1px", background: "var(--dsw-alias-state-business-primary, #5686fe)" },
      btn: { minHeight: "36px", boxSizing: "border-box", padding: "0 14px", borderRadius: "var(--dsw-radius-md, 8px)", border: "0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35))", background: "var(--dsw-alias-bg-module-platform, rgba(127,127,127,0.1))", color: "inherit", fontSize: "13px", cursor: "pointer", outline: "none" },
      btnPrimary: { minHeight: "36px", boxSizing: "border-box", padding: "0 14px", borderRadius: "var(--dsw-radius-md, 8px)", border: "0.5px solid var(--dsw-alias-state-business-primary, #5686fe)", background: "var(--dsw-alias-state-business-primary, #5686fe)", color: "#fff", fontSize: "13px", cursor: "pointer", fontWeight: 600, outline: "none" },
      // 官方 provider tag：11/16、1/6、radius-xs（official-settings-tree.md:168）。
      // 状态 pill：success/error 的**原色**配自身浅底只有 2.28:1 / 3.69:1，
      // 往正文色混 60–70% 后两套主题都 ≥4.5:1（design/css/gokifu.css:168-190 同一写法）。
      pill: (ok) => ({
        fontSize: "12px",
        lineHeight: "16px",
        padding: "1px 6px",
        borderRadius: "var(--dsw-radius-xs, 4px)",
        border: `0.5px solid ${ok ? "var(--dsw-alias-state-success-primary, #3ba55d)" : "var(--dsw-alias-state-error-primary, #e5484d)"}`,
        color: ok
          ? "color-mix(in srgb, var(--dsw-alias-state-success-primary, #3ba55d) 60%, var(--dsw-alias-label-primary, #0f1115))"
          : "color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 70%, var(--dsw-alias-label-primary, #0f1115))",
      }),
      statusPill: (kind) => kind === "normal" || kind === "error"
        ? styles.pill(kind === "normal")
        : { ...styles.pill(true), border: "0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35))", color: "var(--dsw-alias-label-secondary, currentColor)" },
      note: { fontSize: "12px", padding: "8px 12px", borderRadius: "8px", background: "rgba(59,130,246,0.12)", border: "1px solid rgba(59,130,246,0.4)" },
      error: { fontSize: "12px", padding: "8px 12px", borderRadius: "8px", background: "rgba(229,72,77,0.12)", border: "1px solid rgba(229,72,77,0.45)" },
      code: { fontFamily: "var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)", fontSize: "12px", lineHeight: "16px", color: "var(--dsw-alias-label-secondary, #61666b)", wordBreak: "break-all" },
      // ★ U5「检查更新」：顶部横幅（有新版本时）与可复制的命令块。间距仍只走 4/8/12/16 四档。
      banner: { display: "flex", flexDirection: "column", gap: SPACING.card, padding: "10px 14px", borderRadius: "10px", background: "rgba(59,130,246,0.12)", border: "1px solid rgba(59,130,246,0.45)" },
      bannerRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: SPACING.inline, flexWrap: "wrap" },
      bannerLabel: { fontSize: "13px", fontWeight: 600 },
      codeBlock: { display: "flex", flexDirection: "column", gap: SPACING.card, padding: "8px 10px", borderRadius: "8px", background: "rgba(127,127,127,0.12)", border: "1px solid rgba(127,127,127,0.3)" },
      // userSelect:"all"：剪贴板 API 被禁（非 https / 无权限）时，点一下就能整段选中手动复制。
      codeText: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "12px", wordBreak: "break-all", userSelect: "all", lineHeight: 1.5 },
    };

    /* ───────────────────────── 字段定义 ───────────────────────── */

    /**
     * ★ C688：把 host 下发的 `state.fields`（`config-schema.describeFields()` 的产物）**补进**面板字段表。
     *
     * 为什么是"补"而不是"替换"：面板现在手写的 FIELDS 带着它自己的呈现决策（`kind:"threshold"`
     * 的五档选择器、`panelLabel` 的固定档位文案、hint 的用户措辞），这些不是 host 该管的。
     * 但**"host 有这个键、面板没有"** 是一定要补的 —— 那正是历史事故的形态：
     * `autoBackfill` 曾长期挂在面板上却改不动引擎；而 `autoArchiveBackfill` 这类新键则压根不出现在面板里。
     *
     * 判据（纯函数，可单测）：已手写的键一律以面板为准（零行为变化），只追加面板没有的键，
     * 且 min/max 直接取 host 的 range —— 面板从此不可能放行一个会被 host 400 掉的值。
     */
    function fieldsFromState(state) {
      var list = state && Array.isArray(state.fields) ? state.fields : [];
      if (list.length === 0) return [];
      var known = {};
      for (var i = 0; i < FIELDS.length; i += 1) known[FIELDS[i].key] = true;
      var out = [];
      for (var j = 0; j < list.length; j += 1) {
        var d = list[j];
        if (!d || typeof d.key !== "string" || known[d.key]) continue;
        var range = Array.isArray(d.range) ? d.range : null;
        var kind = d.type === "boolean" ? "boolean" : d.type === "enum" ? "enum" : d.type === "number" ? "number" : "text";
        var field = { key: d.key, label: d.label || d.key, hint: d.hint || d.desc || "", kind: kind };
        if (d.readOnly === true) field.readOnly = true;
        if (kind === "number" && range) {
          field.min = typeof range[0] === "number" ? range[0] : undefined;
          field.max = typeof range[1] === "number" ? range[1] : undefined;
          field.step = (field.min !== undefined && field.min % 1 !== 0) || (field.max !== undefined && field.max % 1 !== 0) ? 0.01 : 1;
        }
        if (kind === "enum" && Array.isArray(d.options)) field.options = d.options.slice();
        // 只读键（host 不认保存的）不进面板：否则又是一个"填了不生效"的控件。
        if (d.where === "engine" || d.where === null) continue;
        out.push(field);
      }
      return out;
    }

    const FIELDS = [
      { key: "auto", label: "自动压缩", hint: "关掉后只在手动 /compact 时压", kind: "boolean" },
      { key: "thresholdRatio", label: "触发阈值（占窗口）", panelLabel: "压缩阈值（固定档位）", hint: "只能选 45% / 50% / 65% / 75% / 85%；45% 是现默认值", kind: "threshold" },
      { key: "growthFloorTokens", label: "增长闸（tokens）", hint: "距上次 fold 至少新增这么多才再压", kind: "number", step: 1000, min: 0, max: 1000000 },
      { key: "retainRatio", label: "逐字保留尾部", hint: "近期内容不压，按窗口比例", kind: "number", step: 0.01, min: 0, max: 0.9 },
      { key: "minFoldTokens", label: "最小 fold 量（tokens）", hint: "被遮蔽内容少于该值不压", kind: "number", step: 1000, min: 0, max: 1000000 },
      // ★ C524：自动补账开关（默认开）——用户明确要的：不用每次手点「补账」
      { key: "autoBackfill", label: "自动补账", hint: "★ 这个开关已停用：引擎不读它，拨了不会有任何效果。真正的总闸是 autoArchiveBackfill（默认关，打开会产生摘要模型费用）；只想补一次就点下面的补账按钮", kind: "boolean" },
      { key: "summaryMode", label: "摘要方式", hint: "hybrid=规则事实+模型润色；rules=零模型调用；llm=全模型", kind: "enum", options: ["hybrid", "rules", "llm"] },
      { key: "maxTokens", label: "摘要输出上限（tokens）", hint: "太贴边会 MAX_TOKENS 截断", kind: "number", step: 256, min: 256, max: 65536 },
      { key: "hotLedger", label: "热清单", hint: "每步注入失败边清单", kind: "boolean" },
      { key: "hotLedgerMaxTokens", label: "热清单预算（tokens）", hint: "清单自身的 token 上限", kind: "number", step: 50, min: 0, max: 20000 },
      { key: "hotLedgerMarkers", label: "清单标记档位", hint: "semantic=带语义+图例；terse=只三态；off=不打标记", kind: "enum", options: ["semantic", "terse", "off"] },
      { key: "hotLedgerReplace", label: "就地替换旧清单", hint: "surface 上永远只有一条", kind: "boolean" },
      { key: "queryRecall", label: "按问题召回代码证据（实验）", hint: "默认关；当前问题提到文件/符号时，从棋谱补充相关证据，零额外模型调用；关闭恢复默认", kind: "boolean" },
      { key: "transposition", label: "置换检测", hint: "回到走过的状态时只加边不建节点", kind: "boolean" },
      { key: "tier2After", label: "checkpoint 合并阈值", hint: "checkpoint 超过该值时合并最老的两段", kind: "number", step: 1, min: 0, max: 100 },
      // ★ C255：补齐 6 个「preset 里有、面板上没有」的键 —— 其中 closeout* 是 1.17.2/1.17.6 的
      //   归档收尾能力：功能在、文档在，但用户**没法从面板改**（只能手改 yaml）。
      { key: "firstFoldRatio", label: "首折阈值（占窗口）", hint: "只作用于本会话第一次 fold；0 = 关闭", kind: "number", step: 0.01, min: 0, max: 0.95 },
      { key: "headroomTokens", label: "压力余量（tokens）", hint: "路由输出预留之外的额外余量", kind: "number", step: 1024, min: 0, max: 512000 },
      { key: "closeoutFold", label: "归档收尾折叠", hint: "会话被归档时补一次折叠（尾巴太短则不折叠）", kind: "boolean" },
      { key: "closeoutMinEvents", label: "归档收尾最小事件数", hint: "尾巴至少这么多事件才值得一次模型调用", kind: "number", step: 10, min: 1, max: 10000 },
      { key: "closeoutMaxFoldTokens", label: "收尾单段上限(tokens)", hint: "分段收尾每段的输入上限；窗口大时调大能少跑几轮（默认 150k 偏保守）", kind: "number", step: 10000, min: 20000, max: 800000 },
      { key: "closeoutTimeoutMs", label: "归档收尾超时(ms)", hint: "超时只记日志，归档继续", kind: "number", step: 5000, min: 1000, max: 600000 },
      { key: "summarizationProvider", label: "摘要 provider", hint: "留空 = 跟随当前路由", kind: "text" },
      { key: "summarizationModel", label: "摘要 model", hint: "留空 = 跟随当前路由", kind: "text" },
    ];

    /* ───────────────────────── 组件 ───────────────────────── */

    /**
     * 折痕列表。
     *
     * ★ 可展开：每一行是一个按钮（`aria-expanded` + 旋转箭头），展开后显示**用量**与**完成度**。
     * 为什么展开区里没有「摘要摘录」：`state.foldMarks` 的白名单只有 `summaryChars`（字符数），
     * 没有摘要正文 —— `test/fold-list.test.mjs` 还明确禁止 `summaryText` 进列表 payload。
     * 没有真实数据就不画一块假文本框（AGENTS §2.0a「没有官方证据就 HIDE」）。
     *
     * 展开态放在单一 state 里：同一时刻只展开一条，和官方 General 列表的观感一致。
     * 收起时 detail 走 `display:none`（**不能只写 hidden 属性** —— inline 的 display:flex 会盖掉 UA 的 [hidden]）。
     */
    function FoldList(props) {
      const marks = Array.isArray(props?.marks) ? props.marks : [];
      const compact = props?.compact === true;
      const baseTitle = typeof props?.title === "string" && props.title !== "" ? props.title : "折痕列表";
      const [openKey, setOpenKey] = useState(null);
      return h("div", { style: styles.card, "data-panel-level": compact ? "primary" : undefined, "data-fold-compact": compact ? "true" : "false" },
        h("div", { style: styles.cardTitle }, marks.length === 0 ? baseTitle : `${baseTitle}（最近 ${marks.length} 条）`),
        marks.length === 0
          ? h("div", { style: styles.fieldHint }, "还没有折叠")
          : marks.map((mark, index) => {
              const trigger = foldTriggerInfo(mark?.trigger);
              const usage = foldUsageText(mark?.usage);
              const rowKey = `${String(mark?.at ?? "unknown")}-${String(mark?.seqStart ?? "?")}-${String(mark?.seqEnd ?? "?")}-${index}`;
              const expanded = openKey === rowKey;
              return h("div", { style: compact ? styles.foldRowCompact : styles.foldRow, "data-fold-row": "true", "data-fold-expanded": expanded ? "true" : "false", key: rowKey },
                focusable("button", {
                  type: "button",
                  style: styles.foldHead,
                  "aria-expanded": expanded ? "true" : "false",
                  "data-fold-toggle": "true",
                  title: "展开用量与完成度",
                  onClick: () => setOpenKey(expanded ? null : rowKey),
                },
                  h("span", { style: styles.code }, formatFoldTimestamp(mark?.at)),
                  h("span", { style: styles.code }, `seq ${fmt(mark?.seqStart)}–${fmt(mark?.seqEnd)}`),
                  compact
                    ? h("span", { style: styles.fieldHint }, `摘要 ${fmt(mark?.summaryChars)} 字符`)
                    : h("span", { style: styles.foldTrigger, title: trigger.meaning }, trigger.label),
                  h("span", { style: expanded ? styles.foldChevronOpen : styles.foldChevron }, h(ChevronDownIcon, { size: 14 }))),
                h("div", { style: expanded ? styles.foldDetail : { ...styles.foldDetail, display: "none" }, "data-fold-detail": "true", hidden: !expanded },
                  h("div", { style: styles.fieldHint }, `摘要 ${fmt(mark?.summaryChars)} 字符${usage === "" ? "" : ` · ${usage}`}`),
                  h("div", { style: styles.fieldHint }, foldCompletionText(mark))));
            }));
    }

    function Metric(props) {
      return h("div", { style: styles.metric },
        h("span", { style: styles.metricLabel }, props.label),
        h("span", { style: styles.metricValue }, props.value),
        props.hint ? h("span", { style: styles.fieldHint }, props.hint) : null);
    }

    /**
     * 单字段渲染。
     * ④ 摘要 provider/model：模型目录可用 ⇒ 两级下拉（model 用 optgroup 按 provider 分组；
     *   选了 provider 就只显示该 provider 的组）；目录不可用 ⇒ 退回自由文本（必须能填）。
     */
    /**
     * ★ C511：**选择器外壳**（按钮 + 弹层 + 点外面/Esc 关闭）。
     *
     * provider 与 model 两个字段共用它 —— 之前只有 model 换成自绘，
     * provider 还是原生 `<select>`，于是同一个界面里两种观感、颜色也不跟主题。
     */
    function PickerShell(props) {
      const { label, title, children } = props;
      const [open, setOpen] = useState(false);
      const wrapRef = useRef(null);
      useEffect(() => {
        if (!open) return undefined;
        const onDocClick = (event) => {
          const el = wrapRef.current;
          if (el !== null && el !== undefined && typeof el.contains === "function" && !el.contains(event.target)) setOpen(false);
        };
        const onKey = (event) => {
          if (event.key === "Escape") setOpen(false);
        };
        document.addEventListener("mousedown", onDocClick);
        document.addEventListener("keydown", onKey);
        return () => {
          document.removeEventListener("mousedown", onDocClick);
          document.removeEventListener("keydown", onKey);
        };
      }, [open]);
      return h("div", { ref: wrapRef, style: styles.pickerWrap },
        focusable("button", {
          type: "button",
          style: styles.pickerBtn,
          title,
          "aria-haspopup": "listbox",
          "aria-expanded": open ? "true" : "false",
          onClick: () => setOpen((v) => !v),
        }, h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label), h(ChevronDownIcon, { size: 14 })),
        open ? h("div", { style: styles.pickerPop, role: "listbox" }, typeof children === "function" ? children(() => setOpen(false)) : children) : null);
    }

    /** ★ C511：provider 选择器（一级），与 model 用同一套外壳与配色。 */
    function SummaryProviderPicker(props) {
      const { value, models, onChange } = props;
      const groups = modelGroups(models);
      const current = value === undefined || value === null ? "" : String(value);
      const label = current === "" ? "跟随当前路由" : describeProviderSelection(models, current) || current;
      return h(PickerShell, {
        label,
        title: current === "" ? "跟随当前路由" : describeProviderSelection(models, current) || current,
      }, (close) => [
        focusable("button", {
          type: "button",
          key: "__inherit__",
          style: current === "" ? styles.pickerItemOn : styles.pickerItem,
          onClick: () => {
            onChange("");
            close();
          },
        }, "跟随当前路由", current === "" ? h(CheckIcon, { size: 16 }) : null),
        ...groups.map((group) => focusable("button", {
          type: "button",
          key: group.provider,
          role: "option",
          style: group.provider === current ? styles.pickerItemOn : styles.pickerItem,
          title: group.provider,
          onClick: () => {
            onChange(group.provider);
            close();
          },
        }, `${group.label} · ${group.provider}（${group.models.length} 个模型）`, group.provider === current ? h(CheckIcon, { size: 16 }) : null)),
      ]);
    }

    /**
     * ★ C508：**模型二级菜单**（provider 一级 → model 二级）。
     *
     * 为什么不用原生 `<select>` + `<optgroup>`：实测在深色主题下，optgroup 的分组标题
     * 只剩一片看不清的灰字 —— 用户看到的正是「二级菜单没做」。
     * 这里自绘弹层：分组标题（provider）与条目（model，带窗口）都是真正可点的元素。
     */
    function SummaryModelPicker(props) {
      const { value, providerValue, models, onChange } = props;
      const groups = modelGroups(models);
      const current = value === undefined || value === null ? "" : String(value);
      const providerId = providerValue === undefined || providerValue === null ? "" : String(providerValue);
      // 选了 provider 就只列它的模型（两级联动）；没选就全列，并按 provider 分组
      const visible = providerId !== "" && groups.some((group) => group.provider === providerId) ? groups.filter((group) => group.provider === providerId) : groups;
      const currentEntry = current === "" ? null : groups.flatMap((group) => group.models.map((item) => ({ ...item, providerLabel: group.label }))).find((item) => item.value === current) ?? null;
      const label = current === "" ? "跟随 provider / 当前路由" : `${currentEntry === null ? current : currentEntry.label}${currentEntry === null ? "" : ` · ${currentEntry.providerLabel}`}`;
      return h(PickerShell, {
        label,
        // ★ U4 ②：长 id 悬停看全名（与原生 select 时期同一套纯函数）
        title: current === "" ? "跟随 provider / 当前路由" : describeModelSelection(models, providerId, current) || current,
      }, (close) => [
        focusable("button", {
          type: "button",
          key: "__inherit__",
          style: current === "" ? styles.pickerItemOn : styles.pickerItem,
          onClick: () => {
            onChange("");
            close();
          },
        }, "跟随 provider / 当前路由", current === "" ? h(CheckIcon, { size: 16 }) : null),
        ...(visible.length === 0
          ? [h("div", { key: "__empty__", style: styles.pickerEmpty }, "目录里没有可用模型 —— 可手填")]
          : visible.flatMap((group) => [
              h("div", { key: `t-${group.provider}`, style: styles.pickerGroup }, `${group.label} · ${group.provider}`),
              ...group.models.map((item) => focusable("button", {
                type: "button",
                key: `${group.provider}/${item.value}`,
                role: "option",
                style: item.value === current ? styles.pickerItemOn : styles.pickerItem,
                title: item.value,
                onClick: () => {
                  // 两步一次给全：选模型的同时把 provider 也定下来
                  onChange(item.value, { provider: group.provider });
                  close();
                },
              }, item.contextWindow === null ? item.label : `${item.label}（${fmt(item.contextWindow)} tok）`, item.value === current && group.provider === providerId ? h(CheckIcon, { size: 16 }) : null)),
            ])),
      ]);
    }

    /** 与官方自动化任务页一致：filter chip 是 group + aria-pressed；每次只选择一个面板。 */
    const PANEL_TABS = Object.freeze([
      Object.freeze({ id: "overview", label: "总览" }),
      Object.freeze({ id: "folds", label: "折痕" }),
      Object.freeze({ id: "config", label: "配置" }),
    ]);

    function PanelTabs(props) {
      const active = PANEL_TABS.some((tab) => tab.id === props.active) ? props.active : "overview";
      return h("div", { style: styles.tabBar, role: "group", "aria-label": "面板视图", "data-panel-tabs": "true" },
        PANEL_TABS.map((tab) => {
          const selected = active === tab.id;
          return focusable("button", {
            key: tab.id,
            id: `gokifu-${tab.id}-tab`,
            type: "button",
            style: selected ? { ...styles.tab, ...styles.tabActive } : styles.tab,
            "data-panel-tab": tab.id,
            "aria-pressed": selected,
            "aria-controls": `gokifu-${tab.id}-panel`,
            onClick: () => props.onChange(tab.id),
            onMouseEnter: (event) => {
              event.currentTarget.style.background = "var(--dsw-alias-interactive-bg-hover)";
            },
            onMouseLeave: (event) => {
              event.currentTarget.style.background = selected ? "var(--dsw-alias-interactive-bg-hover)" : "transparent";
            },
          }, tab.label);
        }));
    }

    function Field(props) {
      const { field, value, onChange, models, providerValue, gridStyle, dirty } = props;
      const groups = modelGroups(models);
      const hasCatalog = groups.length > 0;
      const readOnly = field.readOnly === true;
      let control;

      if (field.kind === "boolean") {
        // 开关：点 / 空格 / Enter 三个入口都要能切（键盘用户不能只有鼠标一条路）。
        const toggle = () => { if (!readOnly) onChange(field.key, !Boolean(value)); };
        control = focusable("span", {
          role: "switch",
          tabIndex: 0,
          "aria-checked": Boolean(value) ? "true" : "false",
          "aria-label": field.panelLabel ?? field.label,
          style: Boolean(value) ? styles.switchOn : styles.switchOff,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event.key === " " || event.key === "Enter") {
              event.preventDefault();
              toggle();
            }
          },
        }, h("span", { style: styles.switchThumb }));
      } else if (field.kind === "threshold") {
        const selected = thresholdTierValue(value);
        control = focusable("select", {
          value: selected,
          onChange: (e) => onChange(field.key, e.target.value),
          style: readOnly ? { ...styles.input, opacity: 0.75 } : styles.input,
          disabled: readOnly,
          title: "压缩阈值固定档位",
          "data-threshold-tiers": THRESHOLD_TIERS.join("/"),
        },
          selected === "" ? h("option", { value: "", disabled: true }, `当前 ${String(value ?? "—")}（非固定档位，请改选）`) : null,
          THRESHOLD_TIERS.map((tier) => h("option", { key: String(tier), value: String(tier) }, `${pct(tier)}${tier === 0.45 ? "（默认）" : ""}`)));
      } else if (field.kind === "enum") {
        control = focusable("select", { value: String(value ?? ""), onChange: (e) => onChange(field.key, e.target.value), style: readOnly ? { ...styles.input, opacity: 0.75 } : styles.input, disabled: readOnly, title: String(value ?? "") },
          field.options.map((opt) => h("option", { key: opt, value: opt }, opt)));
      } else if (field.kind === "number") {
        control = focusable("input", {
          type: "number",
          value: value ?? "",
          step: field.step ?? 1,
          min: field.min,
          max: field.max,
          onChange: (e) => onChange(field.key, e.target.value),
          readOnly,
          style: readOnly ? { ...styles.input, opacity: 0.75 } : styles.input,
        });
      } else if (field.key === "summarizationProvider" && hasCatalog) {
        // ★ C511：provider 也换成自绘选择器 —— 同一个界面里不许一半原生一半自绘（观感与配色都不一致）
        control = h(SummaryProviderPicker, {
          value,
          models,
          onChange: (next) => onChange(field.key, next),
        });
      } else if (field.key === "summarizationModel" && hasCatalog) {
        // ★ C508：自绘二级菜单（原生 optgroup 在深色主题下看不清 = 用户说的"二级菜单没做"）
        control = h(SummaryModelPicker, {
          value,
          providerValue,
          models,
          // 两级一起落盘：选模型时顺带把 provider 定下来，避免"model 属于 A、provider 写着 B"
          onChange: (next, extra) => {
            onChange(field.key, next);
            if (extra !== undefined && extra.provider !== undefined) onChange("summarizationProvider", extra.provider);
          },
        });
      } else {
        control = focusable("input", {
          type: "text",
          value: value ?? "",
          onChange: (e) => { if (!readOnly) onChange(field.key, e.target.value); },
          readOnly,
          placeholder: readOnly ? "" : "留空 = 跟随路由",
          style: readOnly ? { ...styles.input, opacity: 0.75 } : styles.input,
          // ★ U4 ②：手填的模型 id 可能很长，title 给完整值（空值时提示跟随路由）。
          title: String(value ?? "") === "" ? "留空 = 跟随路由" : String(value),
        });
      }

      const isSummaryKey = field.key === "summarizationProvider" || field.key === "summarizationModel";
      // ★ U2/U1：宿主模型目录拿不到是**常态**（某些 provider 的 listModels 走网络/不支持）——
      //   明确告诉用户「可手填」，而不是让下拉看起来像「没有模型」。
      const hint = isSummaryKey && !hasCatalog ? `${field.hint}（模型目录未取到，可手填）` : field.hint;
      // ★ U4 ①：窄屏（<600px）走两行，宽屏三列；样式来自纯函数 fieldGridFor(viewportWidth)。
      // 脏标记：行根 relative + 一个绝对定位的 2px 竖线（inline 没有 ::before）。
      const baseGrid = gridStyle ?? fieldGridFor(TWO_COLUMN_MIN_WIDTH).style;
      const isDirty = dirty === true;
      return h("div", { style: { ...baseGrid, position: "relative" }, "data-field-key": field.key, "data-field-dirty": isDirty ? "true" : "false" },
        isDirty ? h("span", { style: styles.dirtyMark, "aria-hidden": "true" }) : null,
        h("div", null,
          h("div", { style: isDirty ? { ...styles.fieldLabel, fontWeight: 500 } : styles.fieldLabel }, field.panelLabel ?? field.label),
          h("div", { style: styles.fieldHint }, hint)),
        control,
        h("div", { style: styles.code }, props.defaultValue === undefined ? "" : `默认 ${String(props.defaultValue)}`));
    }

    /**
     * ① 双栏断点订阅：React inline style 做不了媒体查询 ⇒ matchMedia + change 事件。
     * **卸载时必须 removeEventListener**（同时兼容只提供 addListener/removeListener 的老 WebView）。
     */
    function useWideLayout() {
      const matchMediaOf = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(VIEWPORT_QUERY) : null);
      const [wide, setWide] = useState(() => {
        const mql = matchMediaOf();
        return mql !== null && Boolean(mql.matches);
      });
      useEffect(() => {
        const mql = matchMediaOf();
        if (mql === null) return undefined;
        const onChange = (event) => setWide(Boolean(event?.matches));
        setWide(Boolean(mql.matches));
        if (typeof mql.addEventListener === "function") mql.addEventListener("change", onChange);
        else if (typeof mql.addListener === "function") mql.addListener(onChange);
        return () => {
          if (typeof mql.removeEventListener === "function") mql.removeEventListener("change", onChange);
          else if (typeof mql.removeListener === "function") mql.removeListener(onChange);
        };
      }, []);
      return wide;
    }

    /**
     * ★ U4 ① 视口宽度（matchMedia 只给布尔，给不出 599/600 的像素，所以用 resize 事件）。
     * 卸载 removeEventListener；拿不到 window 时退回 1280（宁可三列，不误判窄屏）。
     */
    function useViewportWidth() {
      const readWidth = () => (typeof window !== "undefined" && typeof window.innerWidth === "number" && Number.isFinite(window.innerWidth) ? window.innerWidth : TWO_COLUMN_MIN_WIDTH);
      const [width, setWidth] = useState(readWidth);
      useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onResize = () => setWidth(readWidth());
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
      }, []);
      return width;
    }

    function Page() {
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState({});
      const [error, setError] = useState(null);
      // 只有 state 加载/刷新失败影响一级压缩状态；保存或模型目录失败不会把正常压缩误报成出错。
      const [loadError, setLoadError] = useState(null);
      const [busy, setBusy] = useState(false);
      const [saved, setSaved] = useState(null);
      // ★ U2：模型目录独立于 state —— 首屏用 state.models 立刻渲染；空目录时页面照常可用，
      //   用户可以点「刷新模型列表」单独再问一次（action:"models"，失败也是空目录，不影响保存）。
      const [models, setModels] = useState(null);
      const [modelsBusy, setModelsBusy] = useState(false);
      // ★ U5：版本检查与页面主体解耦 —— host 的 state.update 只是**缓存快照**（首屏不等 registry），
      //   没有缓存时首屏画完再补一次；「重新检查」走 refresh:true 强制绕过 host 的 10 分钟缓存。
      const [update, setUpdate] = useState(null);
      // ★ C234：补账（归档但没压完的会话）—— dryRun 先报清单，再真跑
      const [backfill, setBackfill] = useState(null);
      const [backfillBusy, setBackfillBusy] = useState(false);
      // 补折按钮的本次路由独立于保存中的全局摘要配置；留空 = 跟随当前路由。
      const [backfillRoute, setBackfillRoute] = useState(() => ({
        summarizationProvider: state?.config?.summarizationProvider ?? "",
        summarizationModel: state?.config?.summarizationModel ?? "",
      }));
      const backfillRouteInitialized = useRef(state !== null);
      const [updateBusy, setUpdateBusy] = useState(false);
      const [showCommand, setShowCommand] = useState(false);
      const [copied, setCopied] = useState(false);
      const [activeTab, setActiveTab] = useState("overview");
      const wide = useWideLayout();
      // ★ U4 ①：字段行断点（<600px 两行）需要真实视口宽度。
      const viewportWidth = useViewportWidth();
      const fieldGrid = fieldGridFor(viewportWidth);
      // 窄窗（<600px）页面内边距收到 16px（design/css/gokifu.css:589-591），与字段行两行断点同源。
      const pageStyle = viewportWidth < FIELD_STACK_BELOW_WIDTH ? { ...styles.page, padding: "16px" } : styles.page;

      /** 问一次 host 的版本检查。失败（host 半没起来/非 JSON）也落成一条可读结果，不留空白。 */
      const runUpdateCheck = useCallback(async (refresh) => {
        setUpdateBusy(true);
        try {
          const value = await requestUpdate(refresh === true);
          setUpdate(value ?? null);
          setCopied(false);
        } catch (e) {
          setUpdate({
            ok: true,
            current: null,
            latest: null,
            publishedAt: null,
            hasUpdate: false,
            command: "",
            error: String(e.message ?? e),
            cachedAt: null,
          });
        } finally {
          setUpdateBusy(false);
        }
      }, []);

      const load = useCallback(async () => {
        setBusy(true);
        setError(null);
        setLoadError(null);
        try {
          const data = await callApi("state");
          setState(data);
          setDraft({ ...data.config });
          if (backfillRouteInitialized.current !== true) {
            backfillRouteInitialized.current = true;
            setBackfillRoute({
              summarizationProvider: data.config?.summarizationProvider ?? "",
              summarizationModel: data.config?.summarizationModel ?? "",
            });
          }
          setModels(data.models ?? { providers: [] });
          // ★ U5：首屏只吃 host 的内存缓存（**不发网络**）；没有缓存才在画完之后补一次。
          const cached = data.update ?? null;
          setUpdate(cached);
          if (cached === null) void runUpdateCheck(false);
          return { ok: true };
        } catch (e) {
          const message = String(e.message ?? e);
          setError(message);
          setLoadError(message);
          return { ok: false, error: message };
        } finally {
          setBusy(false);
        }
      }, [runUpdateCheck]);

      useEffect(() => {
        void load();
      }, [load]);

      const dirtyKeys = useMemo(() => {
        if (!state) return [];
        return Object.keys(draft).filter((key) => String(draft[key] ?? "") !== String(state.config?.[key] ?? ""));
      }, [draft, state]);

      const save = useCallback(async () => {
        setBusy(true);
        setError(null);
        setSaved(null);
        try {
          const patch = {};
          for (const key of dirtyKeys) patch[key] = draft[key];
          const checked = thresholdPatchForSave(patch);
          if (!checked.ok) throw new Error(checked.error);
          const profile = state?.health?.profile ?? state?.profile;
          let result;
          try {
            result = await callApi("save", { patch: checked.patch, profile });
          } catch (firstError) {
            if (!firstError.canReloadLive) throw firstError;
            const liveChanged = firstError.code === "pending-live-changed";
            const oldStateConfig = state?.config ?? {};
            // 记录用户相对原配置的未保存编辑；后续每次刷新最新实时配置都只重放这些编辑，
            // 已变为只读的字段不再重放，避免覆盖宿主强调的只读值。
            const userEdits = {};
            const explicitlyEdited = new Set(Object.keys(patch));
            for (const key of Object.keys(draft)) {
              if (String(draft[key] ?? "") === String(oldStateConfig[key] ?? "") && !explicitlyEdited.has(key)) continue;
              userEdits[key] = draft[key];
            }
            let pendingFirstError = firstError;
            let savedResult = undefined;
            for (let recoveryAttempt = 0; recoveryAttempt < 3; recoveryAttempt += 1) {
              let latest;
              try {
                latest = await callApi("state");
              } catch (refreshError) {
                throw new Error(`无法获取最新实时配置，未丢弃旧暂存：${String(refreshError?.message ?? refreshError)}`);
              }
              const latestConfig = latest?.config ?? {};
              const readonlyKeys = new Set((Array.isArray(latest?.fields) ? latest.fields : []).filter((field) => field && field.readOnly === true && typeof field.key === "string").map((field) => field.key));
              const nextDraft = { ...latestConfig };
              const replayPatch = {};
              for (const [key, value] of Object.entries(userEdits)) {
                if (readonlyKeys.has(key)) continue;
                nextDraft[key] = value;
                // 用户显式编辑过该字段时，即便第一份实时 preset 恰好同值也必须重放，不能只比较 state.config。
                if (explicitlyEdited.has(key) || String(value ?? "") !== String(latestConfig[key] ?? "")) replayPatch[key] = value;
              }
              setState(latest);
              setDraft(nextDraft);
              if (latest && latest.models) setModels(latest.models);
              const checkedLatest = thresholdPatchForSave(replayPatch);
              if (!checkedLatest.ok) throw new Error(checkedLatest.error);
              const latestProfile = latest?.health?.profile ?? latest?.profile ?? profile;
              const message = recoveryAttempt > 0
                ? "暂存内容在你确认后又被其他操作更新。\n\n已重新读取最新暂存与实时配置，并重放你的未保存修改（只读字段除外）。请再次确认是否丢弃当前暂存并重新保存本次修改。"
                : liveChanged
                  ? "实时预设在你上次暂存后已经变化。\n\n当前表单内容来自最新实时配置（已重放你的未保存修改）。继续保存会丢弃旧暂存，并以最新实时配置为基线重新暂存本次修改（不会静默覆盖实时文件）。\n\n确认丢弃旧暂存并继续？"
                  : "检测到上一份暂存已失效或是旧格式，不能作为本次编辑的基线。\n\n当前表单内容来自最新实时配置（已重放你的未保存修改）。继续保存会丢弃旧暂存，并以最新实时配置为基线重新暂存本次修改。\n\n确认丢弃旧暂存并继续？";
              const confirmed = typeof globalThis.window?.confirm === "function" ? globalThis.window.confirm(message) : false;
              if (!confirmed) {
                throw recoveryAttempt === 0 ? firstError : new Error("暂存内容已变化，已停止保存；表单已刷新为最新状态，请重新确认后再保存");
              }
              const versionToken = typeof latest?.pendingRecoveryVersion === "string" && latest.pendingRecoveryVersion !== ""
                ? latest.pendingRecoveryVersion
                : (typeof pendingFirstError?.pendingRecoveryVersion === "string" ? pendingFirstError.pendingRecoveryVersion : "");
              let recoveryError = null;
              try {
                savedResult = await callApi("save", {
                  patch: checkedLatest.patch,
                  profile: latestProfile,
                  pendingRecovery: "reload-live",
                  pendingRecoveryVersion: versionToken,
                });
                recoveryError = null;
              } catch (submitError) {
                recoveryError = submitError;
              }
              if (recoveryError === null) break;
              if (recoveryError?.code === "pending-recovery-changed" || recoveryError?.code === "pending-recovery-version-required") {
                pendingFirstError = recoveryError;
                continue;
              }
              throw recoveryError;
            }
            if (savedResult === undefined) {
              await load();
              throw new Error("暂存内容连续发生变化，已停止保存；表单已刷新为最新状态，请核对后重新保存");
            }
            result = savedResult;
          }
          setSaved(result);
          await load();
        } catch (e) {
          setError(String(e.message ?? e));
        } finally {
          setBusy(false);
        }
      }, [dirtyKeys, draft, load, state]);

      const resetDefaults = useCallback(() => {
        if (!state) return;
        const hostByKeyForReset = fieldsByKey(state);
        const resetFields = FIELDS.map((f) => withHostRange(f, hostByKeyForReset)).concat(fieldsFromState(state));
        const readOnlyKeys = resetFields.filter((f) => f.readOnly === true).map((f) => f.key);
        setDraft((prev) => {
          const next = { ...state.config, ...state.defaults };
          // 只读字段（如来自用户层 patch 的 foreignPresets）不归「恢复默认」管：
          // 保留当前值，避免重置后虚报未保存改动并试图保存只读项。
          for (const key of readOnlyKeys) {
            if (prev && Object.prototype.hasOwnProperty.call(prev, key)) next[key] = prev[key];
          }
          return next;
        });
      }, [state]);

      /** ★ U2：只刷新模型目录，不挡配置表单（不动 state/draft，不和保存/加载抢 busy）。 */
      const refreshModels = useCallback(async () => {
        setModelsBusy(true);
        try {
          const data = await callApi("models");
          setModels(data.models ?? { providers: [] });
        } catch (e) {
          // 目录刷新失败**不覆盖**页面主体错误（它是可重试的轻操作）
          setError(String(e.message ?? e));
        } finally {
          setModelsBusy(false);
        }
      }, []);

      /**
       * ★ C507：**目录空了就自己再问一次**（不用用户去找「刷新模型列表」）。
       *
       * 为什么加：面板的 provider/model 是 <select>，**前提是模型目录非空**；
       * 目录为空时它们退化成文本框 —— 用户看到的就是「模型选不了」。
       * 首屏那次 `state.models` 可能因为宿主服务还没热起来而为空，这里补一次幂等重试（只补一次）。
       */
      const modelsRetried = useRef(false);
      useEffect(() => {
        if (modelsRetried.current) return undefined;
        if (models === null) return undefined; // 首屏还没回来
        if (modelsAvailable(models)) return undefined; // 有目录就别多问
        modelsRetried.current = true;
        void refreshModels();
        return undefined;
      }, [models, refreshModels]);

      /**
       * ★ U5：复制升级命令。剪贴板可能不可用（非 https / 权限被拒 / 老 WebView）——
       * 失败时**什么都不做**：代码块本身 user-select:all，用户仍可点一下整段选中复制。
       */
      const copyUpdateCommand = useCallback((command) => {
        if (typeof command !== "string" || command === "") return;
        try {
          const clipboard = typeof navigator === "undefined" ? null : navigator.clipboard;
          if (clipboard !== null && clipboard !== undefined && typeof clipboard.writeText === "function") {
            Promise.resolve(clipboard.writeText(command))
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }
        } catch {
          /* 剪贴板被禁：保留可选中复制，不报错 */
        }
      }, []);

      /**
       * ★ C234：补账。dryRun=true 只报清单（不 resume、不调模型），false 才真补。
       * 拿不到引擎/控制器时服务端返回 503 + code —— 这里把 code 也显示出来，别只说"失败"。
       */
      const runBackfill = useCallback(async (dryRun) => {
        setBackfillBusy(true);
        try {
          // ★ C259：真跑时**按批**（每次最多 5 个）—— 单个 HTTP 请求里塞 12 个会话要挂 3 分钟，
          //   浏览器/宿主任何一侧超时都会让用户以为失败了（而服务端其实还在跑）。
          //   分批后每次请求 ≤ 5 个，剩下的由用户再点一次继续（面板会显示还剩多少）。
          // ★ C261：limit 与 perItemMs 一起收 —— 一个会话的**硬超时默认 3 分钟**，5 个就是 15 分钟挂在一个请求上。
          //   现在：每次最多 3 个、每个最多 90 秒（≈ 与引擎自己的收尾超时一致）⇒ 最坏 4.5 分钟、典型 45 秒。
          // ★ C262：perItemMs 必须**大于**引擎自己的收尾超时（`closeoutTimeoutMs` 默认 90s），
          //   否则外层超时和内层超时同时到点 —— 外层先开枪，用户看到的是笼统的 "timeout"，
          //   而不是引擎给出的具体原因。留 30 秒余量：120s 外层 / 90s 内层。
          if (dryRun) {
            const dry = await callApi("backfill", { dryRun: true });
            setBackfill(dry && dry.ok === false ? { error: dry.error ?? dry.code ?? "补账失败" } : dry);
            return;
          }
          // ★ C263：一次点击**自动跑多批**（每批仍 ≤3 个 / ≤4.5 分钟），最多 8 批（= 24 个会话）。
          //   为什么不再让用户每批点一次：12 个欠账要点 4 次，中间还得盯着；而每批本身已经很有界。
          //   任何一批报错就停（不带着错继续跑），已补的部分照常显示。
          let acc = null;
          for (let i = 0; i < 8; i += 1) {
            const batch = await callApi("backfill", { limit: 3, perItemMs: 120_000 });
            acc = mergeBackfill(acc, batch);
            setBackfill(acc);
            const rest = Number(acc?.due) - (Number(acc?.total) || 0);
            if (acc?.ok === false || !(rest > 0)) break;
          }
        } catch (e) {
          setBackfill({ error: String(e?.message ?? e) });
        } finally {
          setBackfillBusy(false);
        }
      }, []);

      /** 点一下只派一个补折子代理；不启动后台定时器，也不逐批复用旧的同步补账循环。 */
      const runBackfillSubagent = useCallback(async () => {
        setBackfillBusy(true);
        try {
          const request = backfillSubagentRequest(backfillRoute);
          const result = await callApi("backfill-subagent", {
            summarizationProvider: request.summarizationProvider,
            summarizationModel: request.summarizationModel,
          });
          setBackfill(result);
        } catch (e) {
          setBackfill({ error: String(e?.message ?? e) });
        } finally {
          setBackfillBusy(false);
        }
      }, [backfillRoute]);

      if (error !== null && state === null) {
        return h("div", { style: pageStyle },
          h("div", { style: styles.error }, error),
          h("div", { style: styles.fieldHint }, "host 半没加载时会出现这个错误 —— 需要重启 DSH（插件在启动时加载）。"),
          focusable("button", { style: styles.btn, onClick: load }, "重试"));
      }

      const latest = state?.latest ?? null;
      const today = state?.today ?? null;
      const health = state?.health ?? null;
      const cfg = state?.config ?? {};
      // ★ U4 ③：标题行右侧显示当前 profile（只读 host 已给的 state.profile / health.profile）。
      const profileName = profileLabel(state, health);
      const updateStatus = updateStatusText(update);
      const updateCommand = updateCommandText(update);
      const updateBanner = updateBannerText(update);

      const header = h("div", { style: styles.header },
        h("div", { style: styles.headerText },
          h("h1", { style: styles.h1 }, "上下文压缩"),
          h("p", { style: styles.sub }, "棋谱式增量 fold · 热清单每步重建 · 失败记忆逐字保留")),
        wide ? h("div", { style: styles.headerMeta },
          h("span", { style: styles.fieldHint }, "profile"),
          h("span", { style: styles.code }, profileName)) : null);

      /** 一级：是否正常工作永远第一张卡，不再随双栏开关消失。 */
      const status = compressionStatus(state, loadError);
      /**
       * 窗口占用条（design/css/gokifu.css:462 的 `.gk-bar`）。
       *
       * **分母只认宿主的模型目录**（`contextWindow`）：拿不到就不画，绝不退回 100 万这种猜出来的窗口
       * （`test/ui-layout.test.mjs:189-190` 明确禁止写死）。分子是上一次折叠后的上下文总量
       * （`latest.totalAfter`）—— 语义是「上次折叠之后上下文有多大」，不是实时占用。
       * 放在**已有的一行里**（不新增一行）：状态卡的几何被高度审计钉着，多一行会整体推高。
       */
      const windowTokens = resolveWindowTokens(models, draft?.summarizationProvider, draft?.summarizationModel);
      const usedTokens = typeof latest?.totalAfter === "number" && Number.isFinite(latest.totalAfter) ? latest.totalAfter : null;
      const occupancy = usedTokens !== null && typeof windowTokens === "number" && windowTokens > 0 ? Math.min(1, Math.max(0, usedTokens / windowTokens)) : null;
      const statusCard = h("div", { key: "status", style: styles.card, "data-panel-level": "primary", "data-status-kind": status.kind },
        h("div", { style: styles.cardHead },
          h("div", { style: styles.cardTitle }, "压缩状态"),
          h("span", { style: styles.statusPill(status.kind) }, status.label)),
        h("div", { style: styles.simpleLine },
          h("span", null, status.hint),
          occupancy === null ? null : h("div", {
            style: { ...styles.bar, flex: "1 1 120px", minWidth: "80px" },
            role: "img",
            "data-window-occupancy": String(Math.round(occupancy * 1000) / 1000),
            "aria-label": `上下文窗口占用 ${pct(occupancy)}（${fmt(usedTokens)} / ${fmt(windowTokens)} tok）`,
            title: `上次折叠后 ${fmt(usedTokens)} tok / 模型窗口 ${fmt(windowTokens)} tok`,
          }, h("span", { style: styles.barFill(occupancy) }))));

      /**
       * ★ U5 顶部横幅：真有新版时才在页面最上方说一次（不埋进设置里）。
       * 「升级命令」展开/收起，命令在可复制的代码块里。**这里不执行任何安装**，只陈述事实 + 给命令。
       */
      const updateNotice = updateBanner === ""
        ? null
        : h("div", { style: styles.banner },
            h("div", { style: styles.bannerRow },
              h("span", { style: styles.bannerLabel }, updateBanner),
              focusable("button", { style: styles.btn, onClick: () => setShowCommand((previous) => !previous) }, showCommand ? "收起命令" : "升级命令")),
            showCommand
              ? h("div", { style: styles.codeBlock },
                  h("code", { style: styles.codeText }, updateCommand === "" ? "—" : updateCommand),
                  h("div", { style: styles.actions },
                    focusable("button", { style: styles.btn, onClick: () => copyUpdateCommand(updateCommand) }, copied ? "已复制" : "复制命令")))
              : null);

      const pendingRecovery = state?.pendingRecovery ?? null;
      const pendingNotice = pendingRecovery === null || typeof pendingRecovery !== "object"
        ? null
        : h("div", { style: styles.banner, "data-pending-recovery": String(pendingRecovery.state ?? "") },
            h("span", { style: styles.bannerLabel }, `上一份暂存未作为编辑基线（${pendingRecovery.reason ?? pendingRecovery.state ?? "已失效"}）；当前表单来自最新实时配置。保存时会先确认是否丢弃旧暂存，不会静默覆盖实时文件。`));

      /** 更新只留一行状态与一个动作；版本号、发布时间、检查时间不再堆进总览。 */
      const updateCard = h("div", { key: "update", style: styles.simpleLine },
        h("span", null, `检查更新：${updateStatus}`),
        focusable("button", { style: styles.btn, disabled: updateBusy, onClick: () => { void runUpdateCheck(true); } }, updateBusy ? "检查中…" : "重新检查"),
        update?.error ? h("span", null, `检查失败：${update.error}`) : null);

      /** 活跃会话只留身份；12 项图/窗口/失败统计不再堆在总览。 */
      const latestCard = h("div", { key: "latest", style: styles.simpleLine },
        `最近活跃会话：${latest?.session ?? "还没有棋谱"}`);

      const allFoldMarks = Array.isArray(state?.foldMarks) ? state.foldMarks : [];
      const recentFoldLimit = updateBanner === "" ? RECENT_FOLD_LIMIT : RECENT_FOLD_LIMIT_WITH_UPDATE;
      const recentFoldMarks = allFoldMarks.slice(0, recentFoldLimit);
      const foldListCard = h(FoldList, { key: "recent-folds", marks: recentFoldMarks, compact: true, title: "最近折痕" });
      const fullFoldListCard = h(FoldList, { key: "all-folds", marks: allFoldMarks, title: "折痕列表" });

      /** 今日只给一行：次数、遮蔽 token、估算成本；usage 覆盖率与峰时次数不堆进总览。 */
      const todayCard = today
        ? h("div", { key: "today", style: styles.card, "data-panel-level": "primary" },
            h("div", { style: styles.cardTitle }, "今日投入产出"),
            h("div", { style: styles.simpleLine },
              `今日折叠 ${fmt(today.folds)} 次 · 合计遮蔽 ${fmt(today.shadowed)} tok · 今日成本（估算） ${costText(today, false)}`))
        : null;

      // ★ U2：模型目录为空时的轻提示 + 刷新按钮（不挡表单；目录拿不到时两个键仍是自由文本）。
      const modelsNotice = modelsAvailable(models)
        ? null
        : h("div", { style: styles.modelsNotice },
            h("span", { style: styles.fieldHint }, "模型目录未取到 —— provider / model 可手填；"),
            focusable("button", { style: styles.btn, disabled: modelsBusy, onClick: refreshModels }, modelsBusy ? "刷新中…" : "刷新模型列表"));

      const renderField = (field) => h(Field, {
        key: field.key,
        field,
        value: draft[field.key],
        defaultValue: state?.defaults?.[field.key],
        models,
        providerValue: draft.summarizationProvider,
        gridStyle: fieldGrid.style,
        // 脏标记：与底部「未保存：…」同源（dirtyKeys），右侧 2px 竖线 + 标签加粗。
        dirty: dirtyKeys.includes(field.key),
        onChange: (key, value) => setDraft((prev) => ({ ...prev, [key]: value })),
      });
      // ★ C688：手写表 + host 下发的新键（已手写的键零变化，只补面板漏掉的）
      // ★ C690：手写表先与 host 的 range 对齐（数值域以 host 为准），再补面板缺的键。
      const hostByKey = fieldsByKey(state);
      const panelFields = FIELDS.map((f) => withHostRange(f, hostByKey)).concat(fieldsFromState(state));
      const commonFields = COMMON_FIELD_KEYS.map((key) => panelFields.find((field) => field.key === key)).filter((field) => field !== undefined);
      const advancedFields = panelFields.filter((field) => !COMMON_FIELD_KEYS.includes(field.key));
      const paramsCard = h("div", { style: styles.card },
        h("div", { style: styles.cardTitle }, "常用配置（4 个控件）"),
        modelsNotice,
        commonFields.map(renderField));
      const advancedParamsCard = h("div", { style: styles.card },
        h("div", { style: styles.cardTitle }, `高级参数（${advancedFields.length} 项）`),
        advancedFields.map(renderField));

      const actions = h("div", { style: styles.actions },
        focusable("button", { style: styles.btnPrimary, disabled: busy || dirtyKeys.length === 0, onClick: save }, busy ? "保存中…" : dirtyKeys.length > 0 ? `保存（${dirtyKeys.length} 项改动）` : "保存"),
        focusable("button", { style: styles.btn, disabled: busy, onClick: resetDefaults }, "恢复默认"),
        focusable("button", { style: styles.btn, disabled: busy, onClick: load }, "刷新"),
        h("span", { style: styles.fieldHint }, dirtyKeys.length > 0 ? `未保存：${dirtyKeys.join("、")}` : ""));

      const notices = [
        saved ? h("div", { style: styles.note },
          saved.changed?.length > 0
            ? saved.applied === false
              // ★ C694（AB 复核 B1，零代价修正）：宿主**只写 staging 不写实时文件**（C664 的刻意设计：
              //   运行中改 `profiles/*/cordis.patch.yml` 会整树热重载、可能让 host exit(1)）。
              //   但面板此前一律宣称「重启即生效」—— 那是**假话**：光重启不会应用，必须先跑应用脚本。
              //   用户改了配置、重启、发现没变，就再也找不到问题在哪。这里把话说全：暂存在哪、要跑什么。
              ? (() => {
                  const commands = applyPendingCommands(saved.profile ?? state?.profile ?? state?.health?.profile ?? "desktop", saved.home, state?.platform);
                  const windowsPart = commands.windows === null ? "Windows CMD 无法安全引用含 % 的路径，请改用 PowerShell" : `Windows CMD：${commands.windows}`;
                  return `已暂存 ${saved.changed.length} 个 preset 到 .pending（**尚未生效**，引擎不读取未应用的 .pending）：请**先完全关闭 DSH**，再按你的终端运行应用命令 —— Linux / macOS（bash/zsh）：${commands.posix} ；Windows PowerShell：${commands.powershell} ；${windowsPart} 。应用后再启动 DSH 并正常退出一次（让退出钩子重算机器级覆盖），随后再次启动验证；关闭 foreignPresets 时这次退出用于撤销旧覆盖。备份：${saved.backup ?? "—"}`;
                })()
              : `已写入 ${saved.changed.length} 个 preset 并已生效。备份：${saved.backup ?? "—"}`
            : "没有改动（值与当前一致）。") : null,
        error !== null ? h("div", { style: styles.error }, error) : null,
        state?.configFile ? h("div", { style: styles.code }, `配置来源：${state.configFile}`) : null,
      ].filter((node) => node !== null);

      const healthCard = h("div", { style: styles.card },
        h("div", { style: styles.cardTitle }, "健康检查"),
        h("div", { style: styles.simpleLine },
          `已安装 ${health?.installed === true ? "是" : "否"} · 已接管 ${health?.mounted === true ? "是" : "否"} · 单实例 ${health?.singleInstance === true ? "是" : "否"}`));

      // 补折只留一个主动作：本次可选 provider/model，点击后派一个子代理；旧 dryRun 逻辑保留给既有审计。
      const backfillText = backfillLines(backfill);
      const hasBackfillCatalog = backfillCatalogAvailable(models);
      const backfillCard = h("div", { key: "backfill", style: styles.card },
        h("div", { style: styles.cardTitle }, "补折（点一下派一个子代理）"),
        h("div", { style: styles.actions },
          h("div", { style: { flex: "1 1 180px", minWidth: 0 }, "data-backfill-provider": "summarizationProvider" },
            hasBackfillCatalog
              ? h(SummaryProviderPicker, {
                  value: backfillRoute.summarizationProvider,
                  models,
                  onChange: (next) => setBackfillRoute((previous) => ({ ...previous, summarizationProvider: next, summarizationModel: "" })),
                })
              : focusable("input", {
                  type: "text", style: styles.input, value: backfillRoute.summarizationProvider, placeholder: "provider（留空跟随当前路由）",
                  onChange: (event) => setBackfillRoute((previous) => ({ ...previous, summarizationProvider: event.target.value })),
                })),
          h("div", { style: { flex: "1 1 180px", minWidth: 0 }, "data-backfill-model": "summarizationModel" },
            hasBackfillCatalog
              ? h(SummaryModelPicker, {
                  value: backfillRoute.summarizationModel,
                  providerValue: backfillRoute.summarizationProvider,
                  models,
                  onChange: (next, extra) => setBackfillRoute((previous) => ({
                    ...previous,
                    summarizationModel: next,
                    ...(extra?.provider === undefined ? {} : { summarizationProvider: extra.provider }),
                  })),
                })
              : focusable("input", {
                  type: "text", style: styles.input, value: backfillRoute.summarizationModel, placeholder: "model（留空跟随当前路由）",
                  onChange: (event) => setBackfillRoute((previous) => ({ ...previous, summarizationModel: event.target.value })),
                }))),
        h("div", { style: styles.actions },
          focusable("button", {
            style: styles.btn,
            disabled: backfillBusy,
            "data-backfill-subagent": "true",
            title: "补折：点一下派一个子代理",
            onClick: () => { void runBackfillSubagent(); },
          }, backfillBusy ? "补折中…" : "开始补账")),
        h("div", { style: styles.simpleLine }, backfillText[0] ?? "—"));

      // 唯一信息注册表：三张主卡 + 活跃会话/更新单行 + 补账，防止「定义了却漏摆」。
      const rightColumn = [statusCard, todayCard, foldListCard, backfillCard, latestCard, updateCard].filter((node) => node !== null);
      const primaryCards = rightColumn.filter((node) => node === statusCard || node === todayCard || node === foldListCard);
      const diagnosticCards = rightColumn.filter((node) => !primaryCards.includes(node));

      let activePanel;
      if (activeTab === "folds") {
        activePanel = h("div", {
          key: "folds", id: "gokifu-folds-panel", style: styles.tabPanel,
          "data-panel-view": "folds", role: "region", "aria-labelledby": "gokifu-folds-tab",
        }, fullFoldListCard);
      } else if (activeTab === "config") {
        activePanel = h("div", {
          key: "config", id: "gokifu-config-panel", style: styles.tabPanel,
          "data-panel-view": "config", role: "region", "aria-labelledby": "gokifu-config-tab",
        },
          paramsCard,
          h("div", { style: styles.advancedWarning }, "以下参数影响折叠时机与成本，改错会导致摘要截断、缓存失效或重复扣费"),
          advancedParamsCard,
          actions,
          ...notices);
      } else {
        activePanel = h("div", {
          key: "overview", id: "gokifu-overview-panel", style: styles.tabPanel,
          "data-panel-view": "overview", role: "region", "aria-labelledby": "gokifu-overview-tab",
        },
          h("div", { style: wide ? styles.overviewSummary : styles.column }, statusCard, todayCard),
          h("div", { style: wide ? styles.overviewBody : styles.column, "data-overview-body": "true" },
            foldListCard,
            h("div", { style: styles.overviewSide }, healthCard, ...diagnosticCards)));
      }

      return h("div", { style: pageStyle },
        header,
        pendingNotice,
        updateNotice,
        h(PanelTabs, { active: activeTab, onChange: setActiveTab }),
        activePanel);
    }

    /* ───────────────────────── 图标 + 注册 ───────────────────────── */

    /** 官方 primitives 的最小 React 适配层；只提供画布，不创造图元。 */
    function OfficialIcon(props) {
      const size = props?.size ?? 16;
      return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" }, props.children);
    }

    /**
     * 官方 IconCompactOutlineRegular（same 图元，非 derived）。
     * 来源：dsh-ui-official/assets/icons/sidebar/compact.jsx:1-2。
     * sha256：ecf9b854d8f8f390ccfae6a3819761630fa5032282a397d5ea0afdd070dfdfc2。
     * 仅把官方 d.jsx 适配成本文件已有的 h=React.createElement；path 数据不改。
     */
    function Icon(props) {
      return h(OfficialIcon, { size: props?.size ?? 16 },
        h("path", { opacity: "0.35", d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z", stroke: "currentColor" }),
        h("path", { d: "M8 1.5C8.85359 1.5 9.69883 1.66813 10.4874 1.99478C11.2761 2.32144 11.9926 2.80022 12.5962 3.40381C13.1998 4.00739 13.6786 4.72394 14.0052 5.51256C14.3319 6.30117 14.5 7.14641 14.5 8", stroke: "currentColor" }));
    }

    /**
     * 官方 IconChevronDownOutlineRegular。
     * 来源：dsh-ui-official/assets/icons/composer/chevron-down.jsx:1。
     * sha256：865d156be1a74c3829a50acb1b56a59007b9c4280886fe728a5b0ff096a17632。
     */
    function ChevronDownIcon(props) {
      return h(OfficialIcon, { size: props?.size ?? 14 },
        h("path", { d: "M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6", stroke: "currentColor" }));
    }

    /**
     * 官方 IconCheckOutlineRegular，只给完全相等的当前项。
     * 来源：dsh-ui-official/assets/icons/composer/check.jsx:1。
     * sha256：3b47a8c21d5bf626867f2d6b45a6ff8b2f7362123cfa76de5a395a2b2916bb8c。
     */
    function CheckIcon(props) {
      return h(OfficialIcon, { size: props?.size ?? 16 },
        h("path", { d: "M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4", stroke: "currentColor" }));
    }

    function apply(ctx) {
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 30, label: () => "上下文压缩" },
          Icon,
        ));
      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID }, Page));
    }

    exports.name = "gokifu-compact-ui";
    exports.inject = ["slots"];
    exports.apply = apply;

    /**
     * 测试用纯逻辑出口（★ U2）。**只是加法**：不改变 `window.__ModuleLoader__.load` 的既有契约
     * （模块 id / exports.name / inject / apply 都没动）。本文件是 classic script，
     * 不能用 ESM `export` 语法，所以挂在 exports 上；test/ui-layout.test.mjs 用
     * `new Function("window", src)` 加载后直接断言 —— 不渲染 React、不需要 DOM。
     */
    exports.__testables = {
      TWO_COLUMN_MIN_WIDTH,
      VIEWPORT_QUERY,
      FOCUS_OUTLINE,
      applyPendingCommands,
      focusRing,
      focusable,
      layoutFor,
      FIELD_STACK_BELOW_WIDTH,
      SPACING,
      fieldGridFor,
      describeProviderSelection,
      describeModelSelection,
      profileLabel,
      updateStatusText,
      updateBannerText,
      updateCommandText,
      backfillLines,
      backfillCatalogAvailable,
      backfillSubagentRequest,
      costText,
      mergeBackfill,
      summaryRouteText,
      formatTimestamp,
      formatFoldTimestamp,
      foldTriggerInfo,
      foldUsageText,
      foldCompletionText,
      RECENT_FOLD_LIMIT,
      COMMON_FIELD_KEYS,
      THRESHOLD_TIERS,
      thresholdTierValue,
      thresholdPatchForSave,
      compressionStatus,
      estimateFirstScreenHeight,
      estimateSimpleOverviewHeight,
      PANEL_TABS,
      PanelTabs,
      Field,
      Page,
      FoldList,
      modelsAvailable,
      modelGroups,
      resolveWindowTokens,
      styles,
      FIELDS,
      fieldsFromState,
      withHostRange,
      fieldsByKey,
    };

    return module.exports;
  },
});
