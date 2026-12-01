# 契约：会话级「棋路」容器（交接给记忆侧）

> 版本 1 · 房间 `src/rooms/user-route.mjs`（R16，C668 落位 / C700 起与热清单同级消费）
> **一句话**：压缩侧只负责「这个会话里**用户手打的原话**，逐字 + 位置，可核对」；
> **跨会话聚合与棋风蒸馏属记忆侧**，不在这里做。

---

## 1. 文件与形状

路径：`<chess-context>/sessions/<sessionId>/user-route.json`（常量 `USER_ROUTE_FILE`）

```json
{
  "version": 1,
  "kind": "gokifu-user-route",
  "sessionId": "session-…",
  "cwd": "D:/…",
  "builtAt": 1795868577219,
  "source": { "userNodes": 42, "manualNodes": 6, "sessionSeq": 65210 },
  "messages": [
    { "nodeId": "n1", "seq": 9, "ts": 1795868577219, "text": "修一下吧", "truncated": false }
  ]
}
```

| 字段 | 语义 | 记忆侧可以怎么用 |
|---|---|---|
| `kind` / `version` | `gokifu-user-route` / `1` | **必须先验这两个**，不认的形状直接跳过 |
| `messages[].text` | **逐字**原话（不 norm、不摘要） | 棋风特征词、语气、偏好提取的唯一可信来源 |
| `messages[].seq` | 该消息在会话日志里的 seq | 要回看上下文时按 seq 定位 |
| `messages[].nodeId` | 棋谱图节点 id | 要交叉核对「这笔账记没记」 |
| `messages[].truncated` | 单条超过 8000 字符被截断 | `true` ⇒ 这条**不完整**，别当全文用 |
| `source.manualNodes` | 收进容器的条数 | 与 `messages.length` 恒等，可自校验 |
| `source.userNodes` | 图里 user 节点总数（含非手动） | `manualNodes/userNodes` = 手动占比，可做质量门槛 |
| `source.sessionSeq` | 生成时的会话位置 | 判断容器新不新 |

---

## 2. 什么时候会产生

**只在归档**（`#closeoutNowBody` → `#writeUserRoute`）。会话进行中的压缩**不产**容器
（用户 2026-11 的决定：压缩期只进热清单，不落盘）。

三道守卫（缺一不可，都在房间里）：

1. **图是重建的**（读不出/版本不符）且已有容器 ⇒ **不覆盖**（否则新图攒到相同条数会把真棋路盖掉）；
2. **0 条手动原话** ⇒ 不写；
3. **条数比现有少** ⇒ 不覆盖（`would-shrink`，只 warn）。

---

## 3. 消费方式（给记忆侧）

```bash
# 单个会话（演练，不写盘）
node scripts/user-route.mjs --session <id>
# 打印容器 JSON
node scripts/user-route.mjs --session <id> --json
# 批量（演练 / 落盘）
node scripts/user-route.mjs --all --limit 200
node scripts/user-route.mjs --all --write
```

**一条已定策略（用户 2026-12-01）**：**不补档，从新会话生效。**

- 旧会话缺 `manual` 字段 ⇒ **不回溯、不猜、不重建**（`rpcId` 当时没记，任何"补"都是伪造）；
- 压缩侧**不提供**任何 backfill 路径；记忆侧如需历史，按「没有就是没有」处理；
- 生效边界：**C667 之后新建的会话**，其用户原话带 `manual`，从而进容器与热清单 ——
  实测本会话 59 个 user 节点里 19 个 `manual === true`（最近三条全为 `true`）。

**两条不许假设**：

- ❌ 不许假设容器一定存在 —— 只有**归档过**、且该会话有手动原话才会有；
- ❌ 不许假设「容器里就是全部历史」 —— **C667 之前的图没有 `manual` 字段**，那些会话天然为空；
  这不是漏抓，是 `rpcId` 当时没记、**永久无法回溯**。CLI 会在输出里明确提示这一点。

---

## 4. 边界（为什么跨会话不在这里做）

| 层 | 数据来源 | 归谁 |
|---|---|---|
| **会话级**（本文件） | 单会话 manual 原话 | **压缩侧**（已交付） |
| 同项目跨会话 | 多份容器聚合 | **记忆侧** |
| 全局棋风 | 跨项目蒸馏 | **记忆侧** |

压缩侧的职责是**把底座做扎实**：逐字、带位置、可自校验、缺数据时**明说缺**而不是猜。
聚合与蒸馏需要「什么算同一个项目 / 什么是棋风特征」这类判断，那是记忆侧的领域。

---

## 5. 压缩侧如何使用它（同一条消息，不额外注入）

热清单每次 fold 就地整条替换，`USER ROUTE (verbatim, 用户手动发送 · 节选最近 n/k 条)` 段
与它一起换 —— **不新增注入消息、不新增请求**，边际成本只有 token（实测约 116 tokens/步）。
只收 `manual === true`、排除根目标、旧图无该字段时一个字符都不加。
