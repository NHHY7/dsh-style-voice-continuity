# dsh-style-voice-continuity

dsh-style-voice-continuity 是一个配合 ai-fiction-writer 使用的极简 DeepSeek Harness（DSH）Cordis 插件，把你在 chapters/ 里确认过的章节文风固化成根目录可手工编辑的「风格基线.md」，跨会话复用为写前约束和写后逐句检查。

安装命令：`dsh plugin --profile desktop add github:<OWNER>/dsh-style-voice-continuity`（把 `<OWNER>` 换成你的 GitHub 用户名或组织名；本地源码安装把 `github:<OWNER>/dsh-style-voice-continuity` 换成 `file:<插件绝对路径>`）。

Compatible with: dsh 0.3.x / 0.4.x

**只读本地稿、不上传、不训练模型、不打分。** 插件运行时不发起任何网络请求，不调用模型或外部服务，不使用 child_process，也不包含遥测、评分、排名或训练逻辑；从 GitHub 安装时由 DSH / pnpm 下载源码包，这是安装动作，不是插件运行行为。

## 它解决什么

ai-fiction-writer 的十个 Skill 已经负责大纲、设定、正文、逻辑、进度、去 AI 味、审稿和扫榜；本插件只补一层：**跨会话保留作者自己的文风基线**，并把这份基线用于写前和写后。它不写正文、不注册任何与 ai-fiction-writer 十个 Skill 同名的 Skill，只注册 3 个工具和 1 个斜杠命令：

| 名称 | 类型 | 作用 | 写入范围 |
| --- | --- | --- | --- |
| `/voice on` `/voice off` `/voice status` | 会话命令 | 开启、关闭、查看当前会话生效状态；默认关闭 | 仅进程内当前会话状态 |
| `voice_update_baseline` | 工具 | 从 chapters/ 提炼并重写根目录 `风格基线.md`（≤600 字） | 只写根目录 `风格基线.md` |
| `voice_prewrite_brief` | 工具 | 在 `build_context.py` 生成上下文包之后，输出 ≤600 字写前简报 | 不写任何文件 |
| `voice_check_chapter` | 工具 | 写后逐句定位禁语、情绪直述、段末升华、否定-修正，给出句号与替换建议 | 默认只预览；仅 `write: true` 时写根目录 `.voice-backups/` 并写回被检查章节 |

## 安装与卸载

要求：DeepSeek Harness 0.3.x 或 0.4.x；Node.js >= 18；已安装 ai-fiction-writer；工作区里已有 `.novel/`（或先用 ai-fiction-writer 初始化）。

```powershell
# 从 GitHub（发布后把 OWNER 换成你的 GitHub 用户名/组织名）
dsh plugin --profile desktop add github:<OWNER>/dsh-style-voice-continuity

# 或从本地源码目录安装（无网络、无第三方依赖、无构建步骤）
dsh plugin --profile desktop add file:<插件绝对路径> --offline

# 启动带该 profile 的 DSH
dsh --profile desktop
```

也可以在 DSH 会话里让 agent 调用 `plugin_manager` 的 `install_bundle`，目标填 `file:<插件绝对路径>` 或 `github:<OWNER>/dsh-style-voice-continuity`。当前 profile 的插件管理器会把包写入该 profile 的 `node_modules` 并在配置中挂载本包的 `cordis.patch.yml`。

卸载（测试 profile 把 `desktop` 换成对应名字即可）：

```powershell
dsh plugin --profile desktop remove dsh-style-voice-continuity
```

卸载会移除依赖与 bundle 挂载，不会动章节、`.novel/`、根目录 `风格基线.md` 或 `.voice-backups/`。仓库源码直装不经过 npm 发布，也没有 `prepare` / 构建脚本；`package.json` 的 `files` 白名单只包含源码、测试、补丁清单、README 和 LICENSE。

## 使用流程

1. **仅在当前会话需要时打开开关**：发送 `/voice on`。默认关闭；状态只保存在内存，DSH 重启或插件重载后回到关闭，`/voice status` 可随时查看。开关关闭时三个工具都会拒绝执行并提示先 `/voice on`。
2. **只在明确要求时更新基线**：对 agent 说「更新风格基线」，确认它调用 `voice_update_baseline`。不要在没有这句明确指令时自行调用；工具说明里也写明了这一限制。其余时候插件只读取 `风格基线.md`，你可以随时手工编辑，下一次显式更新前不会再被覆盖。
3. **每章写正文前**：先按 ai-fiction-writer 的流程运行 `.novel/scripts/build_context.py --chapter N`，生成 `.novel/progress/context/chNN-context.md`；再调用 `voice_prewrite_brief`（参数 `chapter: N`，可带 `volume`）。它只读根目录基线、`.novel/outline/` 下对应大纲，并检查上下文包是否存在且非空，然后把 ≤600 字简报注入写作约束。没有上下文包时会报错并提示先运行 build_context.py；此时不需要章节正文已经存在。
4. **写完后检查**：调用 `voice_check_chapter`（`chapter: N`，可选 `volume`、`write`）。默认 `write: false` 只预览，原稿一字不改；确认建议后，只有显式传 `write: true` 才会先备份原稿再写回命中句。示例：

```json
{ "chapter": 4 }
```

```json
{ "chapter": 4, "write": true }
```

## 1）只读输入与「风格基线.md」

- 基线提炼只读 `chapters/` 下文件名以 `chNN` 开头的 `.md` 章节（递归，忽略隐藏目录与符号链接）；不读隐藏文件，不读 `.novel/` 里的正文或进度状态。
- 这里把 `chapters/` 里的 `chNN` 稿件视为作者确认要纳入的稿件；插件不会自动判断某个文件是否定稿，也不会自动触发更新。请只把同意纳入的稿件放在该目录，并只在明确说「更新风格基线」后调用。
- 提炼与写前简报会读取 `.novel/outline/` 下的 `.md` 章节大纲；除此之外对 `.novel/` 只检查 `progress/context/chNN-context.md` 是否存在、非空、是否仍位于工作区内，不读取其内容、不写入任何文件。
- 生成的根目录 `风格基线.md` 同时保证：
  - 总字符数（按 Unicode 码点计，包含 Markdown 标题与换行）≤600；
  - 3–5 条「具体写法」；
  - ≤8 条「禁语与套话」；
  - 恰好 1 条「叙事锚点」；
  - 每一条自动生成的写法、禁语、锚点都带 `【来源：chNN】`；
  - 若 5 条写法导致超长，先去掉可选的「段末留白」；仍超长则从禁语列表末尾裁剪；再超长则报错且不写入。
- 所有数据来自本地稿件中可统计的句长、对白比例、分段长度、动作词/感官词密度、常见套话出现次数，以及第一/第三人称叙述倾向；由确定性文本规则生成，不调用模型、不做语义评分。
- 手工编辑规则：`风格基线.md` 必须保留 `## 具体写法`、`## 禁语与套话`、`## 叙事锚点` 三个小节。只有「禁语与套话」小节里的 `- 条目` / `* 条目` 会被当成禁语；生成时附加的 `【来源：…】` 会在匹配时去掉，手写的 `【手写补充】` 同样可用。禁语按字面子串匹配，区分大小写；可在条目两端加反引号。写前简报直接引用整份基线（必要时截断到 600 字）；写后检查直接使用当前文件里的禁语与规则，手工改动即时生效。
- 只有显式调用 `voice_update_baseline` 才会重写这个文件；重写会覆盖你上一次的手工修改（所以请只在明确想重建时调用）。

生成样例（节选，实际内容取决于你的稿件）：

```markdown
# 风格基线

## 具体写法
- 短句推进：本稿句长中位数约 12 字，短句占 57%、长句占 0%；一个动作或一个信息就收句，不连续堆叠修饰语。【来源：ch02】

## 禁语与套话
- 轻轻叹了口气【来源：ch01】
- 仿佛【来源：ch02】

## 叙事锚点
- 第三人称限知：镜头贴着人物的动作与感官走，不越界写他人内心；用对白与动作推进。【来源：ch02】
```

其它边界：`chapters/` 不存在、为空或没有 `chNN*.md` 时，更新基线会报错，且不改 `风格基线.md`；不同卷出现重复章节号时拒绝更新并指出重复文件；章节可见文字不足 40 字时拒绝提炼。

## 2）写前简报

- 前置条件：根目录有 `风格基线.md`，且当前工作区存在非空 `.novel/progress/context/chNN-context.md`（即已运行 `build_context.py --chapter N`）。
- 只读根目录基线 + `.novel/outline/**/*.md`；**不需要也不要求**本章正文已存在。
- 大纲选择：先找路径或正文中显式提到 `chN` 或 `第N章` 的大纲文件，最多取 3 个；一个都没提到时退回没有提到任何章节号的全局大纲；仍没有则提示按风格基线写并核对细纲。
- 输出是 `写前简报｜chNN` + 【风格基线】+ 【本章大纲】。总字符数 ≤600；超长时先保大纲一部分、再截基线，保留部分末尾加省略号。简报由确定性算法拼接/截断，不改写你的基线和原文。
- 返回文本可直接作为写作约束注入，示例调用 `voice_prewrite_brief {"chapter":4}`。

## 3）写后逐句检查与可选写回

识别四类问题（只针对正文，不把 Markdown 标题、HTML 注释、代码块、frontmatter 当正文）：

- **禁语**：`风格基线.md` 的「禁语与套话」条目。对白里的禁语会被报告，但不会自动改写对白。
- **情绪直述**：叙述里「感到/觉得/心里一阵 + 情绪词」等直给表达；用动作或对话提示替代。引号/「」等对白内容不参与这一检测。
- **段末升华**：段落末尾句里出现「仿佛整个世界都安静了」「终于明白了」「这就是……意义」等升华或顿悟套式，且位于该段最后一句。只做句子内裁剪建议。
- **否定-修正**：叙述里的「不是/并不是/并非 A，而是/只是 B」等绕弯句式；建议直接落 B 或改成动作。

报告格式（每条命中）：

```text
【第3句｜第4段｜第9行】禁语（仿佛）
原句：她没有接话，只把伞柄往里收了收，仿佛没听见。
建议：她没有接话，只把伞柄往里收了收，没听见。
```

句号按全章正文顺序累计（第 N 句），并给出段落序号和原始行号（第 L 行），便于逐句定位。建议是本地正则与模板生成的草稿，可能有生硬之处；重要句子请先看预览再决定是否写回。

- **默认预览**：`write` 不传或为 `false` 时绝不写文件，只返回模式「预览（未写回）」、命中列表和建议。
- **显式写回**：只有参数恰为 `write: true` 才进入写回分支：
  1. 重读章节，确认检查期间原文未变；变了就中止且不创建备份；
  2. 在根目录 `.voice-backups/<UTC时间戳>/<章节相对路径>` 以宽松独占方式写入原稿（备份目录若解析到工作区外，直接中止）；
  3. 再确认原文未变，原子替换章节文件；
  4. 只替换命中且可自动应用的单句片段；同一行多句从后往前改，未命中的行、段落、空行、CRLF/LF、BOM、frontmatter 原样保留。任何未命中段落一个字不动。
- 对白内命中和无法安全自动替换的句子会显示「仅提示/建议人工改写」，`write: true` 时也不会改动这些句子；若没有可自动应用的替换，就不写回也不产生备份。
- 写回不修改 `.novel/` 任何文件，不碰 `风格基线.md`。备份只增不删，需要回滚时把 `.voice-backups/` 中对应原稿复制回章节即可。

## 本地边界、权限与隐私

- 依赖仅 Node.js 内置模块（`node:fs`、`node:path`、`node:crypto`）；无第三方运行时依赖；无构建、无 `prepare`。
- 不申请额外权限，不注册设置页、不弹窗、不注册 Skill；只注册上述 3 个工具和 `/voice` 命令。
- 所有路径在读取前都会 `realpath` 并检查仍在当前工作区内，拒绝通过符号链接逃逸；只扫描常规文件，跳过符号链接和隐藏目录。
- 不发起 HTTP/WebSocket/DNS 请求，不调用模型，不上传章节、基线或路径，不训练模型，不打分、不排名、不生成评分报告，不做任何遥测。
- 写入仅出现在：`风格基线.md`（显式更新基线时）、`.voice-backups/` 与命中的章节文件（显式 `write: true` 且确有自动替换时）。任何情况下都不会写入 `.novel/` 或 ai-fiction-writer 自己的数据文件。

## 已知限制

- 文风提炼是可解释的统计/词表规则，不是生成式 AI；它不判断文学好坏，也不为你代写正文。
- 禁语表来自内置常见套话候选在稿件中的实际出现，以及你手工添加的条目；未出现的套话不会凭空进表。
- 自动替换只是写作辅助，可能改变原句细微语义；务必先读预览。对白内容永远不会被自动改写。
- 会话开关是内存态，插件升级、重载、DSH 重启都会回到默认关闭。

## 开发与自测

```powershell
cd dsh-style-voice-continuity
node test/core.test.js       # Node 内置测试运行器，14 项核心测试
npm pack --dry-run           # 查看实际打包清单（无网络）
```

核心逻辑在 `lib/voice-core.js`（纯文本分析、无 I/O / 无网络），DSH 接入在 `index.js`（注册工具/命令、路径校验、备份写回）。项目用 MIT 许可证，见 [LICENSE](./LICENSE)。
