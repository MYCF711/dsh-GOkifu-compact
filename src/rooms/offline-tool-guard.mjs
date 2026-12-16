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
  const names = [...new Set(defs.map((tool) => tool?.name).filter((n) => typeof n === "string" && n !== "" && n !== "structured_output"))];
  if (names.length === 0) return;
  tools.restrict({ deny: names });
}
