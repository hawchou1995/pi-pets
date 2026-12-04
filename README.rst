Pi Pets · 宠物伙伴
==================

一只住在桌面上的任务搭档。开工时动起来，换步骤时说一句；本轮结束时，用任务名和实际结果报信。默认宠物 Moss 是插件自带的原创小兽，不联网也能用。

安装与使用
----------

1. 在 `GitHub Releases <https://github.com/hawchou1995/pi-pets/releases>`_ 下载 ``.piplug``，在 Pi Desktop 的设置 → 插件中从文件安装。目标宿主为 ``0.25.0-beta.1`` 或更新版本。开发时可加载本仓的 ``package/`` 目录。
2. 拖动宠物本体或顶部把手可以移动浮窗。点击宠物下方的名字打开宠物册；关掉浮窗后，用命令面板的 ``Pi Pets`` 重新打开。
3. **代码导入**：选 Petdex 输入 ``boba``，或选 Codex Pets 输入 ``ikkun``。也可粘贴详情链接或 ``npx codex-pet-installer add ikkun``；命令只用来识别来源与宠物，不会被执行。
4. **ZIP 导入**：在宠物册选择文件，不必解压。包中应有一个 ``pet.json`` 和它引用的 PNG/WebP 图集，允许有外层目录。ZIP 最大 8 MiB，图集最大 4 MiB；支持 8×9 和 8×11 的 192×208 帧。成功后立即切换，损坏包不会替换当前宠物。
5. 在宠物册下拉框中切宠，或关闭「显示任务气泡」。这两项选择会在重启后保留。若本机也启用了早期的 ``local.pet-companion``，可停用旧插件以避免两个浮窗；新版不会修改旧宠物目录。

任务播报
--------

开始、主要步骤、等待、完成、失败和中止使用短提示；同类步骤连续发生时合并。只展示能关联到同一会话、同一回合的结果。缺少确定的结果时只说「本轮已结束」，不把回合结束当作整个目标成功。分享屏幕时可以关闭气泡。

隐私与许可
----------

宠物只在你主动导入时访问清单允许的宠物站点。任务内容不发送给这些网站，不请求工作区读写或命令执行权限。宠物库在插件自己的数据目录中；卸载前请自行保留需要的原始 ZIP。源码与 Moss 按 MIT 提供；导入宠物的著作权和许可仍属于原作者，不包含在本项目授权中。

开发与验证
----------

运行时无 npm 依赖。在仓库根目录执行：

.. code-block:: powershell

   node --test tests/*.test.cjs
   $env:PI_PETS_LIVE_IMPORT='1'
   node --test tests/live-import.cjs
   python -m pip install playwright
   python -m playwright install chromium
   python tests/widget_ui.py

运行 Pi Desktop 的 ``PluginCheck`` 和 ``PluginPack``，目标目录均为 ``package``。不要用普通压缩工具代替官方打包器。仓库发布到 GitHub；安装包不代表已经在插件市场上架。
