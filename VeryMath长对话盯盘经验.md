# VeryMath 长对话「盯盘」经验总结

> 来源：盯 VeryMath 智慧教材（`http://127.0.0.1:4173/`）里一个持续近一天的多轮长任务（OSTEP 操作系统期末题库：编写 → 第 1/2/3 轮自审 → 修复 → 交付 → 清理）的实战记录。
> 适用：页面里的 Copilot/Agent 跑长任务、且用户要求「不要停、一直盯着」时，如何判断它是在干活、空转还是已经产出，以及何时该介入。

---

## 0. 总纲（最重要）

1. **只看落盘，不看表象。** 「工具执行完成」只是上一次工具的状态；模型文字说「已完成」也不算完成。以磁盘上的文件（mtime / 大小 / 内容 / MD5）和可复跑的校验脚本为准。
2. **`status=done` ≠ 任务完成。** 一轮正常结束可能什么都没干（思考耗尽输出额度后 content 为空或只有一句「我先确认…」）。每轮 `done` 后都要校验目标产物，再决定下一步。
3. **最终回复会结束我的回合。** 任务没完成前，不要把中间进度汇报当成最终答复发出去——那在用户眼里就是「又停了」。要么在同一个回合里继续轮询，要么明确只做阶段汇报并马上续跑。
4. **刷新是核武器，不是常规操作。** 正常 `done` 后可直接发下一条，不需要刷新页面。重载会断开旧连接、触发服务端 abort（还会在控制台留下 500 和 `net::ERR_ABORTED`），只在确实要中止一个卡死的运行时才故意用。
5. **优先让 Agent 自己写脚本落盘，再复跑校验。** 不轻信它脚本的「ERROR/WARN」数字，要检查校验脚本本身是否有解析误报。

---

## 1. 数据在哪里（速查）

以课程 `OSTEP-v1.10-Full` 为例（其他课程同理，根目录为 `%USERPROFILE%\.course-copilot\courses\<课程>\`）：

| 内容 | 位置 | 说明 |
|---|---|---|
| 会话持久化状态 | `...\conversations\<会话id>.json` | 轮询看 `messages[-1]`：`role`、`status`（`running`/`done`）、`thinking`、`content`、`progress` |
| 成品笔记 | `...\outputs\notes\*.md` | Agent 写的交付物 |
| Obsidian 同步副本 | 如 `D:\Obsidian\VeryMath\OSTEP-v1.10-Full\notes\*.md` | 与 outputs 副本逐字节比对 |
| 学习资料库卡片 | `...\outputs\.build\artifacts\result-<resultId>.json` | 界面「学习资料库」实际读取的就是这里；`title/kind/content` |
| 待应用消费的产物 | `...\outputs\pending-<resultId>.json` | 正常结束的一轮会被应用自动读取、存为 result、然后删除 |
| Agent 的中间工作区 | `...\outputs\.build\quiz\` 等 | 审阅脚本、复算输出、`review-round*.md` 都在这里，属过程文件 |
| 应用缓存（保留） | `.build\artifacts`、`.build\references`、`.build\textbook-content`、`.build\pdf-pages`、`.rag` | 清理时不要动 |

轮询样例（PowerShell 里 `Start-Sleep -Seconds 540` 后再读，约 10 分钟一次）：

```python
import json
p = r"C:\Users\<用户>\.course-copilot\courses\OSTEP-v1.10-Full\conversations\<会话id>.json"
d = json.load(open(p, encoding="utf-8"))
m = d["messages"][-1]
print(m.get("status"),
      "thinking_len=", len(m.get("thinking") or ""),
      "content_len=", len(m.get("content") or ""))
print((m.get("content") or "")[:200])
```

同时扫一眼 `outputs\notes` 与 `outputs\.build\quiz` 下各文件的最新 mtime：**thinking_len 在涨 而文件 mtime 不动** 是最关键的异常信号。

---

## 2. 页面自动化（Playwright）操作要点

- 发送消息：`page.evaluate` 里用原生 setter 写 textarea 再 `dispatchEvent(new Event('input', {bubbles:true}))`，等 1.5–1.8 秒后点 `button[aria-label="发送要求"]`。
- 窄屏下 textarea 宽度为 0 时，先点文本为 `Copilot` 的按钮切回宽布局。
- `status=done` 时可直接发下一条，**不必刷新**。
- **不要 `page.goto('about:blank')` 再回来做「普通重载」**：这会关闭旧流，服务端写回失败，页面 Recent events 会出现 `POST /api/agent/run failed: "net::ERR_ABORTED"`，控制台 500。只有想主动中止卡死运行时才这么做，并且要预期这些日志。
- 模型/思考档位：点 `button[aria-label^="模型 "]`，在 `[aria-label="思考强度"]` 里选 `不思考` / `思考·低` / `思考·高` / `思考·最高`。选完写 `localStorage["course:thinking-level"]`（`off/low/high/max`）。**运行中该按钮通常禁用，需等 `done` 再切**；切完读 persisted 的 `label` 确认。临时降档完成后记得切回「思考·高」。
- Playwright 的 `page.evaluate` 返回可能非常大而被工具截断，只看开头预览、不要整段读。

界面上的文字（如「主线运行中：按 Enter 加入待发送队列，输入 /btw 可旁支提问」「模型连接暂时失败，正在重试」）属于产品交互提示，不代表服务器故障。

---

## 3. 怎么判断：在干活 / 思考空转 / 真失败

同一轮里，OpenAI 兼容协议下**思考 token 必须先结束，模型才能发出工具调用**；连续长思考时不会同时执行工具。所以：

| 观察到的组合 | 含义 | 对策 |
|---|---|---|
| `running`，工具进度在变，文件 mtime 在更新 | 正常干活 | 等，约 10 分钟看一次 |
| `running`，`thinking_len` 持续上涨，文件几分钟不动 | 模型卡在一整段超长推理里，还没走到发工具调用 | 先观察；涨到几万甚至十万字、十来分钟无任何文件产出，基本可判定本轮会烧完额度 |
| `running`，`thinking_len` 不涨、也无工具活动 | 可能等待上游/重试 | 结合页面是否显示「模型连接暂时失败，正在重试」；上游会自动重试，别急着重载 |
| `done`，content 为空/很短，且目标文件没更新 | **失败轮次**：思考吃光了输出额度，或只说了句「我先确认…」就结束 | 必须重发；把思考档位临时降到「不思考/低」，给非常具体、短、分步的指令 |
| `done`，文件更新了但 content 为空、缺总结报告 | 半成品：活干了但没收尾 | 看缺什么，补一条「补写总结/报告」的短指令 |
| `done` 且 content 写了「已完成」 | 仍要独立校验文件 | 复跑校验脚本、比对副本 MD5 |

其他坑：

- 页面上的「工具执行完成」可能是上一轮工具的残留状态，不代表此刻有工具在跑。
- `thinking_len` 从 3 万涨到 5.6 万、脚本文件几分钟不新增，就是典型的「纯思考空转」。
- 控制台里 KaTeX 的 `Unicode text character "首"/"块" used in math mode` 警告是笔记里的中文混进公式导致，不影响解读。

---

## 4. 模型思考档位经验（ecnu-max / ecnu-plus）

- `ecnu-max` 在「高/最高」档下，遇到开放式审阅任务（「检查第 N 章并修复」）容易反复长考，单次回复输出额度被思考耗尽：`thinking` 几万字到 11 万字、`done` 时 `content` 为空或只有一两句、没有生成任何文件。低档也可能长考一次，但明显更容易落盘。
- 已验证有效的组合拳：
  1. 等当前轮 `done`（或主动重载中止）。
  2. 临时切到「思考·不思考」或「思考·低」。
  3. 消息写得极具体：分步编号、指定要写的脚本文件名/输出文件、甚至把已定稿的结论或字段直接贴给它（「只落盘，不要重新分析或手算」）。
  4. Agent 在低档下写脚本、跑复算、写报告，通常几分钟内 `done`。
  5. 完成后切回「思考·高」并核对 `localStorage` 与页面 label。
- 拆分任务：一章或 4 道综合题一批，比「一次审完所有」更稳；但若指令开放，拆小后高思考仍可能长考，所以降档 + 具体指令更关键。
- 模型档位默认值已改为「高」并持久化（commit `d3cdd24`）；使用时注意临时降档后的恢复。

---

## 5. 交付物进资料库的机制（pending / artifact）——最容易踩的坑

### 机制

1. 每轮开始，服务端生成随机 `resultId`，约定 Agent 把结果写到 `outputs/pending-<本轮resultId>.json`（含 `id` 必须等于该 resultId，以及 `title`/`kind`/`content` 等）。
2. 只有当这一轮**正常结束**（没有 abort、没有被截断）时，`server/pi-agent.mjs` 才会读取该 pending、校验 `artifact.id === resultId`、`yield artifact`，随后删除 pending。
3. `server/api.mjs` 收到 `artifact` 事件后调用 `saveGeneratedArtifact`，保存成 `outputs/.build/artifacts/result-<id>.json`，学习资料库界面即可见。

### 为什么会出现「Obsidian 已经最新，资料库里还是旧版」

如果多轮同步脚本一直只写同一个旧 `pending-<旧id>.json`，而真正结束的轮次要么被 abort、要么思考耗尽被截断，那么应用永远不会消费它——资料库只有第 1 轮的旧卡片。**同步到 Obsidian 和 outputs 并不等于进了资料库。**

### 修复方法（不手工改 `result-*.json`）

1. 新发起一轮正常运行的对话，最好低/无思考并给出短指令。
2. 让它读取旧 pending 的 `title/kind/content`，以**本轮新的 resultId** 写到 `outputs/pending-<新id>.json`（只换 id，content 原样），然后给一句正常简短回复结束。
3. 本轮正常 `done` 后，应用自动消费并生成 `outputs/.build/artifacts/result-<新id>.json`，旧 pending 被删。
4. 独立校验：新卡片 `content` 与最终笔记逐字符一致（如 MD5 `868CD6EB48333F83020CF16152F10197`）。
5. 清理旧版 `result-*.json` 与失效的旧 pending。

其他注意：`list_outputs` 不会列出 `result-*`，别被误导；系统提示也禁止用 shell 手工编辑/复制 `result-*.json`，必须走正常协议。Obsidian/编辑器若显示旧内容，多半是编辑器缓存，以文件 mtime/MD5 为准，重开笔记或刷新即可。

---

## 6. Agent 自写脚本的坑与校验经验

- **死循环挂起**：Agent 写调度/同步模拟器时曾出现 `while` 死循环（SRTF 辅助函数循环里没更新 `cur`、RR 的 `cur` 没清空），进程挂住无输出。处置：用 `python -X faulthandler` 或信号转储堆栈定位到具体循环，按 PID 杀掉挂起进程，手动 patch 脚本后复跑。杀进程要按具体 PID（`Stop-Process -Id`），不要按名字杀。
- **校验脚本误报**：Agent 的 verify 脚本曾报 65 个 ERROR / 36 项 FAIL，实际是脚本假设有问题：把 `\leftarrow` 里的 `\left` 当成 LaTeX 定界符、粗体答案与旧串断言不匹配、B-2 速查行用区间/斜杠分组而校验只认字面枚举。处置：先读校验脚本的断言与解析逻辑，抽查几处正文确认是真错还是误报；修校验脚本后要求 ERROR 0/WARN 0，并独立再复跑。
- **独立复算**：对计算题让 Agent 写纯 Python 脚本复算（PV 穷举可达状态、调度甘特、银行家安全序、页表地址、磁盘调度等），比人眼核算可靠；摘要里保留脚本输出的关键数值对照。
- **三处一致**：最终必须验证 `outputs\notes\X.md` == `Obsidian\...\X.md` == 资料库卡片 `content`，三者 MD5 相同，再看题数、目录、附录等结构性指标。

---

## 7. 沟通节奏

- 用户说「不要停、每 10 分钟看一次」时，就按约 9–10 分钟一次轮询（例如 `Start-Sleep -Seconds 540`，同步调用 `initial_wait` 设 600 秒左右）。用户新消息会打断等待，但后台 sleep 仍会走完。
- 不要频繁重载、不要重复询问用户、不要空转汇报后停下。
- 进度汇报可以简短，但别把「已做一半」包装成最终答复；真正完成并验证后再给最终总结。
- 用户非常在意「你是不是停了」：说明原因时要讲清楚是「模型思考空转」还是「我汇报完结束回合」，并给出下一步继续做什么。

---

## 8. 清理与交付清单

收尾时（在确认三处 MD5 一致、校验全过之后）：

**保留**
- `outputs\notes\` 里的最终笔记（以及用户没要求删的其他历史成品）。
- Obsidian vault 里的最终副本。
- `outputs\.build\artifacts\` 里的最新版卡片，以及其他确实被资料库引用的卡片。
- 应用缓存：`outputs\.build\artifacts`、`references`、`textbook-content`、`pdf-pages`、`outputs\.rag`。

**删除**
- `outputs\.build\quiz\` 下的所有 `_r*` 脚本、复算输出、`review-round1/2/3.md` 等过程文件（若用户要「只留最终交付物」）。
- `.build\audit\`、根目录 `calc*.py`/临时文本等（视情况）。
- 失效的旧 `pending-*.json`、被取代的旧版 `result-*.json`。

本次清理共删除 118 项、释放 8.68 MB；清理前务必先逐项列清单并校验最终件 MD5，再删。

---

## 9. 本次 OSTEP 案例的最终状态（留档）

- 最终笔记：`操作系统期末综合练习·六章全覆盖题库（含详解）.md`
  - outputs 副本、Obsidian 副本、资料库卡片 `result-4bbac201-c34e-4be0-9eb7-815a8f084645.json` 三处一致：260,299 字节 / 136,567 字符，MD5 `868CD6EB48333F83020CF16152F10197`。
  - 结构：正文 126 题（选择 54、判断 6、简答 30、计算 36）＋ 综合大题 8 道 ＋ 附录 A 408 真题 11 道 = 145 张题卡；附录 B 速查。
- 相关仓库修复（已提交）：
  - `d3cdd24` 记住思考强度偏好并默认开启高。
  - `40a36e2` 流式输出期间周期性落盘、保存请求消费响应体，刷新不再丢思考过程。
- 遗留提醒：若再编辑附录 A-10，注意核对 B-2 速查行是否与正文一致；改完笔记后必须走正常一轮重新生成资料库卡片，Obsidian 同步不等于资料库更新。

---

## 10. 一页 SOP

```text
开始盯盘
 ├─ 记下目标产物路径 + 当前 mtime/MD5
 ├─ 循环（约每 10 分钟）
 │   ├─ 读 persisted 最后一条：status / thinking_len / content_len / progress
 │   ├─ 扫 outputs 与 .build/quiz 最新 mtime
 │   ├─ running + thinking 涨但无落盘 → 再等；持续超长 → 评估中止
 │   ├─ done → 立刻校验产物（复跑脚本、看文件变化、MD5）
 │   │    ├─ 有真进展 → 发下一步（具体、分步）
 │   │    └─ 空转/无落盘 → 临时切低思考或「不思考」，发极具体短指令，完成后切回高
 │   └─ 未完成 → 继续循环（不要以进度汇报结束回合）
 ├─ 全部完成后：三处 MD5 一致 + 校验 ERROR 0/WARN 0
 ├─ 资料库卡片未更新 → 走 pending 正常消费流程，不手改 result
 └─ 清理中间脚本/报告/旧卡片，保留最终交付物与缓存
```
