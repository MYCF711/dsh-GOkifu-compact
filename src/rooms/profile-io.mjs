/**
 * profile-io.mjs —— 读 profile 目录的两个小工具（C306）
 *
 * 为什么单独成文件：`readProfileBundles` 与 `readTextOrNull` 原来在
 * `src/ui.mjs`（面板）和 `scripts/install.mjs`（安装/卸载 CLI）里**各写了一遍，逐字相同**。
 * C303 的重复扫描把这组抓了出来 —— 重复的代码不会一起改。
 *
 * 这里的函数都是"读不到就返回空/ null"，**不抛** —— 调用方（面板首屏、安装器）都不该因为
 * 一个坏 JSON 就整体失败。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";

/**
 * 读 `profile/package.json` 里的 `dsh.profile.bundles`（数组）。
 * @param {string} profileDir
 * @returns {string[]} 读不到就是空数组
 */
export function readProfileBundlesState(profileDir) {
  const file = nodePath.join(profileDir, "package.json");
  try {
    let text;
    try {
      text = nodeFs.readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { ok: false, missing: true, bundles: [], reason: `缺少 ${file}` };
      return { ok: false, bundles: [], reason: `无法读取 ${file}：${String(error?.message ?? error)}` };
    }
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch (error) {
      return { ok: false, bundles: [], reason: `package.json 不是合法 JSON：${String(error?.message ?? error)}` };
    }
    // 根必须是有效非空对象（JSON null / [] / 标量 / {} 都不是合法 profile 清单）：
    // 否则 `pkg?.dsh` 会静默变 undefined，把“清单坏了”误当成“没有任何活动 bundle”。
    if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg) || Object.keys(pkg).length === 0) {
      return { ok: false, bundles: [], reason: "package.json 根必须是非空对象" };
    }
    // 已出现的 dsh / profile 节点必须是对象；`{"dsh":{"profile":null}}` 不能静默当成空清单。
    if (pkg.dsh !== undefined) {
      if (pkg.dsh === null || typeof pkg.dsh !== "object" || Array.isArray(pkg.dsh)) {
        return { ok: false, bundles: [], reason: "dsh 必须是对象" };
      }
      if (pkg.dsh.profile !== undefined && (pkg.dsh.profile === null || typeof pkg.dsh.profile !== "object" || Array.isArray(pkg.dsh.profile))) {
        return { ok: false, bundles: [], reason: "dsh.profile 必须是对象" };
      }
    }
    const raw = pkg?.dsh?.profile?.bundles;
    if (raw === undefined) return { ok: true, bundles: [] };
    if (!Array.isArray(raw)) return { ok: false, bundles: [], reason: "dsh.profile.bundles 不是数组" };
    if (raw.some((b) => typeof b !== "string" || b.trim() === "")) {
      return { ok: false, bundles: [], reason: "dsh.profile.bundles 的每个条目都必须是非空白字符串" };
    }
    return { ok: true, bundles: raw };
  } catch (error) {
    return { ok: false, bundles: [], reason: String(error?.message ?? error) };
  }
}

export function readProfileBundles(profileDir) {
  return readProfileBundlesState(profileDir).bundles;
}

/**
 * 读一个文本文件；不存在或读出错就 `null`。
 * @param {string} file
 * @returns {string|null}
 */
export function readTextOrNull(file) {
  try {
    return nodeFs.existsSync(file) ? nodeFs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}
