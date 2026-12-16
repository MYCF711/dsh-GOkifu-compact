/**
 * user-patch.mjs —— 「用户层 patch 遮蔽引擎」的自动登记（2026-11-02，1.17.1）
 *
 * 背景：profile 的用户层 `cordis.patch.yml` 最后应用。GUI 的 preset 编辑器会把整份
 * `preset-standard`（含 compaction-basic）写进用户层，把插件 bundle 层的引擎覆盖盖回去。
 * 宿主还有一层**机器级 patch** `$DSH_HOME/cordis.patch.yml`，它比 profile 层**更晚**应用
 * （`composeEntries([bundle 层, profile 层, home 层])`），是唯一能压过用户层的合法层。
 *
 * 但宿主的 patch 语义是「按 id 整值替换、只匹配顶层/组内条目」：
 *   · 不能重命名 `compaction-basic`（patch 的 `name` 是**校验**不是赋值）；
 *   · 不能匹配 preset 内部的嵌套 id（`preset-*` 不是 group，其 `config.plugins` 不建索引）；
 *   · 能做的只有「整行替换 `preset-standard`」。
 * 所以这里走**整行复制 + 只换 compaction 成员**：把用户层里那条 preset 行原样抄到 home 层，
 * 仅把 `compaction-basic` 换成 `gokifu-compact/engine` —— persona / 工具开关 / 其它成员一律不动。
 *
 * 生效时机：home 层在启动装配时读取，所以本模块由插件在**进程退出时**写入（`process.on('exit')`，
 * 同步小文件，不会触发热重载）。下一次启动即接管；用户不需要跑任何命令。
 *
 * 纯函数 + 一个写盘函数，便于单测。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";

/**
 * 是不是测试运行时（`node test/run.mjs …` / `*.test.mjs`）。
 * 退出钩子必须在这里闭嘴：测试会 import 真实插件模块，跑完进程退出时若照常写盘，
 * 就会写到真实 `$DSH_HOME`（2026-11-02 实测发生过一次）。真实宿主的 argv[1] 是宿主入口，
 * 不会命中这些模式。
 */
export function isTestRuntime(argv1 = process.argv[1] ?? "") {
  const file = String(argv1).split(String.fromCharCode(92)).join("/");
  return file.includes("/test/") || file.endsWith("/test/run.mjs") || file.endsWith(".test.mjs");
}

/** home 层里我们托管的那一段的起始标记（每次重写这一段，其它内容原样保留）。 */
export const MANAGED_MARKER = "# gokifu-compact: 自动登记（下次启动生效；勿手改这一段）";

/**
 * 托管段里的**子标记**：第三方 preset 的覆盖行（配置 `foreignPresets` 指定）。
 * 与「自动登记」同属一个托管段（`stripManagedSection` 从这里整段重算），
 * 但分开标记，doctor 与用户都能一眼看出这批行是「主动接管别人的 preset」而不是「自愈」。
 */
export const FOREIGN_MARKER = "# gokifu-compact: 第三方 preset 覆盖（配置 foreignPresets 指定；勿手改这一段）";
/** 外来覆盖子段归属的 profile：共享 DSH_HOME 下其它 profile 退出时不得清掉/改写别人的授权。 */
export const FOREIGN_OWNER_PREFIX = "# gokifu-compact: 第三方覆盖归属 profile=";

function foreignOwnerOf(homeText) {
  const line = String(homeText ?? "")
    .split(/\r?\n/)
    .find((l) => l.startsWith(FOREIGN_OWNER_PREFIX));
  return line === undefined ? null : line.slice(FOREIGN_OWNER_PREFIX.length).trim() || null;
}

const PRESET_ROW = /^- id:\s*(preset-[A-Za-z0-9._-]+)\s*$/;
const COMPACTION_ID_LINE = /^(\s*)- id:\s*compaction-basic\s*$/;
const COMPACTION_NAME_LINE = /^(\s*)name:\s*['"]?@deepseek-ai\/dsh-compaction-basic['"]?\s*$/;

/** 把 YAML 文本切成顶层行块（每个 `- ` 开头的行是一个块的起点）。 */
export function splitTopLevelBlocks(text) {
  const LF = String.fromCharCode(10);
  const CR = String.fromCharCode(13);
  const lines = String(text ?? "")
    .split(LF)
    .map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line));
  const blocks = [];
  let current = null;
  lines.forEach((line, index) => {
    if (/^- /.test(line)) {
      current = { start: index, end: index, lines: [line] };
      blocks.push(current);
    } else if (current !== null) {
      current.lines.push(line);
      current.end = index;
    }
  });
  return { lines, blocks };
}

/**
 * 用户层 patch 里哪些 preset 行需要复制到 home 层（按文本判定，不解析 YAML —— 里面可能有 `!!js`）。
 * @returns {Array<{id:string, text:string, swapped:boolean}>}
 */
export function presetRowsNeedingHomeLayer(profilePatchText) {
  const { blocks } = splitTopLevelBlocks(profilePatchText);
  const out = [];
  for (const block of blocks) {
    const first = block.lines[0] ?? "";
    const idMatch = PRESET_ROW.exec(first);
    if (idMatch === null) continue;
    if (block.text === undefined) block.text = block.lines.join(String.fromCharCode(10));
    if (block.text.includes("dsh-gokifu-compact/engine")) continue; // 已经是引擎，无需登记
    const swapped = swapCompactionMember(block.lines);
    if (swapped === null) continue; // 没有 compaction-basic 成员
    out.push({ id: idMatch[1], text: swapped.join(String.fromCharCode(10)), swapped: true });
  }
  return out;
}

/** 在一条 preset 块内把 compaction-basic 换成 gokifu-compact/engine（找不到返回 null）。 */
export function swapCompactionMember(lines) {
  const next = [...lines];
  let swapped = false;
  for (let i = 0; i < next.length - 1; i += 1) {
    const idLine = COMPACTION_ID_LINE.exec(next[i]);
    const nameLine = COMPACTION_NAME_LINE.exec(next[i + 1]);
    if (idLine === null || nameLine === null) continue;
    next[i] = `${idLine[1]}- id: gokifu-compact`;
    next[i + 1] = `${nameLine[1]}name: 'dsh-gokifu-compact/engine'`;
    swapped = true;
  }
  return swapped ? next : null;
}

/** 去掉 home 层里我们托管的那一段（标记行之后、到文件末尾；我们总是把它放在最后）。 */
export function stripManagedSection(homeText) {
  const text = String(homeText ?? "");
  const at = text.indexOf(MANAGED_MARKER);
  if (at < 0) return text;
  return text.slice(0, at).replace(/\s+$/, "");
}

/** 从 home 层现有文本里读出外来覆盖子段（doctor 漂移检查要用同一份写入计划，不能漏掉这些行）。 */
export function extractForeignRows(homeText) {
  const text = String(homeText ?? "");
  const at = text.indexOf(FOREIGN_MARKER);
  if (at < 0) return [];
  const body = text.slice(at + FOREIGN_MARKER.length).replace(/^\r?\n/, "");
  const rows = [];
  for (const block of splitTopLevelBlocks(body).blocks) {
    const idMatch = PRESET_ROW.exec(block.lines[0] ?? "");
    if (idMatch === null) continue;
    const lines = [...block.lines];
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    rows.push({ id: idMatch[1], text: lines.join(String.fromCharCode(10)) });
  }
  return rows;
}

/**
 * 计算 home 层应有的内容。
 * @param {string} profilePatchText 用户层 patch 原文
 * @param {string} homePatchText 现有 home 层 patch 原文（可空）
 * @param {{foreignRows?: Array<{id:string,text:string}>}} [extra] 可选：第三方 preset 覆盖行
 * @returns {{needed:boolean, next:string, ids:string[]}}
 */
/**
 * 安全核对 `<home>/profiles/<name>` 是否存在：用于发现已移除/改名的归属 profile 留下的孤儿覆盖。
 * 名字含路径穿越时按不存在处理；读到异常时保守认为存在（宁可不删）。
 */
export function profileExistsUnderHome(home, name) {
  if (
    typeof home !== "string" ||
    home === "" ||
    typeof name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    name.includes("..")
  ) {
    return false;
  }
  try {
    return nodeFs.existsSync(nodePath.join(home, "profiles", name));
  } catch {
    return true;
  }
}

export function planHomePatch(profilePatchText, homePatchText, extra = {}) {
  const rows = presetRowsNeedingHomeLayer(profilePatchText);
  const profile = typeof extra?.profile === "string" && extra.profile.trim() !== "" ? extra.profile.trim() : "desktop";
  // 用户层已定义的 preset ID：第三方默认块不得再落一条同 ID 行覆盖用户配置
  // （宿主按 id 整值替换，后一条会把用户块里的 persona / 工具配置整段顶掉）。
  const userIds = new Set();
  for (const block of splitTopLevelBlocks(profilePatchText).blocks) {
    const idMatch = PRESET_ROW.exec(block.lines[0] ?? "");
    if (idMatch !== null) userIds.add(idMatch[1]);
  }
  const requestedForeignRows = (Array.isArray(extra?.foreignRows) ? extra.foreignRows : []).filter((row) => !userIds.has(row.id));
  const existingForeignRows = extractForeignRows(homePatchText);
  const existingOwner = foreignOwnerOf(homePatchText);
  // 归属 profile 被移除/改名后，记录里的名字只是孤儿标记：其它 profile 正常退出时可回收旧覆盖段；
  // 未提供 profileExists 检查（纯函数/旧调用）时默认保守保留。
  const ownerStillExists =
    existingOwner === null ||
    typeof extra?.profileExists !== "function" ||
    extra.profileExists(existingOwner) !== false;
  const ownedByOtherProfile =
    existingForeignRows.length > 0 && existingOwner !== null && existingOwner !== profile && ownerStillExists;
  const keepExistingForeign = ownedByOtherProfile || (extra?.preserveForeign === true && existingForeignRows.length > 0);
  // 共享 DSH_HOME 的其它 profile 不拥有这个子段：即使它关闭/改了自己的选项，也不许清掉或换掉现有归属。
  // 清单读取失败等无法重算授权时也保留已有托管段，由调用方报告原因并等待重试。
  const foreignRows = keepExistingForeign ? existingForeignRows : requestedForeignRows;
  const foreignOwner = foreignRows.length > 0 ? (keepExistingForeign ? existingOwner ?? profile : profile) : null;
  const foreignConflict = ownedByOtherProfile && requestedForeignRows.length > 0 ? existingOwner : null;
  // 其它 profile 已托管的外来行若与当前用户层自定义同 ID，绝不能写出“用户计划行 + 保留行”
  // 这种后行整值覆盖前行的冲突计划；保留归属段原样不删，直接阻断本次写入并暴露冲突。
  const conflictingIds = ownedByOtherProfile
    ? existingForeignRows.filter((row) => userIds.has(row.id)).map((row) => row.id)
    : [];
  if (conflictingIds.length > 0) {
    return {
      needed: false,
      next: homePatchText ?? "",
      ids: [],
      foreignConflict: existingOwner ?? profile,
      conflictingIds,
    };
  }
  const base = stripManagedSection(homePatchText);
  if (rows.length === 0 && foreignRows.length === 0) {
    // 两批都空：**只有曾经写过托管段时才重写**（把段清掉），别碰无关的文件。
    // 这条同时管「用户层遮蔽恢复了」和「`foreignPresets` 被关掉」两种情况 ——
    // 关了还生效，比一开始没开更糟。
    const hadSection =
      String(homePatchText ?? "").includes(MANAGED_MARKER) ||
      String(homePatchText ?? "").includes(FOREIGN_MARKER);
    if (!hadSection) return { needed: false, next: homePatchText ?? "", ids: [], foreignConflict };
    return { needed: base !== (homePatchText ?? ""), next: base, ids: [], foreignConflict };
  }
  const LF = String.fromCharCode(10);
  // 段头恒为 MANAGED_MARKER：`stripManagedSection` 靠它整段重算。只有外来覆盖行时
  // 也必须先写段头，否则下一次计算剥不掉旧段 ⇒ 段会一层层叠上去（幂等破坏）。
  const chunks = [MANAGED_MARKER, ...rows.map((row) => row.text)];
  if (foreignRows.length > 0) {
    chunks.push(FOREIGN_MARKER, `${FOREIGN_OWNER_PREFIX}${foreignOwner}`, ...foreignRows.map((row) => row.text));
  }
  const section = chunks.join(LF);
  // 空列表 `[]` 后面不能直接跟 `- id:`（会变成「一个 [] 元素 + 一个对象」，不是合法 entry list）。
  // 文件为空或只有 `[]` 时，整份写成我们的 section（它本身就是合法的 YAML entry list）。
  const baseIsEmptyList = base.trim() === "" || base.trim() === "[]";
  const next = baseIsEmptyList ? section + LF : base + LF + LF + section + LF;
  const ids = [...rows.map((row) => row.id), ...foreignRows.map((row) => row.id)];
  return { needed: next !== (homePatchText ?? ""), next, ids, foreignConflict };
}


/**
 * 真正写盘：备份 → 写临时文件 → 原子替换。返回写入结果（不抛异常，退出钩子里必须静默）。
 * @param {{home:string, profile?:string, now?:number, foreignRows?: Array<{id:string,text:string}>}} options
 */
export function healHomePatch({
  home,
  profile = "desktop",
  now = Date.now(),
  foreignRows = [],
  resolveForeignRows = null,
  preserveForeign = false,
} = {}) {
  let lockPath = null;
  let lockToken = null;
  const sleep = (ms) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        /* spin */
      }
    }
  };
  const readLock = (file) => {
    try {
      return nodeFs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  const pidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  };
  try {
    if (typeof home !== "string" || home === "") return { wrote: false, reason: "no-home" };
    const profilePatch = nodePath.join(home, "profiles", profile, "cordis.patch.yml");
    const homePatch = nodePath.join(home, "cordis.patch.yml");
    // 共享 DSH_HOME 下多个进程可能同时退出并写同一份 home patch。
    // 锁文件先写完整 token 到临时文件，再以硬链接原子挂到锁路径；可见即完整，不出现半截锁。
    // 只撤销持有进程已不存在的锁（按 pid 活性，不按文件年龄），活进程暂停多久都不会被抢锁。
    lockPath = `${homePatch}.lock-gokifu`;
    const reapPath = `${lockPath}.reap`;
    const nonce = Math.floor(Math.random() * 1e9);
    lockToken = `${process.pid}:${now}:${nonce}`;
    const reapToken = `${lockToken}:reap`;
    // 回收死亡进程遗留的锁时，先独占 `.reap` 守卫，防止两个等待者互相把对方新拿到的锁删掉。
    const cleanStaleLock = () => {
      const owner = readLock(lockPath);
      if (owner === null) return;
      const ownerPid = Number(String(owner).split(":")[0]);
      if (!Number.isFinite(ownerPid) || ownerPid <= 0 || pidAlive(ownerPid)) return;
      let guard = false;
      try {
        nodeFs.writeFileSync(reapPath, reapToken, { flag: "wx" });
        guard = readLock(reapPath) === reapToken;
        if (!guard) {
          try {
            nodeFs.unlinkSync(reapPath);
          } catch {
            /* 清掉本次初始化不完整的守卫 */
          }
          return;
        }
      } catch (error) {
        if (error?.code === "EEXIST") {
          const guardOwner = readLock(reapPath);
          const guardPid = Number(String(guardOwner ?? "").split(":")[0]);
          if (guardOwner !== null && Number.isFinite(guardPid) && guardPid > 0 && !pidAlive(guardPid)) {
            if (readLock(reapPath) === guardOwner) {
              try {
                nodeFs.unlinkSync(reapPath);
              } catch {
                /* 另一个等待者先清理了 */
              }
            }
          }
        }
        return;
      }
      try {
        if (readLock(lockPath) === owner) {
          const pidNow = Number(String(owner).split(":")[0]);
          if (Number.isFinite(pidNow) && pidNow > 0 && !pidAlive(pidNow)) {
            try {
              nodeFs.unlinkSync(lockPath);
            } catch {
              /* 别的等待者已清理 */
            }
          }
        }
      } finally {
        if (readLock(reapPath) === reapToken) {
          try {
            nodeFs.unlinkSync(reapPath);
          } catch {
            /* ignore */
          }
        }
      }
    };
    let locked = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const tempLock = `${lockPath}.tmp-${process.pid}-${nonce}`;
      try {
        nodeFs.writeFileSync(tempLock, lockToken, "utf8");
        if (readLock(tempLock) !== lockToken) throw new Error("lock-init-short-write");
        try {
          nodeFs.linkSync(tempLock, lockPath);
          locked = true;
        } catch (linkError) {
          if (linkError?.code === "EEXIST") {
            cleanStaleLock();
          } else if (["EPERM", "ENOSYS", "ENOTSUP", "EXDEV"].includes(linkError?.code)) {
            // 极少数文件系统不支持硬链接：退回 O_EXCL 创建，写入后必须完整读回 token 才算拿到锁。
            let createdHere = false;
            try {
              const fd = nodeFs.openSync(lockPath, "wx");
              createdHere = true;
              try {
                nodeFs.writeFileSync(fd, lockToken, "utf8");
              } finally {
                nodeFs.closeSync(fd);
              }
              if (readLock(lockPath) !== lockToken) throw new Error("lock-init-short-write");
              locked = true;
            } catch (openError) {
              if (openError?.code === "EEXIST") {
                cleanStaleLock();
              } else if (createdHere) {
                // 本次独占创建的锁写入/校验失败：按“本次新建”清理，不依赖 token 读回一致。
                try {
                  nodeFs.unlinkSync(lockPath);
                } catch {
                  /* 清理失败也要让上层知道锁未获取 */
                }
                throw new Error("lock-init-failed");
              } else {
                throw openError;
              }
            }
          } else {
            throw linkError;
          }
        }
      } catch (error) {
        if (error?.message === "lock-init-short-write" || error?.message === "lock-init-failed") {
          return { wrote: false, reason: "lock-init-failed" };
        }
        if (error?.code !== "EEXIST") throw error;
      } finally {
        try {
          nodeFs.unlinkSync(tempLock);
        } catch {
          /* 临时锁文件可能未创建或已被清理 */
        }
      }
      if (locked) break;
      sleep(25);
    }
    if (!locked) return { wrote: false, reason: "lock-timeout" };

    const readProfile = () => (nodeFs.existsSync(profilePatch) ? nodeFs.readFileSync(profilePatch, "utf8") : "");
    const readHome = () => (nodeFs.existsSync(homePatch) ? nodeFs.readFileSync(homePatch, "utf8") : "");
    let resolutionError = null;
    const resolveAuth = () => {
      let rows = Array.isArray(foreignRows) ? foreignRows : [];
      let preserve = preserveForeign === true;
      resolutionError = null;
      if (typeof resolveForeignRows === "function") {
        const resolved = resolveForeignRows();
        if (Array.isArray(resolved)) {
          rows = resolved;
        } else if (resolved !== null && typeof resolved === "object") {
          rows = Array.isArray(resolved.rows) ? resolved.rows : [];
          preserve = resolved.preserveForeign === true;
          if (typeof resolved.error === "string" && resolved.error !== "") resolutionError = resolved.error;
        } else {
          rows = [];
        }
      }
      return { rows, preserve };
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // 授权读取、用户层与 home 阅读、计划计算全部放在锁内，并在提交前再次核对授权来源。
      const profileText = readProfile();
      const homeText = readHome();
      let auth;
      let plan;
      try {
        auth = resolveAuth();
        plan = planHomePatch(profileText, homeText, {
          foreignRows: auth.rows,
          profile,
          preserveForeign: auth.preserve,
          profileExists: (name) => profileExistsUnderHome(home, name),
        });
      } catch (error) {
        return { wrote: false, reason: "foreign-plan-failed", detail: String(error?.message ?? error) };
      }
      if (!plan.needed) {
        const result = { wrote: false, reason: "nothing-to-do", ids: plan.ids };
        if (resolutionError) result.warning = resolutionError;
        return result;
      }
      // 乐观并发校验：规划后文件或授权来源被改动则重读重算，不覆盖别人的修改。
      const latestProfile = readProfile();
      const latestHome = readHome();
      if (latestProfile !== profileText || latestHome !== homeText) continue;
      let latestAuth;
      let finalPlan;
      try {
        latestAuth = resolveAuth();
        finalPlan = planHomePatch(latestProfile, latestHome, {
          foreignRows: latestAuth.rows,
          profile,
          preserveForeign: latestAuth.preserve,
          profileExists: (name) => profileExistsUnderHome(home, name),
        });
      } catch (error) {
        return { wrote: false, reason: "foreign-plan-failed", detail: String(error?.message ?? error) };
      }
      if (!finalPlan.needed) {
        const result = { wrote: false, reason: "nothing-to-do", ids: finalPlan.ids };
        if (resolutionError) result.warning = resolutionError;
        return result;
      }
      if (finalPlan.next !== plan.next) continue;
      if (homeText.trim() !== "") {
        try {
          const backupPath =
            attempt === 0 ? `${homePatch}.bak-before-gokifu-${now}` : `${homePatch}.bak-before-gokifu-${now}-${attempt}`;
          nodeFs.copyFileSync(homePatch, backupPath);
        } catch {
          /* 备份失败不阻断（写入本身是幂等的：托管段可重算） */
        }
      }
      const temp = `${homePatch}.tmp-gokifu-${process.pid}-${attempt}`;
      nodeFs.writeFileSync(temp, finalPlan.next, "utf8");
      const ownerNow = readLock(lockPath);
      const verifyHome = readHome();
      const verifyProfile = readProfile();
      if (ownerNow !== lockToken) {
        try {
          nodeFs.unlinkSync(temp);
        } catch {
          /* ignore */
        }
        return { wrote: false, reason: "lock-lost" };
      }
      if (verifyHome !== homeText || verifyProfile !== profileText) {
        try {
          nodeFs.unlinkSync(temp);
        } catch {
          /* ignore */
        }
        continue;
      }
      nodeFs.renameSync(temp, homePatch);
      const result = { wrote: true, ids: finalPlan.ids, path: homePatch };
      if (resolutionError) result.warning = resolutionError;
      return result;
    }
    const result = { wrote: false, reason: "concurrent-update" };
    if (resolutionError) result.warning = resolutionError;
    return result;
  } catch (error) {
    return { wrote: false, reason: String(error?.message ?? error) };
  } finally {
    if (lockPath !== null && lockToken !== null && readLock(lockPath) === lockToken) {
      try {
        nodeFs.unlinkSync(lockPath);
      } catch {
        /* 清理自己的锁失败不改变写入结果 */
      }
    }
  }
}
