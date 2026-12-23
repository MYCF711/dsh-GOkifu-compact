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

/** profile / preset 名只允许字母数字开头，后接字母数字 . _ -（与 UI、引擎、安装器同一口径）。 */
export function isSafeProfileName(name) {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

/**
 * 解析 profile 名：trim 后合法就用，否则回落 fallback（默认 desktop）。
 * @param {unknown} raw
 * @param {string} [fallback]
 * @returns {string}
 */
export function resolveProfileName(raw, fallback = "desktop") {
  const value = typeof raw === "string" ? raw.trim() : "";
  return isSafeProfileName(value) ? value : fallback;
}

/**
 * 读一个 profile 的 package.json，返回解析后的对象与**不抛**的失败原因。
 * 根必须是非空对象 —— 否则 `pkg?.dsh` 会静默变 undefined，把“清单坏了”误当成“没有 bundle”。
 * @param {string} profileDir
 * @returns {{ok:true, pkg:object} | {ok:false, pkg:null, missing?:true, reason:string}}
 */
export function readProfilePackageState(profileDir) {
  const file = nodePath.join(String(profileDir ?? ""), "package.json");
  let text;
  try {
    text = nodeFs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, missing: true, pkg: null, reason: `缺少 ${file}` };
    return { ok: false, pkg: null, reason: `无法读取 ${file}：${String(error?.message ?? error)}` };
  }
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    return { ok: false, pkg: null, reason: `package.json 不是合法 JSON：${String(error?.message ?? error)}` };
  }
  if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg) || Object.keys(pkg).length === 0) {
    return { ok: false, pkg: null, reason: "package.json 根必须是非空对象" };
  }
  return { ok: true, pkg };
}

/**
 * 从已解析的 package.json 对象校验并取出 `dsh.profile.bundles`（不改读盘）。
 * @param {object} pkg
 * @returns {{ok:boolean, bundles:string[], reason?:string}}
 */
export function bundlesStateFromPackage(pkg) {
  // 已出现的 dsh / profile 节点必须是对象；`{"dsh":{"profile":null}}` 不能静默当成空清单。
  if (pkg?.dsh !== undefined) {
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
}

/**
 * 读 `profile/package.json` 里的 `dsh.profile.bundles`（数组）。
 * @param {string} profileDir
 * @returns {{ok:boolean, missing?:boolean, bundles:string[], reason?:string}}
 */
export function readProfileBundlesState(profileDir) {
  const packageState = readProfilePackageState(profileDir);
  if (!packageState.ok) {
    return {
      ok: false,
      ...(packageState.missing ? { missing: true } : {}),
      bundles: [],
      reason: packageState.reason,
    };
  }
  return bundlesStateFromPackage(packageState.pkg);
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
