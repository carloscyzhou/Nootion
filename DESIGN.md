# Nootion 前端设计规则

做任何前端改动（页面、组件、样式、评审）之前先读完本文。**不符合本文的改动不许提交。**

参考对象是 Apple 和 DJI 官网：扁平、克制、留白大、字体层级清楚。规则由 Carlos 定，新规则加在[第 9 节](#9-后续规则)。

适用范围：新写的和这次改到的界面。旧页面改到哪里，就把哪里改到符合。

## 1. 技术栈与组件

| 用途 | 用什么 |
|---|---|
| 样式 | Tailwind CSS 4，token 在 `apps/web/src/index.css` |
| 组件 | shadcn/ui，源码在 `apps/web/src/ui/`，行为来自 Radix |
| 图标 | Lucide（`lucide-react`），16 px，默认 `text-dim` |
| 动画 | Motion（只用 `motion/react-m` + `LazyMotion`），简单的用 CSS |

- 已有组件：`Button`、`Badge`、`Progress`、`Empty`（空和错误状态）、`Crossfade`（状态切换），以及 `components/Skeleton.tsx` 里的骨架条。先用这些。
- 缺组件时，在 `apps/web` 下运行 `npx shadcn@latest add <名称>`，拷进来后把类名换成下表的 token，删掉用不到的变体，再使用。不要在页面里临时拼一个。
- shadcn 的类名和本项目的对应关系（注意它的 `accent` 是悬停底色，本项目的 `accent` 是强调色）：

| shadcn | 本项目 |
|---|---|
| `bg-primary` / `text-primary-foreground` | `bg-accent` / `text-white` |
| `bg-accent`、`bg-muted`、`bg-secondary` | `bg-fill` |
| `text-foreground` / `text-muted-foreground` | `text-ink` / `text-dim` |
| `bg-background` / `bg-card` | `bg-canvas` / `bg-card` |
| `border`、`border-input` | `border-line` |
| `destructive` | `bad` |

- 不引入 MUI、Ant Design 等自带风格的套件，也不用 Magic UI、Aceternity 一类的花哨动效。加新依赖要在汇报里说明理由。

## 2. 扁平与克制

- 颜色只有中性灰阶加**一个**强调色 `accent`。`good` / `warn` / `bad` 只表示状态，不做装饰。
- 层次靠底色差（`canvas` → `card`）、1 px 细线（`ring-line`、`divide-line`）和留白。阴影只给浮层（菜单、对话框）。
- 禁止：装饰性渐变、毛玻璃堆砌、发光、彩色图标、左侧彩色竖条的提示框、悬停上浮、emoji 当图标、卡片套卡片。
- 一屏只有一个主按钮。一组同类数据放进一张卡里用细线分隔，不拆成许多小卡。

## 3. Token

只用名字，不写数值。颜色不许出现 `#hex`、`rgb()`，也不许用 `blue-600` 这类色板；字号、间距、圆角不许写 `text-[13px]`、`p-[7px]` 这类任意值。缺 token 时先加到 `index.css` 并写进本节。

| 类别 | 可用值 |
|---|---|
| 表面 | `canvas` 页面底色，`card` 卡片，`fill` / `fill-hover` 控件底色 |
| 文字 | `ink` 正文，`dim` 次要，`link` 链接 |
| 强调与状态 | `accent` / `accent-hover`，`good`、`warn`、`bad` |
| 线 | `line` |
| 字号 | `text-xs` 12 说明，`text-sm` 14 正文与控件，`text-base` 16 空状态标题，`text-xl` 20 标题，`text-3xl` 30 关键数字 |
| 字重 | 400 正文，`font-medium` 控件，`font-semibold` 标题与数字 |
| 间距 | Tailwind 的 4 px 刻度：组内 2/3/4，卡片内边距 4（窄）/ 5（宽），区块之间 10 |
| 圆角 | `rounded-lg` 控件，`rounded-xl` 泳道里的卡，`rounded-2xl` 大卡片与泳道，`rounded-full` 徽章 |
| 时长 | `--nt-dur-fast` 120 ms、`--nt-dur-base` 180 ms、`--nt-dur-slow` 240 ms，曲线 `--nt-ease-out`；Motion 用 `ui/motion.ts` 里的同一组值 |

字体用系统字体栈（`--font-sans`）。数字一律 `tabular-nums`。深色模式靠同名 token 自动切换，两种都要看。

## 4. 固定高度，不跳动

- 按钮、列表行、卡片、表头、进度条都有固定高度（`h-9`、`h-12`、`h-44` …）。图片和媒体用 `aspect-ratio` 或定高。
- 可能没有的内容也占位：第二行文字、进度条、元信息行缺失时留空，不收起。
- **同一排等高**：并排的卡片、泳道顶边和底边对齐，空的也一样；内容多时在自己内部滚动。
- 骨架和真实内容共用同一组尺寸类名（同一个常量），不各写一份。列表行数未知时，记住上次的行数（见 `QuotaView.tsx` 的 `lastRows`）。
- 目标 CLS ≈ 0，页面自身不得产生位移。

看板的具体规格：四列等高（含空列）；卡片统一 `h-44`；标题固定两行、超出省略；说明固定两行；进度条和元信息行始终占位；列头 `h-12`，数量徽章对齐。

进行中的卡片，说明的第一行是当前进展，第二行是「最后更新 x 分钟前」和工具、文件计数；超过 5 分钟没有动静时，这一行用 `warn` 并加图标。进度条按已完成的子步骤推进，元信息行右侧写「2/5 步」。

## 5. 不许莫名换行

- 标题、按钮、标签、徽章、数字：单行，`truncate` 或 `whitespace-nowrap`，被截断的加 `title`。
- 允许多行的正文用 `line-clamp-n` 限行，加 `text-pretty`。
- 弹性和网格子项加 `min-w-0`，单列网格写明 `grid-cols-1`，否则长内容会撑破容器。
- 长英文、URL、长数字用 `[overflow-wrap:anywhere]`。图标、徽章、时间加 `shrink-0`。
- 用真实的难例检查：很长的英文名、中英混排、7 位以上数字、德语和法语文案。
- 逐个断点看：390、900、1100、1440 px。页面主体用容器查询（`@3xl:`）；小于某断点写 `@max-3xl:`（`max-@3xl:` 不生效）。

## 6. 加载、空、错误

- 每个异步页面都有三态，且都经过设计：骨架、`Empty` 空状态（说明 + 下一步按钮）、`Empty` 错误状态（原因 + 重试）。
- 骨架用 shimmer，已知的标题直接显示真字，只给未知内容放灰条。
- 状态切换包在 `Crossfade` 里：骨架与内容原地交叉淡化，不闪白、不留空白帧。
- 刷新已有数据时保留旧内容，不退回骨架。进度条的变化要平滑过渡。
- 动画只用 token 里的时长和曲线，并遵守系统的「减弱动态效果」。

## 7. 可访问性

焦点可见（`focus-visible:ring-2 ring-accent`），图标按钮有 `aria-label`，正文对比度 ≥ 4.5:1，颜色不是唯一的信息来源。界面文字走 `t("key")`，六种语言都补上。

## 8. 验收

每次页面改动，汇报里附：

- [ ] 改造前后截图：桌面 1440 和手机 390
- [ ] 加载、空、错误三态截图
- [ ] CLS 数值：接口延迟约 800 ms 时测，在页面脚本之前注入下面这段，结束后读 `window.__cls`
- [ ] 390 px 宽时没有元素超出屏幕
- [ ] `pnpm typecheck`、`pnpm lint`、`pnpm test` 通过

```js
window.__cls = 0;
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
}).observe({ type: "layout-shift", buffered: true });
```

`apps/web/test/design.test.ts` 会检查 token 规则。改造完一个文件，就把它加进那里的清单。

## 9. 后续规则

Carlos 后续的要求按下面的格式往下加，并同步修改前面受影响的小节。

<!-- - **YYYY-MM-DD 规则名**：要求。适用范围。 -->
- **2026-12-29 初版**：第 1–8 节。
- **2026-12-29 进度可见**：进行中的任务要看得出现在到哪一步、多久没动静。看板与任务详情。见第 4 节。
