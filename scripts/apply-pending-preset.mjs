#!/usr/bin/env node
/**
 * apply-pending-preset.mjs —— 把面板保存产生的 `.pending` 在重启前应用成实时 preset（C664）
 *
 * 机器铁律 3：`cordis.patch.yml` 是**热重载开关**，运行中写它会整树热重载 ⇒ host `exit(1)`。
 * 面板因此只写 `<preset>.pending`；**由这个脚本应用**：备份 → 校验 → 原子替换。
 *
 * 用法：
 *   node scripts/apply-pending-preset.mjs                    # 预演
 *   node scripts/apply-pending-preset.mjs --write            # 真做（之后仍需重启 DSH）
 *   node scripts/apply-pending-preset.mjs --write --home X
 *   node scripts/apply-pending-preset.mjs --write --profile web   # 非默认 profile（缺省 desktop）
 */
import nodeFs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { findPresetFiles, findPresetFilesDetailed, resolveHome, BACKUP_MARK, PENDING_SUFFIX, PENDING_META_SUFFIX, pendingTextSha256, findSecretLike, assertProfilePresetTargetsIndependent } from "../src/ui.mjs";
import { parseEngineBlock, ENTRY_ID } from "../src/rooms/preset-format.mjs";
import { acquireHomePatchLock } from "../src/rooms/user-patch.mjs";
import { isSafeProfileName } from "../src/rooms/profile-io.mjs";

const argv = new Set(process.argv.slice(2));
const WRITE = argv.has("--write");
function flagValue(name) {
  const args = process.argv.slice(2);
  const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return "";
  return args[i].includes("=") ? args[i].slice(name.length + 3) : (args[i + 1] ?? true);
}

/** 校验 pending 能否替换实时文件。 */
export function validatePending(livePath, pendingText, metaPath = null) {
  if (typeof pendingText !== "string" || pendingText.trim() === "") return { ok: false, reason: "pending 是空的（面板写坏了？）" };
  if (!pendingText.includes(ENTRY_ID)) return { ok: false, reason: `pending 里没有 ${ENTRY_ID}（不是本插件的 preset）` };
  if (parseEngineBlock(pendingText) === null) return { ok: false, reason: "pending 解析不出 engine 块（结构坏了，拒绝替换）" };
  let live = null;
  try { live = nodeFs.readFileSync(livePath, "utf8"); } catch { /* 实时文件不存在也允许，但基线核验会判为已变化 */ }
  if (live === pendingText) return { ok: false, alreadyApplied: true, reason: "与实时文件逐字相同，无需应用" };
  const resolvedMeta = metaPath ?? `${livePath}${PENDING_SUFFIX}${PENDING_META_SUFFIX}`;
  if (!nodeFs.existsSync(resolvedMeta)) {
    return { ok: false, reason: "暂存缺少基线记录（上次写入未完成，或是未绑定实时版本的旧版暂存），无法确认实时文件是否仍一致；请重新在面板保存生成完整暂存" };
  }
  let meta;
  try { meta = JSON.parse(nodeFs.readFileSync(resolvedMeta, "utf8")); } catch { return { ok: false, reason: "暂存基线记录损坏，无法确认实时文件是否仍与暂存时一致" }; }
  if (meta?.version !== 1 || typeof meta.liveSha256 !== "string" || typeof meta.pendingSha256 !== "string") {
    return { ok: false, reason: "暂存基线记录格式无效，无法确认实时文件是否仍与暂存时一致" };
  }
  if (pendingTextSha256(pendingText) !== meta.pendingSha256) return { ok: false, reason: "暂存文件与面板写入时的基线记录不一致（可能写入中断或被改写）" };
  if (live === null || pendingTextSha256(live) !== meta.liveSha256) {
    return { ok: false, reason: "实时 preset 在面板暂存后已变化（安装更新/停机维护或其它修改），拒绝用旧快照覆盖；请重新保存生成新的暂存" };
  }
  return { ok: true };
}

function backupLive(livePath) {
  const live = nodeFs.readFileSync(livePath, "utf8");
  if (findSecretLike(live).length > 0) return { skipped: true, reason: "实时 preset 含疑似密钥，跳过明文备份" };
  const stamp = `${Date.now()}`;
  let candidate = `${livePath}${BACKUP_MARK}${stamp}`;
  let n = 1;
  while (nodeFs.existsSync(candidate)) { n += 1; candidate = `${livePath}${BACKUP_MARK}${stamp}-${n}`; }
  nodeFs.copyFileSync(livePath, candidate);
  return { skipped: false, file: candidate };
}

/** 同目录 tmp + rename ⇒ 原子；热重载永远读不到半个文件。 */
function atomicReplace(livePath, text) {
  const tmp = `${livePath}.tmp-${process.pid}`;
  nodeFs.writeFileSync(tmp, text, "utf8");
  nodeFs.renameSync(tmp, livePath);
}

if (process.argv[1] && nodePath.resolve(process.argv[1]) === nodePath.resolve(fileURLToPath(import.meta.url))) {
  const rawArgs = process.argv.slice(2);
  const homeFlagIndex = rawArgs.findIndex((a) => a === "--home" || a.startsWith("--home="));
  let home;
  if (homeFlagIndex >= 0) {
    const rawFlag = rawArgs[homeFlagIndex];
    let rawValue;
    if (rawFlag.includes("=")) rawValue = rawFlag.slice("--home=".length);
    else {
      rawValue = rawArgs[homeFlagIndex + 1];
    }
    if (typeof rawValue !== "string" || rawValue.trim() === "") {
      console.error("apply-pending-preset · --home 需要一个非空的目录路径；未处理任何 .pending");
      process.exit(2);
    }
    home = rawValue;
  } else {
    home = resolveHome();
  }
  const profileValue = flagValue("profile");
  const profileFlagIndex = rawArgs.findIndex((a) => a === "--profile" || a.startsWith("--profile="));
  let profile = "desktop";
  if (profileFlagIndex >= 0) {
    const rawFlag = rawArgs[profileFlagIndex];
    let rawValue;
    if (rawFlag.includes("=")) rawValue = rawFlag.slice("--profile=".length);
    else {
      rawValue = rawArgs[profileFlagIndex + 1];
      if (rawValue === undefined || rawValue.startsWith("-")) rawValue = undefined;
    }
    if (typeof rawValue !== "string" || rawValue.trim() === "" || typeof profileValue !== "string" || profileValue.trim() === "") {
      console.error("apply-pending-preset · --profile 需要一个非空的 profile 值；未处理任何 .pending");
      process.exit(2);
    }
    profile = profileValue.trim();
    if (!isSafeProfileName(profile)) {
      console.error(`apply-pending-preset · 非法的 profile 名：${JSON.stringify(profile)}；未处理任何 .pending`);
      process.exit(2);
    }
  }
  if (!isSafeProfileName(profile)) {
    console.error(`apply-pending-preset · profile 名不合法：${JSON.stringify(profile)}；未处理任何 .pending`);
    process.exit(2);
  }
  if (!nodeFs.existsSync(nodePath.join(home, "profiles", profile))) {
    console.error(`apply-pending-preset · profile ${profile} 在 ${home} 下不存在；不能回退旧布局目录，未处理任何 .pending`);
    process.exit(1);
  }
  console.log(`apply-pending-preset · home=${home} · profile=${profile} · ${WRITE ? "**真做**" : "预演（加 --write 才动手）"}`);
  // C726：live bundle 应用与退出钩子写机器级 patch 共用同一把 home 级锁，
  // 防止“退出钩子按旧 live 授权规划 → 本脚本关闭接管 → 退出钩子提交旧覆盖”的过期写入。
  let lock = null;
  if (WRITE) {
    lock = acquireHomePatchLock(nodePath.join(home, "cordis.patch.yml"));
    if (!lock.ok) {
      console.error(`apply-pending-preset · 无法获取 home patch 锁（${lock.reason}${lock.detail ? `：${lock.detail}` : ""}）；未应用任何 .pending`);
      process.exit(1);
    }
  }
  let applied = 0, skipped = 0, conflicts = 0;
  let scanFailed = false;
  let lockAbortedAt = 0;
  try {
    let scan;
    try {
      scan = findPresetFilesDetailed(home, profile);
    } catch (error) {
      scan = { files: [], complete: false, errors: [String(error?.message ?? error)] };
    }
    if (!scan.complete || (Array.isArray(scan.errors) && scan.errors.length > 0)) {
      console.error(`apply-pending-preset · 扫描 ${profile} 的 preset 不完整：${scan.errors?.[0] ?? "未知错误"}；未处理任何 .pending`);
      scanFailed = true;
      process.exitCode = 1;
    } else {
      const batch = [];
      for (const preset of scan.files) {
        const pendingPath = `${preset.file}${PENDING_SUFFIX}`;
        if (!nodeFs.existsSync(pendingPath)) continue;
        batch.push({ preset, pendingPath, pendingText: nodeFs.readFileSync(pendingPath, "utf8") });
      }
      // 批量替换前先确认本批待应用目标彼此独立，避免先替换一个后才发现第二个共享同一物理目标。
      let batchConflict = false;
      if (batch.length > 1) {
        try {
          assertProfilePresetTargetsIndependent(home, profile, batch.map((item) => item.preset));
        } catch (error) {
          console.error(`  ⊘ 批量应用被拒绝：${String(error?.message ?? error)}`);
          conflicts += batch.length;
          batchConflict = true;
          process.exitCode = 1;
        }
      }
      if (!batchConflict) for (const { preset, pendingPath, pendingText } of batch) {
        const check = validatePending(preset.file, pendingText);
        if (!check.ok) {
          console.log(`  ⊘ 跳过 ${nodePath.basename(preset.file)}：${check.reason}`);
          skipped += 1;
          if (check.alreadyApplied) {
            // 实时文件已与暂存逐字相同（例如上次替换后、清理暂存前中断）：无需重试或报失败。
            if (WRITE) {
              // 清理暂存前先确认物理目标不与其他 profile 共享；共享目标必须保留暂存/元数据并报告冲突。
              let sharedError = null;
              try {
                assertProfilePresetTargetsIndependent(home, profile, [preset]);
              } catch (error) {
                sharedError = String(error?.message ?? error);
              }
              if (sharedError !== null) {
                console.error(`  ⊘ 共享物理目标，保留待清理暂存及元数据 ${nodePath.basename(pendingPath)}：${sharedError}`);
                conflicts += 1;
                process.exitCode = 1;
              } else {
                for (const cleanupPath of [pendingPath, `${pendingPath}${PENDING_META_SUFFIX}`]) {
                  try {
                    nodeFs.rmSync(cleanupPath, { force: true });
                  } catch (cleanupError) {
                    // 实时文件已应用的事实不变，但残留暂存必须报告并让写入模式返回非零。
                    console.error(`  ! 暂存已应用，但无法清理 ${cleanupPath}：${String(cleanupError?.message ?? cleanupError)}`);
                    conflicts += 1;
                    process.exitCode = 1;
                  }
                }
              }
            }
          } else if (WRITE) {
            // 旧版/无元数据/基线不匹配的暂存被拒绝时必须保留，并让写入模式返回非零，部署脚本才不会误判成功。
            process.exitCode = 1;
          }
          continue;
        }
        // 替换前按 saveConfig 同一套物理目标隔离检查复核所有其它 profile（含目录别名/符号链接），
        // 与其它 profile 共享实时或暂存目标时拒绝应用并保留 .pending。
        try {
          assertProfilePresetTargetsIndependent(home, profile, [preset]);
        } catch (error) {
          console.error(`  ⊘ 跳过 ${nodePath.basename(preset.file)}：${String(error?.message ?? error)}`);
          conflicts += 1;
          process.exitCode = 1;
          continue;
        }
        if (!WRITE) { console.log(`  · 将应用 ${nodePath.basename(preset.file)}（${pendingText.length} 字节）→ 备份 → 原子替换`); applied += 1; continue; }
        const lease = lock.verify();
        if (!lease.ok) {
          console.error(`apply-pending-preset · home patch 锁失效（${lease.reason}${lease.detail ? `：${lease.detail}` : ""}）；中止应用`);
          process.exitCode = 1;
          lockAbortedAt = batch.length;
          break;
        }
        const backup = nodeFs.existsSync(preset.file) ? backupLive(preset.file) : { skipped: true, reason: "实时文件不存在" };
        atomicReplace(preset.file, pendingText);
        nodeFs.rmSync(pendingPath, { force: true });
        nodeFs.rmSync(`${pendingPath}${PENDING_META_SUFFIX}`, { force: true });
        console.log(`  ✓ 已应用 ${nodePath.basename(preset.file)}${backup.skipped ? `（备份跳过：${backup.reason}）` : `（备份 ${nodePath.basename(backup.file)}）`}`);
        applied += 1;
      }
    }
  } finally {
    if (lock !== null && lock.ok) lock.release();
  }
  if (!scanFailed && lockAbortedAt > 0) {
    console.log(`  已中止：锁失效前只处理了部分批次，仍有 ${Math.max(0, lockAbortedAt - applied - skipped - conflicts)} 份待应用 .pending 保留在主目录，请关闭 DSH 后重试。`);
  } else if (!scanFailed && applied === 0 && skipped === 0 && conflicts === 0) console.log("  没有待应用的 .pending —— 面板没存过东西，或已经应用过。");
  else if (!scanFailed) {
    console.log(`  合计：${applied} 份${WRITE ? "已应用" : "待应用"} / ${skipped} 份跳过${conflicts > 0 ? ` / ${conflicts} 份冲突` : ""}`);
    if (WRITE && applied > 0) console.log("  ⇒ **重启 DSH 后才生效**（插件在 boot 时读 preset）。");
  }
}
