# Codex 技能管理器技术设计

## 路线

采用 Node.js 24 及本地 stdio MCP。插件工具打开只监听回环地址的网页，浏览器和 MCP 入口共享本地服务。用户可以通过 Codex 内置浏览器打开页面，也可使用普通浏览器。保留一个轻量 MCP App 打开入口，便于支持内嵌组件的宿主。局部依赖随交付包附带。

可选方案为独立 Electron 应用和完全内嵌的 MCP App。Electron 需要单独分发客户端。仅使用内嵌组件依赖 Codex 的渲染开关，兼容性实测后才能把它作为唯一入口。回环服务所需功能可由 Node 内置 HTTP 支持。

## 安装、调用和版本

- 个人安装目录优先使用 CODEX_HOME/skills（本机 Windows App Server 已验证），兼容列出用户 .agents/skills。项目安装使用所选工作区或 Git 根目录的 .agents/skills。按实际 SKILL.md 路径区分同名条目。
- GitHub 以源目录及提交追踪。SkillHub 用发布者命名空间和明确版本。文件夹来源按文件内容指纹识别变化。新版先暂存和验证，保留当前调用方式，可恢复被替换内容。
- 调用策略写入 agents/openai.yaml 的 policy.allow_implicit_invocation。禁用写入 CODEX_HOME/config.toml 的 skills.config 路径条目。尽量保留无关 YAML、TOML 字段和注释。
- 回环界面使用随机会话凭证、来源校验和隔离的项目上下文。预览内容来自只读探测，安装写入固定 Skill 目录。解包拒绝逃逸路径和符号链接，复制和归档内容不执行。
- 本地注册使用 repo-local marketplace。自测使用隔离的 CODEX_HOME 和测试项目，避免测试安装影响个人 Skill。
