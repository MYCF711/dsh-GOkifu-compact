/**
 * offline-tool-guard —— 归档补折子代理独立 preset 的唯一成员。
 *
 * 宿主 `subagents.startActivation` 默认让子代理继承父代理的 preset / 工具集；
 * `agentOptions` 没有工具白名单字段。因此补折派发使用独立 preset（不继承父级工具），
 * 并在该 preset 挂载本守卫：把当前可见的全局工具全部 deny，只留下子代理自带的
 * `structured_output`（它直接注册在子 Agent 作用域，不受祖先 restrict 遮蔽）。
 *
 * 目标：日志里夹带的行动请求无法诱使摘要子代理执行文件/命令/网络工具。
 */
export const name = "gokifu-offline-tool-guard";
export const inject = ["tools"];

export function apply(ctx) {
  const tools = ctx.tools;
  if (!tools || typeof tools.restrict !== "function") {
    throw new Error("gokifu offline guard: host tools.restrict is unavailable; refusing to run unrestricted summary child");
  }
  let defs;
  try {
    if (typeof tools.definitions === "function") defs = tools.definitions();
    else if (typeof tools.getAll === "function") defs = tools.getAll();
    else throw new Error("host tools registry exposes neither definitions() nor getAll()");
  } catch (error) {
    throw new Error(`gokifu offline guard: cannot enumerate inherited tools to restrict them (${String(error?.message ?? error)})`);
  }
  if (!Array.isArray(defs)) {
    throw new Error("gokifu offline guard: inherited tool enumeration did not return an array");
  }
  // PTC/code 模式下根注册表只暴露保留名 run_code；底层原生工具仍会进入代码执行器的
  // 绑定表（PTC 绑定解析走同一份按作用域可见的注册视图）。不能把 run_code 从 deny 名单
  // 过滤后继续（既不能 deny 保留名，过滤后 names 为空还会直接放行），必须用 allow: []：
  // 它遮蔽所有继承工具（含未来动态新增的），而子代理自己作用域的 structured_output
  // 不是继承项、仍然可用。native 模式保持原有按枚举名单 deny 的行为。
  if (defs.some((tool) => tool?.name === "run_code")) {
    tools.restrict({ allow: [] });
    return;
  }
  const names = [...new Set(defs.map((tool) => tool?.name).filter((n) => typeof n === "string" && n !== "" && n !== "structured_output"))];
  if (names.length === 0) return;
  tools.restrict({ deny: names });
}
