# 更新与发布

## 铁律

1. **`cordis.patch.yml` 是生成物，不是手写文件。** 它由 `node scripts/make-presets-override.mjs --write`
   从**宿主 asar 里的官方 preset** 文本级改写而来。手改它 = 下次生成时被覆盖 + 生成器自检不过。
2. **默认分支只接受通过门禁的 PR**；`main` 永远可安装。
3. **npm 只发稳定版** `x.y.z`（不带 `-rc` / `-beta` / `-stage`）；预发布只走 GitHub tag / Release。
4. **tag 必须是 annotated**：`git tag -a <tag> -m "release <tag>"`。lightweight tag 只指向 commit，
   GitHub Release 的 Tag 一栏会是空的、「这一版改了什么」在 tag 上查不回来。
   （`scripts/check-maintenance.mjs` 有静态断言盯着这条，谁改回 lightweight 立刻红。）
5. **改 `README.md` = 改发布包**：npm 强制包含 `README.md` / `package.json`，即使不在 `files` 里。
   （1.9.2 就是因为 `README:3` 版本行漏改，被迫发 1.9.3；npm 不可变，发出去的错改不回来。）

## 发一个版本（标准流程）

```bash
# 1) 改代码 + 补测试
node test/run.mjs                        # 必须串行：并发会抢 test/.harness ⇒ 假红

# 2) bump 版本 + 写 CHANGELOG
#    语义化：修 bug → patch；加能力 → minor；改默认行为 / 改 preset 行 id → major
#    五处必须一起改：package.json / README 版本行 / CHANGELOG / cordis.patch.yml 里的包名引用 / 面板文案
node scripts/check-maintenance.mjs       # 会告诉你哪处没对齐

# 3) 文档计数同步（加了测试就必须跑，见 CONTRIBUTING.md）
npm run gate
node scripts/sync-doc-numbers.mjs --write
node scripts/sync-doc-numbers.mjs --check

# 4) 全量门禁（不是 --fast）
npm run gate                             # 9 判分门 + 5 条参考门

# 5) 提交 + 打 tag + 推（**commit 与 tag 一起推**）
#    先推 commit 再补 tag，CI 会在「维护一致性」那一步红（tag 还不存在）。
git add <具体文件>                        # 并行开发中禁用 git add -A
git commit -m "fix: ..."
git tag -a v<版本> -m "release v<版本>"
git push origin main v<版本>

# 6) 发布（事务化：前一步失败后面根本不执行）
node scripts/release.mjs                 # 预演：列计划 + 逐项体检，什么都不改
node scripts/release.mjs --yes --npm     # tag + push + npm publish + GitHub Release + 后置验证

# 7) 看 CI 有没有绿（PR 会跳过维护一致性，main 上必须绿）
gh run list --workflow ci --limit 3
```

> `release.mjs --yes --npm` 在 publish 之后会**自动**跑 `release-post-verify.mjs`：
> 轮询 `npm view <pkg>@<version> version` 直到传播完成（默认超时 180s / 间隔 5s），
> 再核对 `dist-tags.latest`、tarball 内 CHANGELOG 的版本段、逐文件比对、GitHub Release 非 draft。
> **任何一步失败都非零退出，并明确写「publish 已完成，不要重跑发布事务」。**

## ⚠ 改了 DSH 版本之后必须重跑生成器

`cordis.patch.yml` 里的 preset 清单是**按宿主版本生成的快照**（生成时读取宿主 asar 里的官方 preset）。
DSH 升级 ⇒ 官方 preset 的形状可能变 ⇒ **必须重跑**：

```bash
node scripts/make-presets-override.mjs           # 干跑：看将从当前宿主 asar 生成什么
node scripts/make-presets-override.mjs --write   # 重写仓库根的 cordis.patch.yml
```

生成器有三条机器判据，**漏了会拒绝产出**：

1. **不新增 preset** —— 只覆盖官方已有的 `preset-standard` / `preset-ptc` / `preset-minimal` / `preset-cordis`；
2. **引擎行恰好 4 条** —— 每个 preset 的 compaction group 里只有 `<pkg>/engine`，**没有** `compaction-basic`；
3. **`!!js` 表达式逐字保留** —— 官方文件里的 `!!js` 绝不能被 YAML round-trip。

> **为什么不再兜底到历史写死的宿主路径**：静默用**旧宿主**生成「看起来对」的产物，比找不到更危险 ——
> 那正是 2026-11-07「随包 patch 引用宿主已删除的 `list-agents` 子路径」事故的成因。
> 现在的解析顺序是 `DSH_APP_ASAR` → `DSH_HOME` 父目录下的同级安装 → 当前进程安装 → 平台标准位置，
> **一个都找不到就报错退出**，不猜。

## 发布后必须核对

```bash
node scripts/check-maintenance.mjs                 # 六项：CHANGELOG / tag / 版本一致
node scripts/verify-release.mjs --tag=v<版本>      # 逐文件比对「发布物 == tag 那棵树」
node scripts/release-post-verify.mjs               # 后置验证（也可单独跑）
gh release view v<版本> --repo MYCF711/dsh-GOkifu-compact --json name,isLatest
node -p "require('<安装副本>/package.json').version"
```

## 用户怎么升级

优先在**面板**里操作：**设置 → 上下文压缩 → 检查更新**（只拼命令，**绝不执行安装**）。

也可以在终端运行：

```bash
dsh plugin --profile <p> add dsh-gokifu-compact@latest
```

想锁定版本就写 `@1.18.5`。升级走的是**装的时候那条来源**：从 npm 装的重解析 npm 的 `latest`；
从 `file:` 装的按那条重解析。

**服务端改动（`src/**`）要重启宿主才生效；`lib/client.js` 改动刷新即可。**
面板报「运行实例版本不一致」时，就是这一条没做。

> **升级前必须停止所有共享同一 `DSH_HOME` 的旧版本 DSH 实例，并确认它们的退出写入已结束。**
> 新版本的退出钩子锁协议（唯一 claim 文件 + 操作系统文件创建时间排序）与旧版单文件
> `.lock-gokifu` 不是双向互斥：新版会等待仍在运行的旧锁，但旧版不认识新版 claim。
> 因此升级/回滚时不要让新旧版本并行共享同一 `DSH_HOME`；先全部停掉旧进程、确认进程已退出且
> `<DSH_HOME>/cordis.patch.yml` 不再被写入，再启动新版本。

## 回滚

```bash
# ① 先停止所有共享该 DSH_HOME 的 DSH 宿主（确认全部进程已退出、退出钩子写入已结束，避免再次写托管段）

# ①b 备份并检查棋谱基线版本（v3 基线不能直接交给旧版）
cp -a <DSH_HOME>/chess-context/sessions <DSH_HOME>/chess-context/sessions.bak-before-downgrade-$(date +%s)
grep -RlE '"version"[[:space:]]*:[[:space:]]*3' <DSH_HOME>/chess-context/sessions/*/graph.json || true
#    若上面有任何命中：停止降级！版本 3 基线含旧版不认识的交接持久化字段，旧版会拒绝加载，
#    并在备份后挪走原基线、下一次落盘用新图占原路径，等于整张现役棋谱失联。
#    必须先用新版完成/清空待结算交接（historyHandoffs），确认 graph.json 已全量重写回 version 1，
#    且不再有 `"version": 3` 命中后再执行下面步骤；不要手工修改 version 绕过校验。
#    若无法回到 v1，只能保留新版运行，或用上面刚做的会话备份按兼容恢复流程人工处理后再启动旧版。

# ② 清理机器级 patch 托管段（不随降级/卸载自动撤销）
#    编辑 <DSH_HOME>/cordis.patch.yml：从第一个 `# gokifu-compact:` 段头删到文件末尾，
#    包括 `# gokifu-compact: 自动登记…` 与 `# gokifu-compact: 第三方 preset 覆盖…` 两段；
#    保留文件前面的自有 patch 行。保存后确认 `grep -n "# gokifu-compact:" <DSH_HOME>/cordis.patch.yml` 无托管段残留。
#    若删除后已没有剩余 patch 行，必须写入合法的空列表 `[]` 或直接删除该文件，不要留下空文件。
#    注意：面板里保存空值、切换 profile 或只降级插件都不等同于撤销，必须核对机器级文件且无残留后再换版本。
#    共享 DSH_HOME 时机器级托管覆盖是两个 profile 共用的：回滚 profile A 不得顺手删掉 profile B 仍在使用的
#    foreignPresets 托管覆盖。请先隔离共享的 DSH_HOME（给 A 单独 home），或先处理/关闭其它 profile 的
#    foreignPresets 与托管配置并确认残留覆盖不会影响 A，再清理机器级文件。

# ③ 换回旧版本
dsh plugin --profile <p> add dsh-gokifu-compact@<旧版本>

# ④ 仓库侧：一刀一 commit，所以 git revert 是安全的；数据侧只认 .bak-<ts> + sidecar，不手改
git revert <sha>
ls <DSH_HOME>/chess-context/migrate-backups/    # 迁移/修复脚本的备份都在这里

# ⑤ 启动宿主，确认旧版本加载的是用户层原配置，并检查日志中没有「棋谱读不出/版本不符」或基线被隔离
```

> **回滚不会回滚 `graph.json`**：旧版通常忽略未知字段，但 **version 3 基线会被旧版拒绝加载并隔离**，
> 因此降级前必须按第 ①b 步备份并核对不存在 version 3 基线；不要只改版本号绕过校验。
> 真出问题就先把 `<DSH_HOME>/chess-context/sessions/` **抄一份**再动手 —— 那是唯一的现场。
> 机器级托管段由插件退出钩子写入、下次启动生效；如果退出时锁超时等导致未更新，日志会说明需要重试，回滚前按第 ② 步直接检查磁盘文件。

## 兼容性

插件依赖宿主内部 API（`ctx.compaction` / `ctx.llm` / `ctx.session` / `@deepseek-ai/schemastery`）。
**升级到新的 DSH 内部 API 视为 major**，因为旧宿主可能不再提供同样的服务。
`package.json` 的 `engines.dsh` 是兼容范围的唯一声明（`test/verify-install.mjs` 会拿它过闸）。
