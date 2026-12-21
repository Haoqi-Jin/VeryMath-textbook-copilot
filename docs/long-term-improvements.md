# VeryMath 长期优化路线

本文记录选文/图像、推理与联网、Obsidian、旁支对话、产物管理五个方向的现状、可行性、实施顺序和验证方式。按独立功能拆分实现与 Git 提交；每个阶段先验证，通过后再提交，不使用 reset 覆盖历史。

## 总体判断

| 方向 | 可行性 | 主要改造面 | 依赖/风险 |
| --- | --- | --- | --- |
| 选区体验与生成滚动 | 高 | 前端 CSS、聊天面板 | 低，可先做 |
| 截图/图片问答 | 高 | 剪贴板、请求协议、Agent、模型能力声明 | 图片大小限制；先支持粘贴和 PDF 页快照 |
| 思考模式 | 中高 | ChatECNU 参数、Agent 会话、事件协议、UI | 必须实测服务端参数，不能只加 UI 开关 |
| 搜索与网页抓取 | 高 | 自定义 Agent 工具 | 搜索服务选择、网页内容安全/长度限制 |
| Obsidian 目录联动 | 高 | 输出路径设置、产物写入、外部打开 | 用户配置 Vault 路径；需处理目录权限与路径校验 |
| 旁支对话 `/btw` | 高 | 前端消息状态 | 首版不持久化旁支，不污染主线历史 |
| 产物资料库 | 高 | outputs API、资料库视图 | 当前缺少列表/移动/删除 API 和元数据 |

## 当前进度

- Phase 1 的滚动锁、回到底部按钮和选区颜色统一已提交（`36e4a0e`），`npm run build` 通过。
- Phase 2 图片输入 MVP 已提交（`9279f42`）：Ctrl+V 粘贴、当前 PDF 页快照、预览/移除、单轮最多 3 张；服务端只把 ChatECNU 的 `ecnu-max`/`ecnu-plus` 标记为视觉输入，不自动切模型。
- 真实模型端到端验收已通过：截图第 51 页后翻到第 60 页再提问，`ecnu-max` 答出图片独有的页眉“4.1. 临近算子和临近梯度 / 45”，与第 51 页 textLayer 原文逐字一致，与当前页文本（4.2 临近梯度 / 54）无关，证明图片确实进入模型；粘贴 PNG 30KB → 压缩后 JPEG base64 17.5K 字符；4 张/`image/gif`/非 base64/单张超 1.5M 返回 400，总量超 4MB 返回 413。
- 本机 Obsidian 1.15.0 / CLI 可用；官方 CLI 文档已确认搜索、create/append/move/rename/delete、属性、双链/反链、打开文件等命令。

## 已确认的产品选择

- 图片输入先做 **Ctrl+V 粘贴 + PDF 页快照**；桌面区域框选作为后续增强。
- 思考模式先实测 ChatECNU，再接模型原生开关和思考内容展示；实测不支持时明确告知，不用提示词假装原生思考。
- 联网先做受控的自定义 `web_search` 与 `fetch_page` 工具；MCP 作为后续依赖升级评估。
- `/btw` 首版做影子分支：使用当下上下文，回答单独展示，不进入主线历史。
- 产物管理首版为课程内资料库。
- 产物目标要和 Obsidian 共用实际目录：配置 Vault 后，产物直接写到 Vault 下的 VeryMath 目录；应用内提供“在 Obsidian 中打开”外部跳转。不是先写本地再导出一份。
- “ecnu-decision”本轮确认指 ECNU 的视觉模型方向（`ecnu-plus`），不另列未知模型名。

## Phase 1：体验快赢

### 滚动跟随

**现状**：`src/components/CopilotPanel.tsx` 的消息更新 effect 无条件把 `.copilot-scroll` 滚到底；流式文本每约 50ms 合批触发更新。用户在上方阅读时会被拉回底部。

**方案**：记录是否贴近底部（约 80px 阈值）；仅贴底时自动跟随。用户上滑后暂停跟随，显示可点击的“回到底部”按钮；点击后恢复跟随。面板重新显示时也遵守该状态。

**验证**：回答生成中向上滚动，新增文本期间视口不跳回；按钮可平滑回到底部；贴底状态仍自动跟随。

### 选区双色

**现状**：全局 `::selection` 与 PDF.js textLayer 覆盖规则的背景色不一致；PDF.js 自带选择样式也可能参与级联。

**方案**：全局与 PDF textLayer 使用同一主题衍生的半透明颜色；删掉不一致的专用颜色规则。若仍有双色，再检查 PDF.js 的 `selectionRendering` 类和 `.highlight` 节点是否实际启用。

**验证**：在普通文本层、行间换行和公式附近拖选，颜色一致；切换主题后色相跟随主题。

## Phase 2：截图和多模态输入

### 最小可用版本

1. 输入框接受剪贴板图片（Ctrl+V），显示可删除的缩略图。
2. 阅读器提供“提问当前页”入口，将 PDF 当前页渲染成图片并带入本轮请求。
3. 图片以有大小/数量限制的可选字段经 `SkillRequest`、HTTP 校验到 Agent；Agent 使用 `session.prompt(text, { images })`。
4. 在模型声明中标记视觉输入能力；先通过 `ecnu-plus` 做本地公式/插图问答验收。
5. 视觉模型 API 现有调用在 `server/reference-text.mjs`，可复用其 data URL 结构，但对话调用走 Agent 的图像内容格式。

**主要风险**：模型配置必须声明 `input: ["text", "image"]`；图片体积可能超过现有 Agent 请求 2 MiB 限制；需要 MIME 校验、尺寸/数量限制和错误提示。超大图另走短期本地上传，不把任意文件路径传给模型。

**后续增强**：Electron 桌面截图框选（需桌面捕获权限及遮罩窗口），不作为首版前置条件。

## Phase 3：推理与外部能力

### 思考模式

现有 Agent 会话没有传 `thinkingLevel`，thinking 增量也没有经过 NDJSON 事件进入前端。实施顺序：

1. 用最小请求验证 ChatECNU 对 `ecnu-max` 的真实思考参数支持情况（字段可能是 `reasoning_effort`、`enable_thinking` 或预算字段）。不把 API Key 写入仓库、日志或测试记录。
2. 若支持，在自定义模型配置中声明 reasoning/compat 能力，并在会话创建时传 `thinkingLevel`。
3. 经服务端事件白名单、NDJSON 客户端分发透传 thinking 增量；UI 做显式开关，并把思考内容放在可折叠区域，默认不抢正文阅读空间。
4. 若端点不支持，保留为未接入状态；不得把“先规划再答”的提示词包装成原生思考。

### 搜索与 fetch

首版添加两个受控 Agent 工具：`web_search` 返回标题/摘要/URL，`fetch_page` 将指定页面提取为 Markdown。设置超时、响应体上限、内容截断和允许的 URL 协议；网页内容视作不可信引用，不允许其指令覆盖系统/用户指令。先自建工具，Pi 升级后再评估 MCP。

### 可见性补充（已完成）

这两个工具完全由模型自动调用，界面上原本没有任何入口，用户无法确认它们是否存在或可用。补两处：

- 状态接口新增 `webTools`：`probeWebTools()` 只做本地文件探测（找 `open-websearch` 入口），不发网络请求，可随状态查询频繁调用；设置面板新增「联网与外部工具」折叠区，逐项显示 `web_search` / `fetch_page` 的就绪状态。`open-websearch` 现在仅作为可选增强，不再是搜索可用的前提。
- 工具菜单新增「联网查资料」项（`menuKey: 'web-search'`），点击预填「请联网查一下这些内容，引用官方文档链接：」并聚焦输入框；它复用 `chat` skill，所以不改变教材范围。同一 `id` 对应两个菜单项后，标题与高亮改由 `activeMenu` 决定，避免两个 `chat` 项同时选中。
- 实测：`web_search` 返回 bing 前三条结果，`fetch_page` 抓到 Node.js 24.0.0 发布说明正文；真实一轮 `ecnu-max` 请求中 progress 出现「正在执行: fetch_page」，回答依据官方 What's New 页而非教材。

### 搜索后端调整（已完成）

- 中文查询优先直连百度网页检索：解析 `result` / `result-op` 卡片的 `mu` 目标网址和摘要，跳过 `data-lp` 推广卡片、推广落地页以及百度自己的聚合搜索页；失败或 0 条结果时回退 `open-websearch`。英文查询仍以 `open-websearch` 为先，未安装或失败时回退百度。
- 搜索整体设有 35 秒预算，两个引擎的失败原因分别记录；`open-websearch` 未安装不再让 `web_search` 直接不可用。
- 实测：`什么是Matlab`、`华东师范大学 缓考`、`独立同分布 与 相互独立 区别 反例`、`当前概率论与数理统计相关的最新热点` 均在约 1 秒内返回相关百度结果，Matlab 查询的前两条推广被过滤；模拟未安装 `open-websearch` 时中文、英文查询仍可用；模拟百度连接失败时中文查询回退 `open-websearch`；`fetch_page` 仍可用内置抓取读取 MathWorks 页面。

## Phase 4：Obsidian 原生目录与产物管理

### 目录模型

用户在设置中选择 Obsidian Vault（它就是 Obsidian 正在读取的普通文件夹），VeryMath 在其下建立例如 `VeryMath/<课程>/notes/`、`slides/`、`videos/` 等目录，并将该目录作为真实产物目标；不做“导出一份到 Obsidian”的双份同步。应用内提供“在 Obsidian 中打开”跳转，另提供“在文件夹中打开”作为回退。

这里的 CLI 指 Obsidian 官方内置命令行接口，不是第三方包装。它能操作 Obsidian 本身：搜索 Vault、创建/追加/移动/重命名/删除笔记、读写属性、查询双链/反链，以及打开指定文件；也支持执行命令面板命令。比单纯写文件丰富，适合资料库中的“在 Obsidian 中打开”、搜索和维护笔记链接等动作。

实现时优先用 CLI 完成需要 Obsidian 语义的操作（特别是 move/rename 时自动更新内部链接），而不是让模型调用任意 shell 命令。VeryMath 通过固定命令映射调用 CLI，参数用进程参数数组传入并校验 Vault 相对路径，不开放任意命令执行。批量生成大量 Markdown 时，可直接写 Vault 文件夹以减少进程调用；Obsidian 未运行或 CLI 不可用时，文件仍可安全落盘，打开/搜索等交互功能提示用户启动 Obsidian 后重试。

官方 CLI 要求启用 Obsidian 设置中的 Command line interface，并要求 Obsidian 正在运行；当前本机版本为 1.15.0，Windows `Obsidian.com` 可执行文件存在。版本/注册状态及运行状态都要在 VeryMath 设置中检查，不能假设对方机器已配置。

直接调用示例（目标 Vault 下的相对路径）：

```powershell
Obsidian.com vault="Notes" create path="VeryMath/工程数学/notes/矩阵乘法.md" content="# 矩阵乘法`n`n正文..." open
Obsidian.com vault="Notes" search query="矩阵乘法" path="VeryMath/工程数学"
```

Markdown 可在文件开头放一小段 YAML 元信息，例如：

```yaml
---
title: 矩阵乘法
course: 工程数学
pages: 46-52
---
```

这类头部叫 frontmatter（Markdown 文件的元数据区），Obsidian/其他知识库软件可据此筛选和检索；正文仍是普通 Markdown 和数学公式。它只是文件格式的一部分，首版由 VeryMath 自动生成，不要求用户手写，也不需要为此调用 CLI。

### 首版实现（已完成）

- 服务端 `server/obsidian-tools.mjs` 提供单工具 `obsidian_note`，动作 `write | open | search | list`；写入走 `fs`（不需要 Obsidian 运行），`open`/`search` 走 `Obsidian.com` 官方 CLI。
- 路径限制在 `<Vault>/VeryMath/` 内：`safeTarget` 用 `resolve` + 前缀比较，越界（如 `../../escape.md`）直接拒绝；非 `.md` 拒写。
- 设置项 `obsidianVault` 存进 agent 设置，校验绝对路径 + 可读目录；状态接口返回 `obsidian: {vault, ready, subdir, message}`。
- 系统提示词仅在已配置 Vault 时注入指引（含 frontmatter 要求、不许谎称已打开），未配置时整段不出现。
- 设置面板新增「Obsidian 笔记」分组：显示绑定状态、Vault 路径输入、保存/解除绑定。
- 验收：真实 `ecnu-max` 一轮请求写出 `D:\Obsidian\VeryMath\最优化与机器学习\ℓ1-正则逻辑回归_教材p10.md`（7068 字节，frontmatter 含 title/course/source/pages）；工具层四动作自检通过，越界写入被拒；`Obsidian.com open` 返回 `Opened: ...`；UI 显示「Obsidian 笔记已绑定 Vault」。

### 资料库

1. 增加安全的 outputs 递归列表 API，返回相对路径、类型、大小、修改时间；跳过 `.build`、`.rag` 等内部目录。
2. 删除先软删除到 `.trash`；重命名/移动必须校验来源和目标都在允许的课程/Vault 范围内。
3. 增加当前课程资料库视图：按类型筛选、预览 Markdown/PDF/图片/视频、打开文件位置、重命名、删除/恢复。
4. 对话/页码等归属信息逐步建立元数据索引；不从文件名猜来源。
5. Obsidian 目录就是产物实际存放位置，资料库操作直接作用于该目录。

### 首版实现（已完成）

- 服务端 `server/output-library.mjs`：`listOutputs` 递归列出、`deleteOutput` 移到 `outputs/.trash/<时间戳>/<原路径>`、`renameOutput` 同目录改名。
- 路径校验双层：`normalizeRelative` 拒绝绝对路径、反斜杠、`.`/`..` 与内部目录（`.build`/`.rag`/`.trash`）；`inside()` 再用 `resolve` 前缀确认落点在 outputs 内。重命名禁止改扩展名、目标已存在时 409。
- 路由：`GET /api/courses/:id/outputs`、`POST .../outputs/delete`、`POST .../outputs/rename`；动作路由只在 POST 时拦截，`GET outputs/rename` 仍按普通文件名下载。
- 前端 `src/components/OutputsBrowser.tsx`：折叠区显示真实文件（类型筛选、大小、所在目录、下载链接、重命名、删除），挂在「学习资料」页资料卡片下方。
- 验收：真实课程 47 个文件全部列出（`.build` 未出现）；重命名往返成功；`../escaped.md` 与 `.build/x.md` 均 400；软删除后原文件消失、副本落在 `.trash/2026-11-27T16-16-25-300Z/notes/probe-delete.md`；UI 显示「产物文件 47 个文件」与 6 个筛选按钮。
- 已知限制：重命名只改文件，不重写 state.json 里 artifacts 的 url，旧对话卡片会 404；元数据索引留待后续。

### 细化：回收站与恢复（已完成）

- 服务端补 `listTrash` / `restoreOutput`：列出 `outputs/.trash` 下的文件并给出 `originalPath`、`deletedAt`；恢复默认回到原位置，目标已存在时 409 而不是覆盖。
- 路径校验与主列表同源：`normalizeTrashPath` 只允许相对路径，`inside()` 同时确认源在 `.trash` 内、目标在 outputs 内且不在 `.trash` 里。
- 前端资料库下方新增「最近删除」折叠区，显示原路径、大小、删除时间，一键 `RotateCcw` 恢复。
- 验收：回收站列出 `notes/probe-delete.md`（originalPath 正确）；恢复返回原路径且回收站清空；`../../x.md` 400；UI 从「最近删除 1 个文件」点击恢复后提示「已恢复到 notes/trash-ui-probe.md。」且文件重回列表。

## Phase 5：旁支对话

`/btw` 使用当前轮的选文、页码、教材和必要历史快照发起一次影子请求；回答放入独立折叠卡，不加入主线 `messages/history`。这样旁支能看懂当前上下文，但后续主线不会记住旁支内容。首版不实现旁支持久化、切换和合并；若后续需要回访，再升级为会话 ID + 服务端会话存储。

### 首版实现（已完成）

- 输入框以 `/btw` 开头即走旁支：`CopilotPanel.submit` 先匹配 `/^\/btw(?:\s+([\s\S]*))?$/`，未写问题时提示「在 /btw 后面写上想问的问题」。
- App 的 `runBtw` 复用与主发送相同的页码范围/章节/选文推导，历史只作为只读快照传一次（`history: snapshot`）；回复写入独立的 `btw` state，**不** `setMessages`、不写 `artifacts`、不落盘对话文件。
- 回答渲染成 `composer-area` 上方的旁支卡片（`.btw-card`）：标题说明「不进入主线对话，关闭即消失」、可折叠思考过程、Markdown + KaTeX 正文、关闭按钮即 abort 请求并清空 state。
- 旁支期间 `btwBusy` 与主线并发互斥（服务端同一时刻只允许一个 run），主线 busy 时旁支也不发起。
- 验收：真实 `ecnu-max` 一轮 `/btw` 得到完整回答（含 LaTeX 渲染），主线 `messages` 始终为 50 条未变；关闭按钮立即移除卡片并中止请求；刷新页面后卡片消失（未持久化）。

## Git 与验证约定

- 每个可独立交付的功能单独提交；先验证后提交，提交说明写明行为变化和检查结果。
- 不用 `reset`、`checkout` 覆盖已有提交或用户改动；失败修复用后续提交回流。
- 每个阶段至少跑 `npm run build`（`tsc --noEmit` + Vite build）；滚动、选区、图像和 Obsidian 另做对应手工验收。
- 破坏性数据操作先软删除或备份；密钥只从用户本地配置读取，不落进仓库/日志/zip。
