# 宠物浮窗：客户端右键菜单、单击与拖动、操作条与指针跳跃

## 背景

0.3.1 把 `#figure` 和宠物册 `header` 设为 `-webkit-app-region: drag`。在 Windows 上，原生拖拽区会把右键交给系统窗框，弹出宿主窗口的系统菜单；指针操作和窗口焦点也容易互相抢占。0.3.2 移除了这两块拖拽区，但窗口只能靠右侧窄轨拖动。本版让宠物本身成为可点击、可拖动的控件：`#figure` 是真正的按钮，鼠标拖动通过标准 `window.moveTo` 移动窗口；宿主 preload 会按 `button`/`data-pi-plugin-no-drag` 等排除后在其余区域补上原生拖动段，因此 `#figure`/`#bar`/`#menu`/`#book` 都显式标注该属性，窄 rail 继续作原生兜底。

## 交互

- **右键菜单**：在宠物或操作条上右键时先 `preventDefault()` 再 `stopPropagation()`（宿主 preload 在 window 冒泡阶段监听 `contextmenu` 且不看 `defaultPrevented`），然后显示浮窗内的两项菜单「设置」「隐藏」。选择「设置」打开宠物册；「隐藏」调用宿主的 `window.pluginBridge.invoke('ui.closePanel')`（宿主已确认它转到 `api.ui.closePanel`），同一时刻只发起一次，调用失败时浮窗保持打开并只在本地提示，不外抛错误。`Escape`、点击浮窗内其他位置、切走焦点或窗口失焦都会关闭菜单。菜单贴边时按浮窗尺寸收敛，不越界；打开后焦点落在第一项，`↑`/`↓`/`Home`/`End` 可切换，键盘 `Shift+F10` 与菜单键等同于右键。宠物册内的右键同样被拦截：不弹宿主系统菜单，也不弹宠物菜单。
- **单击与拖动**：`#figure` 是真正的 `button`，保留 ID、正常布局与动画，`aria-label` 随界面语言，带 `aria-controls="book"`，`aria-expanded` 与宠物册开合同步。键盘或辅助功能激活（`click` 且 `detail === 0`）打开宠物册。鼠标左键的单一主指针在 `pointerdown` 记录指针 `screenX/Y` 与 `window.screenX/Y` 并 `setPointerCapture`：位移小于 6 CSS px 且仍在按钮内松开才算点击；达到 6 px，或 `pointercancel`/`lostpointercapture`/窗口失焦/手势中途打开菜单或宠物册，都不会打开宠物册。过阈值后手势锁定到松手，拖动调用标准 `window.moveTo(round(初始窗口 X + 指针位移), round(初始窗口 Y + 指针位移))`；拖出按钮再移回原点仍不算点击，右键不驱动拖动。跑步帧继续由既有的 `screenX/Y` 采样驱动，拖动不改任务状态。
- **操作条**：宠物下方居中一条约 24×5 px 的纯白短条。鼠标停在宠物或短条（同一连续区域）时，短条展开为白色圆角胶囊，左侧为铅笔、右侧为隐藏按钮。没有「⋯」、状态名或省略号条。按钮文案随界面语言本地化。短条只在 `:hover` 或 `:has(:focus-visible)` 时展开，因此指针交互后把焦点交回宠物不会留下常驻的白色胶囊。
- **铅笔**：宿主尚无公开的「新建聊天」接口，因此铅笔只在本地显示一句提示「请在 Pi Desktop 主界面点击『新建聊天』」，不发送任何聊天请求，也不打开宠物册。
- **指针跳跃**：指针进入宠物（含操作条）时播放一次真正的弹跳，使用导入图集的跳跃行（第 4 行，5 帧），不使用挥手行。待机时只要指针不离开就继续跳；指针离开立即回到原姿态。任务进行中只跳一次，随后恢复真实状态动画，不改 `data-state`、不覆盖任务气泡，也不加爱心或好感度。`prefers-reduced-motion: reduce` 下完全不跳。
- **宠物卡片**：宠物册用卡片网格 `#petGrid` 取代旧的 `#pets` 下拉框。每张卡是 `button[data-pet-id]`，显示名称，以及该宠物自带的简介；没有简介时显示来源（Petdex / Codex Pets / 内置），不加载任何网络缩略图。当前宠物的卡片 `aria-pressed="true"`，其余为 `"false"`；点击卡片切换宠物并保持宠物册打开，选择不会收起面板。
- **体型**：`#petSize` 是 `range` 滑杆，`min=60`、`max=150`、默认 100，`#sizeValue` 以百分比回显当前值。`input` 事件即时改变 `#petDock` 与前景宠物的可见尺寸，宠物册是 inset 覆盖层，滑杆旁的前景预览同样按比例缩放；`change`（松手或键盘确认）调用宿主 `pet.size({ percent })` 持久化并返回 `true`，`input` 阶段不发请求。`#resetSize` 回到 100% 并按同样路径保存。`pet.state` 增加 `size` 与每只宠物的 `description`/`source`；刷新浮窗或重启后，尺寸与卡片内容都由 `pet.state` 恢复，渲染进程不保存这两项。
- **焦点**：不做任何 focus/blur 推断，窗口获得焦点或拖动窗口都不会打开宠物册；宠物册关闭后焦点回到宠物按钮 `#figure` 本身，`ui.closePanel` 失败时也回到 `#figure`。菜单打开时焦点在第一项，`↑`/`↓`/`Home`/`End` 在两项间移动，`Escape` 关闭并把焦点还给铅笔（菜单的触发控件），`Tab` 只关闭菜单、不抢焦点，焦点移出菜单才关闭，而没有 `relatedTarget` 的失焦（例如辅助技术主动 `blur`）保持菜单打开。

## 保留

默认宠物仍是 0.3.1 的 大肥鱼，内置 Moss、8 秒任务气泡、双站代码/ZIP 导入、切宠持久化均不变；拖动使用渲染进程标准 `window.moveTo`，不新增权限、不新增 RPC。与 0.3.2 相比只多一个宿主面板通道 `pet.size({ percent })`（返回 `true`），`pet.state` 增加 `size` 与每只宠物的 `description`/`source`；`pet.choose`/`pet.bubbles`/`pet.image` 的语义不变。

## 验收

浏览器验收覆盖：右键 `contextmenu` 默认行为被取消、事件不再冒泡到宿主处理器且只出现两项菜单、`Shift+F10`/菜单键等效、菜单的键盘与失焦关闭、宠物册内右键不弹宿主菜单也不弹宠物菜单、操作条悬停展开、隐藏按钮与 `ui.closePanel` 失败时保持打开且只在本地提示、重复点击隐藏不会重复发起、铅笔提示且不发请求（铅笔不再宣称是菜单按钮）、待机跳跃持续、任务中只跳一次且不多画一帧、任务回到待机而指针未离开时恢复循环跳、`prefers-reduced-motion` 下既不跳也不播放跑步帧（待机图集也停在第一帧）；拖动条单独位于宠物右侧、不压宠物/短条/铅笔/菜单，菜单与宠物册打开时隐藏，并带本地化 tooltip；宠物按钮的点击与拖动契约：键盘/辅助功能（`detail === 0`）与真实鼠标点击都能打开宠物册、6 CSS px 阈值与过阈值后锁定、拖出按钮后再移回原点不算点击、右键不驱动拖动、`setPointerCapture` 后 `window.moveTo` 收到整数坐标、松手后没有迟发移动、拖动期间跑步帧与 `data-state`/气泡不变、关闭宠物册后焦点回到 `#figure` 且白色短条不常驻展开；窗口获得焦点（无指针）不打开宠物册，显式 `openRequest` 才打开；用 `Object.defineProperty` 注入的 `window.screenX`/`screenY` 桩配合 Playwright 时钟验证向右/向左跑步行、纯纵向移动保留上次水平方向、停下后回到任务姿态且 `data-state` 与气泡不变；同时保留 8 秒气泡过期和全部导入路径。

卡片与体型验收（`tests/widget_ui.py`）：`#pets` 下拉框不存在，`#petGrid` 下至少两张 `button[data-pet-id]`，卡片同时覆盖「自带简介」和「无简介只有来源」两种情形，激活卡片的 `aria-pressed` 为 `true`、其余为 `false`，点击卡片切换宠物并保持面板打开；宠物册打开后焦点落在 `#petSize`。`#petSize` 的 `type=range`、`min=60`、`max=150`、初始值与 `#sizeValue` 为 100%，`input` 后 `#petDock`、前景 `#figure` 与滑杆旁预览 `#sizePreview .petMedia` 的可见尺寸按同一比例变化且此时不调用 `pet.size`，`change` 后才调用并写入宿主状态，越界输入被夹到 150/60，`#resetSize` 回到 100% 并写回，刷新页面后滑杆、`#petDock`、`#figure` 与预览直接按 `pet.state.size` 复原；整页不产生任何 http(s) 请求（卡片只用文字与 `data:` URL 图集）。`tests/runtime_ui.py` 用未改动的插件宿主子进程与真实 Chromium 验证 `pet.state.size` 默认 100、`pet.size({percent:130})` 返回 `true`、界面随之缩放、并在子进程重启后仍为 130；卡片数量与 `pet.state.pets` 一致、每张卡带名称与 `aria-pressed`，`pet.state` 里没有 `description` 的宠物（官方 ZIP 不保证带简介）只要求卡片仍显示来源行，不编造简介断言。

边界与检查点：尺寸只走 `pet.size`，范围 60–150 的整数百分比，默认 100；`input` 阶段纯本地预览、不写宿主，`change`/重置才写，写入失败会回到上次被接受的值并只在本地提示。卡片文字全部用 `textContent` 落盘，来源只允许 `builtin`/`petdex`/`codex`/`zip`/`unknown` 五类，缩略图只从该宠物自己的图集裁切（`pet.image` 的 `data:` URL），宠物册关闭时不取图；页面不发任何 http(s) 请求。需要本机手动确认的仍是宿主侧行为：Windows 上的真实窗口移动与原生拖动段、真实重启后的窗口尺寸；用例覆盖的是渲染器契约与 IPC 往返，不代表宿主窗口尺寸已在真机验证。本文件不代表已验证。
