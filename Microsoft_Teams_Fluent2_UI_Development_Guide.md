# Microsoft Teams / Fluent 2 中文 UI 开发指南

适用于已有 Web 生产力应用的界面重构。目标是让用户一眼找到当前任务、操作对象和下一步，在同一工作区内完成查看、编辑与提交。项目保留自己的名称、图标、业务术语和导航结构。

**实施约定**　保持原有功能和业务逻辑。色板里的十六进制值、栏宽和响应式断点属于设计建议，不能当作微软官方精确 token。使用 Fluent UI React v9 时，组件优先读取当前主题的语义 token，实际值以项目锁定的组件库版本和主题为准。[Fluent 2 设计 tokens][design-tokens]

## 1. 设计原则

| 原则 | 界面上的具体决定 |
| --- | --- |
| 内容优先 | 把页面标题、当前对象和最常用的操作放在同一视线范围内。以记录列表为例，标题旁保留已有的“新建”，单条记录的低频操作收进该行的“更多”。 |
| 用结构表达层次 | 导航、列表和正文各占连续区域，共用对齐线。优先用间距和底色分组，必要处加细线。菜单、弹窗等覆盖内容的表面才使用阴影。 |
| 把颜色留给有含义的地方 | 用中性色承载长时间阅读的内容，用少量蓝紫色指示当前位置或主操作。错误配文字，选中配指示条或勾选符号。 |
| 紧凑且可读 | 同类记录保持一致的列宽、基线与操作位置。中文长标题、换行说明和放大后的文字都能撑开容器。 |
| 保留产品身份 | 从现有模块选择布局区域。静态页面无需添加全局搜索，单模块工具无需添加频道或聊天入口。大面积渐变、玻璃拟态、发光和多层悬浮卡片会分散对内容的注意力。 |

微软设计团队在新版 Teams 中减少了聊天标题栏的按钮，并更有选择地使用品牌紫色。应用到现有产品时，先观察一个高频流程，决定哪些操作值得常驻、哪些适合按需显示。[Teams 改版设计回顾][teams-story]

## 2. 工作区布局与响应式

以下尺寸按 CSS 像素计，供独立 Web 应用制作第一版原型。可用宽度取决于容器、中文字段长度和用户缩放。嵌入 Teams 标签页时，沿用宿主已有的全局导航，只设计标签页内的业务区域。[Teams 应用设计基础][teams-basics] · [Teams 标签页设计][teams-tabs]

| 区域 | 桌面起始值 | 使用方式 |
| --- | --- | --- |
| 顶部工具栏 | 高约 48–56 px，可增高 | 放置已有的全局搜索或跨模块操作。仅搜索当前列表时，将搜索框放在列表标题附近，标签写清范围。 |
| 一级导航 | 宽 56–72 px | 对应既有模块。图标配可访问名称，当前模块保留选中指示；模块少时可直接使用文字导航。 |
| 二级侧栏 | 宽 240–300 px | 展示当前模块的目录、筛选或对象列表。可折叠。允许拖动调整宽度时，提供键盘可操作的替代方式。 |
| 主工作区 | 占剩余宽度 | 标题、局部操作、内容从上到下排列。宽表格只在表格容器内横向滚动；长表单可限制阅读宽度。 |
| 右侧详情 | 宽 320–400 px，按需展开 | 显示所选对象的详情或已有编辑流程。关闭后回到原列表项，保留筛选、选中项和滚动位置。 |

**按可用宽度收拢。** 以下断点是项目示例。若表格的关键字段或主操作先被挤压，就提前收拢次要区域。

| 可用宽度 | 区域安排 | 完成同一任务的路径 |
| --- | --- | --- |
| ≥ 1200 px | 一级导航、二级栏、主区可并排；有余量再停靠详情。 | 从列表打开详情，仍可参照原记录。桌面长列表和详情可独立滚动。 |
| 768–1199 px | 优先收起详情，再按内容宽度折叠二级栏。 | 详情改为覆盖式抽屉；关闭回到触发项。“更多”承接受挤压的工具栏操作。 |
| < 768 px | 单栏显示当前任务，导航按需打开，详情使用整宽视图。 | 返回列表仍能继续原任务。主次操作按优先级换行或收纳，支持触摸和键盘。 |

实现多栏可用 CSS Grid，主列设为 `minmax(0, 1fr)`。需要独立滚动的子项给出可收缩的尺寸和明确的滚动区域。单栏优先采用一个页面滚动区，检查粘性工具栏、屏幕键盘与底部操作区是否遮住当前字段。

## 3. 参考色板与设计 tokens

下表提取了原始提示词中的全部七个色值，用于沟通浅色稿的视觉意图。右列是按用途选择的 v9 token，**两列不构成数值等式**。例如，主按钮背景用 `colorBrandBackground`，链接文字用 `colorBrandForegroundLink`，两者会随主题分别取值。[Teams 配色指南][teams-color] · [Fluent 2 色彩体系][color] · [v9 token 定义][token-code]

| 角色 | 原提示词浅色参考 | v9 实现时可选的 token |
| --- | --- | --- |
| 正文画布、编辑区 | `#FFFFFF` | `colorNeutralBackground1` |
| 辅助表面、侧栏 | `#F5F5F5` | `colorNeutralBackground2` |
| 与侧栏相邻的中性表面 | `#F0F0F0` | `colorNeutralBackground3` |
| 品牌强调、主要操作 | `#6264A7` | 主按钮背景 `colorBrandBackground`，其上文字 `colorNeutralForegroundOnBrand` |
| 主文字 | `#242424` | `colorNeutralForeground1` |
| 辅助文字 | `#616161` | `colorNeutralForeground2` |
| 装饰性分隔线 | `#E0E0E0` | `colorNeutralStroke2` |

**配色要按组合验收。** 按 WCAG 相对亮度公式计算，示例蓝紫色配纯白文字的对比度约为 5.38∶1。浅灰分隔线与纯白仅约 1.32∶1，适合装饰性分区；需要靠边界识别的输入框应使用组件默认边框或 `colorNeutralStrokeAccessible` 并实测。悬停、按下和深色主题也要测量各自实际渲染的前景与背景。[WCAG 2.2 对比度][contrast] · [非文本对比度][non-text]

**主题与层级。** 全局 token 储存基础值，语义 token 描述用途。组件使用语义 token，主题负责解析具体值。深色模式切换整套主题，并复查输入区、占位文字、菜单、选中行和分隔线；高对比模式保留边框、焦点环和状态文字。成功、警告和错误分别使用对应状态 token，并配“已保存”“需要确认”“保存失败”等明确文案。[Fluent 2 设计 tokens][design-tokens]

## 4. 字体、间距与形状

微软公布的 Web 字阶可以直接作为中文工作区的排版起点。原提示词还给出了用于紧凑原型的范围。下表将两者并列，数值均为 CSS px。[Fluent 2 字阶][type]

| 用途 | 官方 Web 字阶（字号 / 行高） | 项目用法 |
| --- | --- | --- |
| 正文、表格、表单 | Body 1 · 14 / 20，Regular | 中文正文优先取 14。原稿建议 13–14；密集行缩到 13 时，用真实的长名称和数字检查辨识度。 |
| 时间、计数、辅助说明 | Caption 1 · 12 / 16，Regular | 原稿建议 11–12；默认取 12。错误原因或完成任务所需的说明使用正文字阶。 |
| 分区与页面标题 | Subtitle 2 · 16 / 22、Subtitle 1 · 20 / 26，均为 Semibold | 分区标题取 16，工作区标题取 20。一个操作区内保持稳定的标题层级。 |

独立页面的字体栈可用 `"Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif`。使用 v9 时先沿用主题的 `fontFamilyBase` 和 `typographyStyles`，按目标平台验证中文回退。长段文字和多行标签使用可增长的行高与容器。[Fluent 2 字体与平台回退][type]

| 设计项 | 建议用法 | v9 示例 |
| --- | --- | --- |
| 间距 | 以 4 px 为基数。图标与文字间 4–8，字段内 8–12，容器内 16，区块间 24–32。Fluent 也保留 2、6、10 px 等光学校正值。 | `spacingHorizontalS`、`spacingHorizontalM`、`spacingVerticalL` |
| 圆角 | 常规矩形从 4 px 起，大组件或浮层参考 8–12 px。优先保留组件自带圆角，贴合窗口边缘的面板可用直角。 | `borderRadiusMedium`、`borderRadiusXLarge` |
| 边框与阴影 | 静态分区优先用留白或 1 px 细线。菜单、抽屉、对话框沿用组件的浮层阴影，避免每行、每个分组都投影。 | `strokeWidthThin`、`colorNeutralStroke2`、`shadow8` |
| 图标 | 同一操作使用同一图形和光学尺寸，常用 16 或 20 px。导航默认可用 Regular，当前项可配 Filled 或指示条。图标按钮提供可访问名称。 | `@fluentui/react-icons` |

布局、形状和图标的官方示例分别见 [Fluent 2 布局][layout]、[Fluent 2 形状][shapes] 与 [Fluent System Icons][icons]。

## 5. 组件与交互状态

| 组件 | v9 选型 | 落地要点 |
| --- | --- | --- |
| 命令与按钮 | `Button`、`Toolbar` | 在一个任务区突出一个主要动作。提交按钮显式设 `type="submit"`，表单内的取消、展开等操作设 `type="button"`。保留原有防重复提交规则。 |
| 字段与选择 | `Field`、`Input`、`Dropdown`、`Combobox` | 标签持续可见；选项较长且已有检索需求时使用组合框。错误说明紧邻字段，可由读屏读取修正方式。 |
| 导航与标签页 | 路由链接、`TabList`、`Tab`、`Tree` | 跨页导航用链接，同页视图切换用标签页，有父子关系才用树。键盘焦点和当前页面/已选标签要能分别识别。 |
| 列表与表格 | `Table`、`DataGrid` | 只读数据优先普通表格。需要网格键盘导航或行选择时考虑 DataGrid；排序、分页和选择沿用现有状态和数据源。 |
| 浮层与提示 | `Menu`、`Tooltip`、`Dialog`、`Drawer` | 行级命令放上下文菜单，键盘也能从“更多”进入。Tooltip 补充短说明；必要说明常显。模态弹窗有标题、明确动作和关闭后的焦点去向。 |

| 状态 | 用户应能辨认的反馈 | 开发检查 |
| --- | --- | --- |
| 默认 / 悬停 | 默认有清晰名称；鼠标经过时表面轻微变化。 | 图标与低频命令也有键盘、触屏入口。 |
| 按下 / 选中 | 按下反馈在释放后结束；所选记录、导航或标签持续显示指示。 | 自定义按钮可用 `colorBrandBackgroundPressed`；路由链接用 `aria-current="page"`，标签页沿用组件选择语义。 |
| 键盘焦点 | 焦点环清晰可见，即使当前项已经选中仍能辨认。 | 保留组件默认焦点样式；检查溢出裁剪、粘性栏和浮层遮挡。 |
| 禁用 / 只读 | 禁用操作不可触发；只读字段仍可阅读和复制。 | 沿用既有权限和可编辑条件，必要时在附近说明如何满足条件。 |
| 加载 / 空 / 失败 | 加载显示进度或占位；无数据和筛选无结果给出不同说明；错误指出可采取的下一步。 | 沿用实际请求状态；读屏可获知结果，失败后保留输入，只有原流程允许重试时才给重试入口。 |

过渡用于解释菜单展开、抽屉移入等变化。采用组件内置时长和曲线；自定义动效响应 `prefers-reduced-motion: reduce`，缩减非必要的移动，同时保留状态反馈。[Fluent UI React v9 组件与交互示例][storybook]

## 6. Fluent UI React v9 实现建议

在现有 React 项目中使用项目原本的包管理器。以下为 npm 示例，显式选择 v9 主版本，项目通过锁文件固定实际依赖版本。[Fluent UI React 开发入门][develop]

```sh
npm install @fluentui/react-components@9 @fluentui/react-icons
```

将主题接在应用已有的主题状态上，让现有页面继续作为子组件渲染。示例中的 `mode` 是应用内部约定的三种取值；接入 Teams 宿主时，在边界处将宿主的主题值映射到它们。[v9 主题与公开导出][v9-code]

```tsx
import type { ReactNode } from "react";
import {
  FluentProvider, makeStyles, tokens,
  teamsLightTheme, teamsDarkTheme, teamsHighContrastTheme,
} from "@fluentui/react-components";

const themes = {
  light: teamsLightTheme,
  dark: teamsDarkTheme,
  contrast: teamsHighContrastTheme,
};

const useStyles = makeStyles({
  surface: {
    color: tokens.colorNeutralForeground1,
    backgroundColor: tokens.colorNeutralBackground1,
    fontFamily: tokens.fontFamilyBase,
  },
});

export function WorkspaceTheme({
  mode, children,
}: {
  mode: keyof typeof themes;
  children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <FluentProvider theme={themes[mode]} className={styles.surface}>
      {children}
    </FluentProvider>
  );
}
```

**迁移一条真实业务路径。** 以已有编辑表单为例，保留 `form.onSubmit`、字段 `name`、受控值、校验与权限判定。将提交控件换为 `<Button type="submit" appearance="primary" disabled={submitDisabled}>保存</Button>`，其中 `submitDisabled` 取自原逻辑。按 Enter 和点击按钮都应只触发一次原提交。接入 v9 输入框时，把 `onChange` 的 `data.value` 交给原字段更新逻辑，保留失焦校验和错误关联。

**主题切换也走原路径。** 独立应用沿用现有偏好设置。Teams 标签页从宿主读取初始主题并订阅更改，将默认、深色与高对比映射到相应主题。检查通过 Portal 挂载的菜单、对话框和提示层，确认它们与当前工作区同主题。[Teams 标签页主题上下文][host-theme]

**按页面逐步替换。** 先给现有路由树加 Provider，再迁移一个“列表 → 详情 → 编辑 → 返回”流程。复用现有表单模型、请求与返回路径；接口参数、排序规则、权限、缓存更新与埋点由原代码负责。用同一组数据对比操作结果后，再推广到其他页面。

## 7. 响应式与无障碍验收

以 WCAG 2.2 AA 的相关成功准则作验收基线。以下用例适合合并前手测，仍需结合页面内容验证其他适用条款。[WCAG 2.2][wcag]

- [ ] **阅读与对比度**　用实际主题测正文、辅助文字、占位文字、链接和错误信息。普通文字达到 4.5∶1，大号文字达到 3∶1；用于识别控件及其状态的必要视觉线索与相邻颜色达到 3∶1。颜色之外还有文字、轮廓或图形提示。[文字对比度][contrast] · [非文本对比度][non-text]
- [ ] **缩放与回流**　放大文字至 200%，核对字段与按钮文案。以 320 CSS px 宽检查重排，普通内容只需纵向滚动；确需二维布局的数据表可在自身容器滚动，页面其余区域保持可用。[文字缩放][resize] · [回流][reflow]
- [ ] **键盘与焦点**　用 Tab / Shift+Tab 到达导航、筛选、主操作与“更多”。按组件规则用方向键选择、Enter 或空格激活；关闭菜单或模态对话框后焦点回到触发处或合理的后继项。焦点始终可见，且不会被作者添加的内容完全遮住。[焦点可见][focus] · [焦点不被遮挡][focus-clear]
- [ ] **触控与指针**　检查相邻的小图标按钮。以 24 × 24 CSS px 为 AA 最小目标尺寸，或满足间距等规定例外；主要触控操作可按项目需要做至 44 × 44 CSS px。[目标尺寸][target-size]
- [ ] **读屏与主题**　用读屏软件走一遍编辑流程，确认按钮名称、表头、当前选项、错误与保存结果可感知。切换浅色、深色和高对比主题，并在系统强制颜色模式下单独复测焦点、选中项和边界。
- [ ] **布局与视觉**　用长中文名称、多行错误提示和大量记录试排。桌面能辨认当前位置和主操作；窄屏能打开详情、提交和返回；系统减少动态效果时仍能辨认状态。
- [ ] **业务回归**　用相同角色和记录复测编辑成功、校验失败、网络失败和无权限路径。核对请求次数、参数、结果、原有路由、筛选与返回位置。切换主题或宽度时，未提交输入继续保留。

## 8. 原始可复用 UI 提示词

以下逐字保留引用对话中的提示词，可整段复制。用于已有项目时，原文中的色值按第 3 节作为视觉参考，开发与评审使用同一份验收清单。

> 采用 Microsoft Teams 新版桌面客户端的 UI/UX 设计风格，以 Microsoft Fluent 2 Design System 为核心设计语言，打造现代、专业、克制、高效的企业级生产力应用界面。整体强调功能主义、内容优先、清晰的信息层级和较高的空间利用率，避免过度装饰。使用低饱和度的中性色彩体系，以白色（#FFFFFF）、浅灰色（#F5F5F5）、中性灰（#F0F0F0）构建界面的不同空间层次，以 Teams 风格的蓝紫色（#6264A7）作为品牌强调色，主要用于交互按钮、选中状态、活动指示器和关键操作，正文使用深灰色（#242424），辅助文字使用中灰色（#616161），分割线使用浅灰色（#E0E0E0）。采用桌面应用式的模块化多栏布局，根据业务需求设置窄型一级导航栏、可折叠和调整宽度的二级功能侧边栏、顶部全局搜索与工具栏、主要内容工作区以及可选的右侧详情面板，各区域支持独立滚动，并通过细微背景色差和 1px 边框进行空间分隔，而不是使用大量独立悬浮卡片。字体优先使用 Segoe UI Variable、Segoe UI，中文使用 Microsoft YaHei UI 等系统无衬线字体，正文控制在 13–14px，辅助文字为 11–12px，模块标题为 16–20px，使用 Regular、Medium 和 Semibold 字重建立清晰的信息层级。采用基于 4px 的间距系统，普通控件使用 4px 圆角，较大组件使用 8px 圆角，弹出面板使用 8–12px 圆角；整体保持紧凑、规整的几何结构。图标统一使用 Fluent UI System Icons，默认采用简洁的线性图标，选中状态采用填充图标或品牌色指示器。按钮、输入框、下拉菜单、标签页、树状导航、数据表格、工具提示、上下文菜单和对话框均遵循统一的 Fluent 2 组件规范。使用轻微的悬停背景变化、明确的选中状态、清晰的键盘焦点和自然流畅的短时过渡动画提供交互反馈，阴影仅用于浮层、弹窗和必要的空间层级。支持浅色模式、深色模式、响应式布局、键盘导航及 WCAG 无障碍规范，通过语义化 Design Tokens 统一管理颜色、字体、间距、圆角、边框和交互状态。禁止使用大面积渐变、霓虹发光、过度玻璃拟态、夸张圆角、厚重阴影、无意义的留白、超大标题、过度卡片化以及营销落地页式设计。最终界面应呈现出成熟、稳定、原生桌面软件般的视觉质感，类似 Microsoft Teams、Microsoft Outlook 和 Windows 11 生产力应用的统一设计体验，而不是常见的 AI 生成 SaaS 模板。只借鉴其设计语言，不机械复制 Teams 的业务功能，并保持项目原有功能和业务逻辑不变。

## 9. 官方参考资料

| 查阅目的 | 官方资料 |
| --- | --- |
| 理解 Teams 改版的取舍 | [Microsoft Design · Designing the new era of Teams][teams-story] |
| 查 Teams 网格、字体、颜色与宿主布局 | [Teams 设计基础][teams-basics] · [Teams 配色][teams-color] · [Teams 标签页设计][teams-tabs] · [宿主主题上下文][host-theme] |
| 查 Fluent 2 设计规范 | [Fluent 2 设计体系][fluent] · [设计 tokens][design-tokens] · [色彩][color] · [字阶][type] · [布局与间距][layout] · [形状][shapes] |
| 按组件、图标或接口核对实现 | [React v9 组件文档][storybook] · [React 开发入门][develop] · [公开导出][v9-code] · [token 定义][token-code] · [Fluent System Icons][icons] |
| 核对无障碍验收条款和例外 | [W3C · Web Content Accessibility Guidelines 2.2][wcag] |

[teams-story]: https://microsoft.design/articles/designing-the-new-era-of-teams/
[teams-basics]: https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/design/design-teams-app-fundamentals
[teams-color]: https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/design/design-teams-app-color
[teams-tabs]: https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/design/tabs
[host-theme]: https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/access-teams-context#handle-theme-change
[fluent]: https://fluent2.microsoft.design/
[design-tokens]: https://fluent2.microsoft.design/design-tokens
[color]: https://fluent2.microsoft.design/color
[type]: https://fluent2.microsoft.design/typography
[layout]: https://fluent2.microsoft.design/layout
[shapes]: https://fluent2.microsoft.design/shapes
[storybook]: https://react.fluentui.dev/
[develop]: https://fluent2.microsoft.design/get-started/develop
[v9-code]: https://github.com/microsoft/fluentui/blob/master/packages/react-components/react-components/src/index.ts
[token-code]: https://github.com/microsoft/fluentui/blob/master/packages/tokens/src/tokens.ts
[icons]: https://github.com/microsoft/fluentui-system-icons
[wcag]: https://www.w3.org/TR/WCAG22/
[contrast]: https://www.w3.org/TR/WCAG22/#contrast-minimum
[non-text]: https://www.w3.org/TR/WCAG22/#non-text-contrast
[resize]: https://www.w3.org/TR/WCAG22/#resize-text
[reflow]: https://www.w3.org/TR/WCAG22/#reflow
[focus]: https://www.w3.org/TR/WCAG22/#focus-visible
[focus-clear]: https://www.w3.org/TR/WCAG22/#focus-not-obscured-minimum
[target-size]: https://www.w3.org/TR/WCAG22/#target-size-minimum
