/**
 * backfill-route.mjs —— 补账子代理的**路由与结果判定**（C684 · P1 归位第六次搬迁）
 *
 * 两个纯函数，原来在 `src/engine.mjs` 的引擎类前面：
 *   · `backfillSubagentRoute` —— 按钮的一次性路由：**两个值都给了**才采用面板显式覆盖，否则使用
 *     传入的受信回落目标（已保存摘要设置 / DSH 默认模型）；**不继承活跃父代理自己的路由**，
 *     因为父代理是按最近活跃/根代理挑的，与欠账队列里选中的归档历史无归属关系；
 *   · `backfillSubagentOutcome` —— 子代理只负责生成摘要；**没正常完成 / 产出空摘要都算失败**，
 *     是否补折成功由离线折叠写回结果另行判定（别在这里提前宣布成功）。
 *
 * 不 import 任何宿主包、不读盘、不发网络。**搬迁纪律**：逐字复制，逻辑零改动。
 */

/**
 * 按钮的一次性路由：两个值都给了才采用面板显式覆盖；否则使用已保存摘要设置 / DSH 默认模型等
 * 受信回落目标。父代理只负责派发子代理，它的当前路由不因“自己正在用”就成为归档历史的授权路由。
 */
export function backfillSubagentRoute(options = {}, fallback = null) {
  const requestedProvider = String(options.summarizationProvider ?? options.provider ?? "").trim();
  const requestedModel = String(options.summarizationModel ?? options.model ?? "").trim();
  const explicit = requestedProvider !== "" && requestedModel !== "";
  const fallbackProvider = String(fallback?.provider ?? "").trim();
  const fallbackModel = String(fallback?.model ?? "").trim();
  const useFallback = !explicit && fallbackProvider !== "" && fallbackModel !== "";
  return {
    provider: explicit ? requestedProvider : useFallback ? fallbackProvider : "",
    model: explicit ? requestedModel : useFallback ? fallbackModel : "",
    explicit,
  };
}

/** 子代理只负责生成摘要；是否补折成功由现有离线折叠写回结果另行判定。 */
export function backfillSubagentOutcome(result) {
  const text = String(result?.structured?.text ?? "");
  if (result?.stopReason !== "completed") {
    return { ok: false, text: "", error: `补折子代理未正常完成（${String(result?.stopReason ?? "unknown")}）` };
  }
  if (text.trim() === "") return { ok: false, text: "", error: "补折子代理没有产出摘要" };
  return { ok: true, text, error: null };
}

/**
 * 列出宿主 `subagents` 服务已注册的后端名。
 *
 * 为什么不能只写 `runtime.list?.()`：`0.2.2-rc.2` 与 `0.3.0-rc.1` / `rc.3` 的 `SubagentService`
 * **都没有 `list()`**（方法表里只有 `registerProvider` / `getProvider` / `expectProvider` /
 * `startActivation` / `capacityOf` / `rootOf` …）。真正的注册表是类字段 `providers`
 * （`Map<string, provider>`），实例上可读。只认 `list` 的后果是：补折按钮在**任何**宿主上
 * 都报「没有可用的子代理后端」，而测试里的假对象恰好带 `list`，把这个缺口盖住了。
 *
 * 三条路按「公开程度」降序，任一条能给出非空字符串数组就停：
 *   ① `list()` —— 将来宿主补上这个方法就用它，不多依赖内部字段；
 *   ② `providers` Map 的 keys —— 两代的真实形状；
 *   ③ `getProvider(name)` 逐个探已知名 —— 连注册表字段改名也撑得住（宿主装配里
 *      `providerName: spawn` / `fork`，见 `dsh-base/cordis.patch.yml`）。
 *
 * @param {any} runtime `ctx.subagents`
 * @param {string[]} [known] 最后一路要探的名字
 * @returns {string[]} 后端名（可能为空数组，调用方负责报错，不许在这里假定有）
 */
export function listSubagentBackends(runtime, known = ["spawn", "fork"]) {
  if (runtime === null || runtime === undefined) return [];
  const clean = (names) => (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && name !== "");
  if (typeof runtime.list === "function") {
    try {
      const got = clean(runtime.list());
      if (got.length > 0) return got;
    } catch {
      /* 这一路坏了不是错误，落到下一路 */
    }
  }
  const registry = runtime.providers;
  if (registry !== null && registry !== undefined && typeof registry.keys === "function") {
    try {
      const got = clean([...registry.keys()]);
      if (got.length > 0) return got;
    } catch {
      /* 同上 */
    }
  }
  if (typeof runtime.getProvider === "function") {
    return known.filter((name) => {
      try {
        return runtime.getProvider(name) !== undefined;
      } catch {
        return false;
      }
    });
  }
  return [];
}
