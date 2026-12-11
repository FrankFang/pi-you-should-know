# pi-you-should-know

[English](README.md)

一个 [pi](https://github.com/earendil-works/pi) 的「侧观察员」插件。每隔几轮对话，它会在后台悄悄问一次模型：**关于当前这个会话，有没有什么用户大概率不知道、但应该知道的事**——如果有，就在编辑器上方弹一张带边框的卡片：

```
┌──────────────────────────────────────────────────────────┐
│  💡 Heads up: 悄悄降级了模型                              │
│  第一个模型超时后 agent 换了一个更弱的模型重试，所以你正   │
│  在 review 的这份 diff 实际是由弱模型生成的……              │
│  1 more  2 known  3 chat  0 dismiss · /ysk                │
└──────────────────────────────────────────────────────────┘
```

在全屏 TUI 模式下，底部操作行是可点击的：悬停高亮、左键执行（`chat` 会把卡片内容以引用形式粘贴进输入框，方便你追问）。输入框**为空**时，按按钮前的数字也能选中（数字在落入输入框前就被吞掉，打字不受影响）。重写进行中，该行显示旋转中的 `re-explaining…` 并忽略点击。键盘党也可以用 `/ysk` 子命令完成同样的操作；在普通（非全屏）模式下，终端自己占用鼠标，命令行是唯一操作方式。

`1` 会**就地展开**这条提示的完整版：完整版和短版由观察员在同一次回复里写好，所以展开只是一次重绘、不调模型；这里**故意不用** `ctx.ui.custom()`——它会顶掉输入框，而输入框正是你在用的东西。展开后操作行变成评价行——`1 understood`、`2 chat`、`3 not relevant`、`4 not helpful`、`0 dismiss`——按 Esc（或 Backspace）收回短卡片。这些评价分开记录：评为 *not relevant* 的主题永不重现，评为 *not helpful* 的只算文笔不佳，同一主题可能以更好的说法回来。

这是对 Claude Code「You should know」插件思路的独立重实现。观察员从不与 agent 对话，也从不阻塞它——检查在 agent 回合结束后以 fire-and-forget 方式后台进行。

## 它会提示什么

观察员被要求只挑出**一件**事，否则保持沉默。每张卡片带两个标签之一，因为这两类事情的判断标准不同：

- **Heads up** —— 关于本次会话里发生了什么：agent 悄悄做的决定、看起来完成了但可能出错或未经验证的结果、会误导你的数字。代价很快就到。
- **You should know** —— 关于你正在做的东西实际怎么运作：某个系统、某个设计、某个会改变你下一步做法的边界情况。代价来得慢。

要过线，一条提示必须带来**具体的代价**（钱、一小时返工、一个会被你发出去的错误数字、一个你正卡在中间的决定）；必须在一周后、这场对话被忘光时仍然看得懂，并且用真实名字——不能写「第一个方案」「前面说过」；还必须是 agent 自己不会马上说出来的。琐碎小事、风格洁癖、泛泛的最佳实践、你已经解释过的内容，全部拒掉。大多数检查以沉默告终——这是设计使然。

## 安装

要求 pi **1.7.0 或更新**（卡片的鼠标交互依赖 `MouseRegion`、`setEditorText` 和 widget 的 `dispose()`，已在 1.7.0/1.8.0 上验证）。

不需要自己动手——**把下面这段话贴进 pi**，让 agent 帮你装：

```
帮我安装 git:github.com/FrankFang/pi-you-should-know 这个 pi 包：运行
`pi install git:github.com/FrankFang/pi-you-should-know`，需要的话 reload，
然后用 `pi list` 确认装上了。
```

不带 ref 就是跟踪 `main` 分支——pi 每次启动和 `/reload` 时都会重新拉取并 reset 到远端，更新自动生效。想固定版本的话改成 `@v0.0.3` 这样的 tag。

agent 会自己跑安装命令、reload 并确认安装成功。

**隐私提醒**：观察员会收到**整段会话 transcript**——代码、工具输出、以及滚动过的一切内容——所以观察员模型要选你本来就信得过的 provider。默认值（跟随会话模型）保证内容只留在同一个 provider；如果把 `PI_YSK_MODEL` 指向**别的 provider**，transcript 也会一并流到那家服务商。

<details>
<summary>或者手动安装</summary>

```bash
pi install git:github.com/FrankFang/pi-you-should-know          # 安装，跟踪 main（自动更新）
pi install git:github.com/FrankFang/pi-you-should-know@v0.0.3   # 或固定到 tag
pi -e git:github.com/FrankFang/pi-you-should-know               # 只试一次，不常驻
```

或者直接把 `extensions/you-should-know.ts` 复制到 `~/.pi/agent/extensions/`。

之后用常规的包管理命令维护：`pi list` 查看已安装包，`pi update` 重新拉取 git 源，`pi remove git:github.com/FrankFang/pi-you-should-know` 卸载。

</details>

## 命令

| 命令 | 作用 |
|---|---|
| `/ysk` | 立即检查一次 |
| `/ysk simpler` | 用更通俗的话重写当前卡片 |
| `/ysk less` | 压到一句话：是什么 + 一个后果 + 一个选择 |
| `/ysk more` / `/ysk page` | 就地展开这条提示的完整版（完整版早已写好，不额外调模型） |
| `/ysk chat` | 讨论当前卡片——隐藏卡片并把内容以引用形式粘贴进输入框，你补上问题后发送 |
| `/ysk known` | 「我已经知道了」——隐藏卡片，并永久拉黑该主题 |
| `/ysk dismiss` | 隐藏当前卡片 |
| `/ysk understood` / `/ysk notrelevant` / `/ysk nothelpful` | 不用展开，就像展开行里的选项那样评价当前提示 |
| `/ysk on` / `/ysk off` | 开启 / 关闭自动检查 |
| `/ysk status` | 查看设置，以及你目前为止的评价统计 |

## 配置

环境变量：

| 变量 | 默认值 | 含义 |
|---|---|---|
| `PI_YSK_MODEL` | 当前模型 | 观察员用的模型，格式 `provider/modelId`。**优先选与会话模型同一个 provider**——观察员看得到完整 transcript。默认值（当前模型）本身就是安全的；想省钱就选同 provider 下更便宜的模型 |
| `PI_YSK_EVERY` | `5` | 距上次检查至少经过 N 轮对话才自动检查一次 |
| `PI_YSK_TRANSCRIPT` | `80000` | 观察员拿到的 transcript 字符数（取尾部，限制在 4k–200k）。调小它就能降低每次检查的开销 |
| `PI_YSK_DEBUG` | 关 | 设为 `1` 后每次检查都会弹通知 |

开关状态和「已知主题」黑名单持久化在 `~/.pi/agent/you-should-know.json`（最多记 200 个主题）。在子 agent 会话中设置 `PI_YSK_CHILD` 为任意值可抑制检查。

## 设计说明

- **两个标签，同一条及格线**：`Heads up`（本次会话里的事，代价很快到）与 `You should know`（东西怎么运作的，代价来得慢）分开判，卡片才不会卡在两者中间、两边都不重要。提示词里还包含成对的 GOOD/BAD 示例、每档改写的字数上限，以及「一周后看不懂的指代一律禁用」的规则。
- **只展示一次**：卡片作为编辑器上方的悬浮 widget 恰好出现一次，不会重复写进可滚动的对话记录。
- **可点击**：操作行是一个鼠标区域，带逐按钮命中检测和悬停高亮（`selectedBg`），构建在 pi-tui 的鼠标分发之上；每个按钮与一个 `/ysk` 子命令一一对应，键盘路径不会分叉。
- **数字快捷键**：卡片上的数字（`1 2 3 0`，展开后是 `1–4 0`）通过 `ctx.ui.onTerminalInput` 触发按钮——在编辑器之前拦截、且仅在输入框为空时生效，打字完全不受影响。展开状态下按 Esc 或 Backspace 收回短卡片；但 agent 正在跑时 Esc 仍归它（那是中止键）。
- **两层、一张卡**：卡片是“打断”，展开的卡片是“深度”。完整版（≤160 词、用真实名字、加一个会让人意外的边界情况）由观察员在同一次回复里写好，所以 `1 more` 是瞬时的——不额外请求，也不接管屏幕，因为 `ctx.ui.custom()` 会顶掉输入框。
- **会被用的反馈**：四种评价分开计数——`not relevant` 同时拉黑该主题，`not helpful` 不拉黑，所以写得不好的一条以后还能以更好的说法回来。`/ysk status` 会报告这些数字。
- **同一件事不说两遍**：每次展示都用主题做键并记住 30 天，所以跨会话的完全相同重复会被丢掉，而同一想法的换词重提仍能进来。
- **提示进入对话时会自带标记**：`chat` 把你**正在看的**那一版（短版，或展开后的完整版）以引用形式放进对话，第一行明确写着“这并非本人所写、仅作背景信息”——因为正文是后台模型基于它未授权的 transcript 生成的，绝不能看起来像你说的话。终端转义序列（CSI 与 OSC）、控制字符和回车符都会被剥离，正文长度也会截断。
- **每次检查只花一次缓存请求**：观察员在整个 pi 会话里复用一个 session id（provider 会用它推导 prompt cache key）并要求 short 缓存保留，所以系统提示不会每五轮重计一次费。transcript 与上次完全相同的自动检查会被直接跳过。
- **字符边框**：卡片四边用制表符字符绘制（`┌ ─ │ └`），颜色取主题 accent 色。
- **非阻塞**：模型调用在 agent 回合结束后 fire-and-forget，绝不拖慢你的下一次输入。会话关闭时进行中的检查会被中止。
- **感知上下文**：观察员读取当前会话分支（工具结果会截断），要求返回 JSON，无法落到上下文里时保持沉默。

## 开发

开发在 **`dev` 分支**上进行——不带 ref 的安装跟踪的是 `main`（pi 每次启动/`/reload` 自动更新），所以 main 必须永远保持可安装状态。确认构建没问题后再把 `dev` merge 进 `main`，然后升 `version`、打 `vX.Y.Z` tag、推送。完整 checklist 见 `AGENTS.md`（pi 会把它作为项目 context file 自动加载）。

`pwsh test/run.ps1` 会打包扩展并跑 `test/ysk-harness.mjs`——用假 pi + 假 TUI context 真实渲染卡片并驱动它（数字键、展开、评价、chat 注入），不需要真终端。详见 `test/README.md`。

## 许可证

MIT
