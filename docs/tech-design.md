# Codex 技能管理器技术设计

## 路线

采用 Node.js 24 及本地 stdio MCP。主入口是 Codex 左侧栏的全局 MCP App，直接加载完整管理页面。管理操作通过 MCP Apps 消息桥交给本地服务，凭随机会话凭证绑定项目范围。左侧栏入口无聊天参数时，由用户在面板中选项目。保留监听回环地址的浏览器入口以兼容其他宿主。局部依赖随交付包附带。

备选方案是继续使用回环浏览器入口或分发独立 Electron 应用。浏览器入口适合兼容无法渲染 MCP App 的宿主。左侧栏方案与现有 Codex 工作流衔接，渲染和原生项目选择以 Windows 桌面端实测为准。

## 安装、调用和版本

- 个人安装目录优先使用 CODEX_HOME/skills（本机 Windows App Server 已验证），兼容列出用户 .agents/skills。项目安装使用所选工作区或 Git 根目录的 .agents/skills。按实际 SKILL.md 路径区分同名条目。
- GitHub 以源目录及提交追踪。SkillHub 用发布者命名空间和明确版本。文件夹来源按文件内容指纹识别变化。新版先暂存和验证，保留当前调用方式，可恢复被替换内容。
- 调用策略写入 agents/openai.yaml 的 policy.allow_implicit_invocation。禁用写入 CODEX_HOME/config.toml 的 skills.config 路径条目。尽量保留无关 YAML、TOML 字段和注释。
- 回环界面使用随机会话凭证、来源校验和隔离的项目上下文。预览内容来自只读探测，安装写入固定 Skill 目录。解包拒绝逃逸路径和符号链接，复制和归档内容不执行。
- 本地注册使用 repo-local marketplace。自测使用隔离的 CODEX_HOME 和测试项目，避免测试安装影响个人 Skill。

## 界面实现

- 保留原生 HTML、CSS、JavaScript 和现有 MCP、回环两条通信路径，共用一套界面资源。用 HTML dialog 实现安装抽屉和弹窗，保留键盘焦点管理。
- 浅色和深色共用颜色变量。独立浏览器由 prefers-color-scheme 匹配系统偏好。嵌入视图优先读取 MCP Apps 宿主主题和变更通知，未提供主题时使用系统偏好。
- 列表、范围计数和预览均使用真实响应。已检查出更新的 Skill 才显示可更新标记。
- 列表和宫格共用语义化技能集合。按容器宽度让宫格自动排列，视觉上截断摘要，详情在原生对话框显示。搜索和范围筛选复用已挂载的卡片。视图偏好保存在可用的浏览器本地存储中。
