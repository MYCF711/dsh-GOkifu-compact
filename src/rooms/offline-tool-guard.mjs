/**
 * offline-tool-guard —— 归档补折子代理独立 preset 的唯一成员。
 *
 * 宿主 `subagents.startActivation` 默认让子代理继承父代理的 preset / 工具集；
 * `agentOptions` 没有工具白名单字段。因此补折派发使用独立 preset（不继承父级工具），
 * 并在该 preset 挂载本守卫：把当前可见的全局工具全部 deny，只留下子代理自带的
 * `structured_output`（它直接注册在子 Agent 作用域，不受祖先 restrict 遮蔽）。
 *
 * 目标：日志里夹带的行动请求无法诱使摘要子代理执行文件/命令/网络工具。
 *
 * 兼容性实证（2026-12-16 检查本机 DSH 运行时源码）：
 *   · @deepseek-ai/dsh-tools 0.2.2-rc.5 / 0.3.0-rc.3 的 restrict() 会把祖先层
 *     （父 agent → 子 agent）的 restrict 与当前层合并，`allow: []` 编译后不保留任何
 *     继承工具；子代理自己作用域注册的 structured_output 不在继承层，仍可用。
 *   · 因此无需依赖宿主的父级 deny 名单或固定全局工具枚举顺序。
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
  // 无论 native 还是 PTC/code 模式都用 allow: [] 白名单遮蔽**全部**继承工具：
  //   · deny 按当前枚举名单会漏掉子代理运行期间晚注册的全局工具（下一轮即可见）；
  //   · PTC 根只暴露保留名 run_code，不能把保留名放进 deny；
  //   · allow: [] 同时遮蔽已有与将来动态新增的继承工具，而子代理自己作用域的
  //     structured_output 不是继承项、仍然可用。
  // restrict 调用失败会抛错 → 宿主拒绝加载该 preset，补折子代理不会被派发（fail-closed）。
  tools.restrict({ allow: [] });
}
