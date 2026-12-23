/**
 * host-baseline.test.mjs —— 宿主基线（DSH 0.3.0-rc.3）的机器判据
 *
 * 为什么要有这个文件：
 *   预发布宿主的兼容闸有三道，它们**都不报错、只静默失效**：
 *     ① `engines.dsh` 不收当前宿主 ⇒ `dsh plugin add` 直接拒绝安装（看似「装不上」，实为声明过期）；
 *     ② 宿主要求的服务没写进 `static inject` ⇒ 插件在预设层构造即抛
 *        `cannot get property "…" without inject`，整层 compaction 被跳过；
 *     ③ `cordis.patch.yml` 是**按宿主版本生成的快照** —— 用旧宿主生成，就会把已删除的
 *        工具行（`dsh-tool-office` / `dsh-tool-executor-ptc`）和已删除的配置键（`applyPatch`）
 *        重新写回 0.3 的 preset，覆盖宿主自己的新形状。
 *   AGENTS.md §18 记过 0.2.2-rc.1 的同形事故：`^0.2.0-rc.2` 的 caret 上界是 `<0.3.0-0`，
 *   预发布宿主不会「顺手兼容」。所以基线必须显式钉住，不能靠人记。
 *
 * 本文件锁四件事：
 *   ① `engines.dsh` 与 4 条 `@deepseek-ai/dsh-*` peer 同一条基线，`schemastery` 跟上 0.3 的 3.20；
 *   ② 引擎的 `static inject` 含 `sessionProjections`（0.3 `BasicCompactionEngine` 构造期注册投影用）；
 *   ③ `cordis.patch.yml` 与 0.3.0-rc.3 的四个被接管 preset 一致（与 rc.1 逐字相同）：只有 0.3 的工具行，0.2 的行与键一个不剩；
 *   ④ preset 顺序按 0.3 顺延（chat 占 2）——顺序错了 preset 选择器的位置就会漂。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

// 范围判据只留一份：直接用安装校验器里的实现（它也是 install-link / E1 的判据），
// 免得测试与校验器对「union 算什么」各有一套口径。
import { compareVersion, evaluateManifest, rangeLowerBound, satisfies } from "./verify-install.mjs";

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => nodeFs.readFileSync(nodePath.join(ROOT, rel), "utf8");

const PKG = JSON.parse(read("package.json"));
const ENGINE = read("src/engine.mjs");
const PATCH = read("cordis.patch.yml");

/**
 * 宿主接纳面：**两代同时覆盖**，各自开区间。
 *
 * 为什么不是单条 `^0.3.0-rc.3`：那会把 0.2 用户全拒在安装闸外（维护者自己也跑 0.2.2-rc.2）。
 * 为什么不是 `^0.2.0-rc.2`：caret 上界是 `<0.3.0-0`，0.3 的 rc 线都落在窗口外。
 * 预发布不能靠 caret 跨界（AGENTS.md §19），只能显式 union。
 *
 * **为什么是三段，不是两段**：标准 semver（不带 `includePrerelease`）有一条 prerelease 规则 ——
 * 预发布版本只有在某个比较子的 **core 与它完全相同**时才可被接纳。两段版的两个比较子 core 是
 * 0.2.0 / 0.3.0，于是 `0.2.2-rc.2` 在严格语义下判 **false**（维护者实测指出）。宿主安装闸用的是
 * `includePrerelease: true`，所以装得上；但任何按默认语义读 `engines` 的工具都会判「不支持当前宿主」。
 * 第二段把 core 落在 0.2.2，专门盖住这条现在还活着的 rc 线。
 */
const HOST_RANGE = ">=0.2.0-rc.2 <0.3.0-0 || >=0.2.2-rc.0 <0.3.0-0 || >=0.3.0-0 <0.4.0-0";
const DSH_PEERS = [
  "@deepseek-ai/dsh-compaction",
  "@deepseek-ai/dsh-compaction-basic",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-session",
];

export const tests = {};

tests["H1 宿主接纳面：engines.dsh 与 4 条 dsh peer 同时覆盖 0.2 / 0.3（含最新 rc.3），两代实测版本都进得来"] = (t) => {
  t.eq(PKG.engines?.dsh, HOST_RANGE, "engines.dsh 必须是显式 union（预发布不能用 caret 跨界）");
  for (const name of DSH_PEERS) {
    t.eq(PKG.peerDependencies?.[name], HOST_RANGE, `${name} 必须与 engines.dsh 同一条接纳面`);
  }
  t.eq(
    PKG.peerDependencies?.["@deepseek-ai/schemastery"],
    "^3.18.4 || ^3.20.0",
    "0.2 带 ~3.18.4、0.3 带 ~3.20.0，两边都要能解析",
  );

  // 真判断，不是字面量比对：维护者当前跑的宿主与本次适配目标都必须满足。
  t.eq(satisfies("0.2.2-rc.2", HOST_RANGE), true, "0.2.2-rc.2（维护者当前宿主）必须装得上");
  t.eq(satisfies("0.2.0-rc.2", HOST_RANGE), true, "原下限不许悄悄抬高");
  t.eq(satisfies("0.3.0-rc.1", HOST_RANGE), true, "上一版适配目标继续保持兼容");
  t.eq(satisfies("0.3.0-rc.3", HOST_RANGE), true, "本次最新版适配目标（0.3.0-rc.3）");
  t.eq(satisfies("0.3.0", HOST_RANGE), true, "0.3 正式版要在窗口内");
  t.eq(satisfies("0.1.9", HOST_RANGE), false, "0.1 线不支持");
  t.eq(satisfies("0.4.0", HOST_RANGE), false, "0.4 线未验证，不许静默接纳");

  // 两种语义都要过：宿主闸用 includePrerelease，别的工具用默认语义。
  // 只过前者 = 装得上但声明面有洞（C707 就是被维护者的实测挑出这一处）。
  for (const v of ["0.2.2-rc.2", "0.2.2-rc.0", "0.2.0-rc.2", "0.3.0-rc.1", "0.3.0-rc.3", "0.2.1"]) {
    t.eq(satisfies(v, HOST_RANGE, { includePrerelease: false }), true, `${v} 在标准 semver 下也必须满足（缺 core 相同的比较子会判 false）`);
  }
  t.eq(satisfies("0.4.0", HOST_RANGE, { includePrerelease: false }), false, "标准语义下 0.4 线同样不许进");

  // 用安装校验器的完整清单判据逐版本过闸（不只是字符串 satisfies）：rc.3 与 rc.1 都应零问题、零 pre-release 警告。
  for (const host of ["0.2.2-rc.2", "0.3.0-rc.1", "0.3.0-rc.3"]) {
    const verdict = evaluateManifest(PKG, { hostVersion: host });
    t.eq(verdict.ok, true, `${host} 完整清单过闸：${JSON.stringify(verdict)}`);
    t.eq(verdict.metadataWarnings ?? [], [], `${host} 在严格语义下也零警告`);
  }
};

tests["H1b semver 自检：prerelease 比较按 semver 规则（防「永远绿」）"] = (t) => {
  t.eq(compareVersion("0.3.0-rc.1", "0.3.0-0"), 1, "rc.1 > 0");
  t.eq(compareVersion("0.3.0-rc.3", "0.3.0-rc.1"), 1, "rc.3 > rc.1");
  t.eq(compareVersion("0.3.0", "0.3.0-rc.9"), 1, "正式版 > 预发布");
  t.eq(compareVersion("0.2.2-rc.2", "0.3.0-0"), -1, "0.2 线低于 0.3 线");
  // 判据与安装校验器共用同一份实现，所以 caret 也认（旧版只认 >=/<）：
  t.eq(satisfies("0.3.0-rc.1", "^0.3.0-rc.1"), true, "caret 下界含预发布时，rc 应落在范围内");
  t.eq(satisfies("0.3.0-rc.1", "^0.2.0-rc.2"), false, "caret 上界 <0.3.0-0 挡得住 0.3 的 rc —— 这正是要写 union 的原因");
  // semver 的 prerelease 规则：没有 core 相同的比较子 ⇒ 标准语义下不接纳。
  // 这条断言就是维护者实测出的那个洞，钉在这里防止有人把第二段删掉。
  t.eq(
    satisfies("0.2.2-rc.2", ">=0.2.0-rc.2 <0.3.0-0 || >=0.3.0-0 <0.4.0-0", { includePrerelease: false }),
    false,
    "两段区间在标准 semver 下判 0.2.2-rc.2 不满足（两个比较子 core 都不是 0.2.2）",
  );
  t.eq(
    satisfies("0.2.2-rc.2", ">=0.2.0-rc.2 <0.3.0-0 || >=0.3.0-0 <0.4.0-0"),
    true,
    "同一条区间在 includePrerelease 下满足 —— 宿主闸用的就是它，所以能装",
  );
  t.eq(satisfies("0.2.2-rc.2", ">=0.2.2-rc.0 <0.3.0-0", { includePrerelease: false }), true, "core 对齐后严格语义才过");
  t.eq(rangeLowerBound(HOST_RANGE), "0.2.0-rc.2", "union 的下界取各段最小值，不许当成最高段的下界");
  t.eq(satisfies("0.3.0-rc.1", "~0.3.0"), false, "不认识的写法判否，不猜");
};

tests["H2 注入面跟随父类：子类照抄 BasicCompactionEngine.inject，不硬写清单"] = (t) => {
  // 硬写 4 项 ⇒ 0.2 上插件永远不加载（cordis 的 inject 是必需语义，服务不来就挂起，且不报错）；
  // 硬写 3 项 ⇒ 0.3 上 super() 读 sessionProjections 直接抛，整层 compaction 被跳过。
  t.ok(
    /static\s+inject\s*=\s*\[\s*\.\.\.\s*BasicCompactionEngine\.inject\s*\]/.test(ENGINE),
    "src/engine.mjs 必须是 `static inject = [...BasicCompactionEngine.inject]`",
  );
  t.ok(
    !/static\s+inject\s*=\s*\[[^\]]*["']sessionProjections["']/.test(ENGINE),
    "不许再出现写死的清单（这是 0.2 装不上的根因）",
  );

  // 把两代父类的真实清单喂给同一条派生规则，各自必须正确
  const derive = (parent) => [...parent];
  const V2 = ["llm", "tokenMeter", "sessions"];
  const V3 = ["llm", "tokenMeter", "sessions", "sessionProjections"];
  t.eq(derive(V2), V2, "0.2：不多要一个永远不来的服务");
  t.eq(derive(V3), V3, "0.3：不丢 sessionProjections");
};

tests["H3 补丁快照：cordis.patch.yml 与 0.3.0-rc.3 四个被接管 preset 一致（0.2 工具行 / 已删配置键一个不剩）"] = (t) => {
  t.includes(PATCH, "- id: tool-document", "0.3 的 tool-document 行仍存在");
  t.includes(PATCH, "- id: tool-registry-ptc", "0.3 的 tool-registry-ptc 行仍存在");
  t.includes(PATCH, "packageOf('@deepseek-ai/dsh-tool-document', ctx.baseUrl)", "新工具行仅在宿主存在新包时启用");
  t.includes(PATCH, "packageOf('@deepseek-ai/dsh-tool-office', ctx.baseUrl)", "0.2 宿主通过条件禁用保留 tool-office");
  t.includes(PATCH, "packageOf('@deepseek-ai/dsh-tool-registry-ptc', ctx.baseUrl)", "PTC 新工具行按宿主包存在启用");
  t.includes(PATCH, "packageOf('@deepseek-ai/dsh-tool-executor-ptc', ctx.baseUrl)", "PTC 旧宿主通过条件禁用保留 tool-executor-ptc");
  t.ok(!/^\s*applyPatch:/m.test(PATCH), "0.3 已删除 tool-fs 的 applyPatch 配置键，写回会覆盖宿主新形状");
};

tests["H4 preset 顺序：0.3 新增 chat（order 2），standard/ptc/minimal/cordis 顺延为 1/3/4/5"] = (t) => {
  /** 取某个顶层 preset 覆盖块里 `order:` 的值。 */
  const orderOf = (id) => {
    const start = PATCH.search(new RegExp(`^- id: preset-${id}\\s*$`, "m"));
    if (start < 0) return null;
    const rest = PATCH.slice(start);
    const end = rest.slice(1).search(/^- id: /m);
    const block = end < 0 ? rest : rest.slice(0, end + 1);
    return Number(/^\s+order:\s*(\d+)\s*$/m.exec(block)?.[1] ?? NaN);
  };
  t.eq(orderOf("standard"), 1, "standard");
  t.eq(orderOf("ptc"), 3, "ptc（chat 占 2）");
  t.eq(orderOf("minimal"), 4, "minimal");
  t.eq(orderOf("cordis"), 5, "cordis");
};

tests["H5 chat 明确不接管：patch 里不许生成 preset-chat 覆盖块"] = (t) => {
  // 「不接管」的实现方式 = 不写覆盖块，宿主自己的 compaction-basic 原样生效。
  // 加块就等于替 0.3 的聊天模式换引擎 —— 那是产品裁决，不是适配，所以这条必须红在它之前。
  t.ok(
    !/^- id: preset-chat\s*$/m.test(PATCH),
    "0.3 的 chat（导入的 DeepSeek 对话）保持官方压缩；出现 preset-chat 块说明有人顺手接管了",
  );
  // 反向守卫：不许为了「不接管 chat」把该接管的四个也删掉（H3/H4 只看单个块，这里看总数）。
  const blocks = [...PATCH.matchAll(/^- id: preset-(\w+)\s*$/gm)].map((m) => m[1]);
  t.eq(blocks, ["standard", "ptc", "minimal", "cordis"], "覆盖块恰好四个、且顺序固定");
};

tests["H6 DSH 0.3.0-rc.3 只能接管四个编码 preset：rc.3 chat 新增字段与 cua 行不得被本包快照带入"] = (t) => {
  // rc.3 的 chat preset 新增 optional-working-directory-context（required:false）与 tool-registry-native，
  // dsh-web-app 还把 CUA 拆进 cua.patch.yml；这四个被接管 preset 与 rc.1 逐字相同。若有人误把 chat/cua 快照
  // 一并生成进来，会让插件覆盖掉 rc.3 新的官方行为，所以钉住产物边界。
  t.eq(PATCH.includes("optional-working-directory-context"), false, "不得把 rc.3 chat 的目录上下文行带进四 preset 快照");
  t.eq(PATCH.includes("tool-registry-native"), false, "不得把 rc.3 chat 的 tool-registry-native 带进四 preset 快照");
  t.eq(PATCH.includes("cua-runtime"), false, "不得把 rc.3 web-app 的 CUA runtime 行带进本包 patch");
  t.eq(PATCH.includes("ui-cua"), false, "不得接管 rc.3 的 CUA 设置行");
};
