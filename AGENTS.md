# AGENTS.md

> 本文件是 AI 编程代理的项目值班手册。进入本项目开启新会话时，先读取本文件并遵守以下规则。
> 保持精简：高频规则放在这里，细节按需引用其他文档。

## 交付规则（必须遵守）

1. **每完成一个可验证的功能或修复后必须创建 Git commit**，保留可追踪的版本快照，便于随时回退。
2. **每次改动后必须编写或更新相关测试**，并在交付前确保所有测试与验收全部通过。
3. **所有 Git commit 信息统一使用简体中文**（初始化时确认，如需变更请同步修改本文件）。
4. **不提交密钥与敏感数据**：不要提交 `.env`、密钥、客户数据；配置示例写入 `.env.example`。
5. **交接记录只用项目相对路径或通用说明**：在已有会话中用 `node scripts/update-handoff.mjs <摘要文件>` 更新记录。新会话仅按项目目录生成时省略摘要文件。公开推送前检查待公开的历史提交，沿用已清理本机路径的发布副本。
6. **插件按官方规范打包**。后续按 [OpenAI 插件打包指南](https://developers.openai.com/plugins/build/plugins) 和 [Agent Plugins 规范](https://agent-plugins.org/) 维护。上传 ZIP 根目录只放一个插件，含 `plugin.json`、`mcp.json` 和所需文件。市场、安装脚本和项目文档仅放入 Windows 安装包。使用 `scripts/package.ps1` 同时生成两种包，禁止直接压缩工作目录。调整依赖后重新构建并提交运行库和第三方许可，确保干净的 Git 检出可直接启动。更新规范版本时同步官方 Schema 和校验测试。

## 项目信息

- 项目名称：Codex 技能管理器
- 技术栈：Node.js 24、原生浏览器界面、本地 MCP
- 运行命令：`node skills-manager/server/main.mjs --standalone <项目目录>`
- 测试命令：`node --test "tests/*.test.mjs" scripts/package.test.mjs`，开发依赖安装步骤见 README。
- 目录说明：
  - `docs/`：产品设计文档（product-design.md）与技术方案文档（tech-design.md）
  - 其他目录：（按需补充）

## 边界约定

- 不擅自扩大需求范围；"暂时不做"的功能清单见 `docs/product-design.md`。
- 遇到规格不明确的情况：先提问或停下，不要猜测后直接实现。
- 涉及密钥、客户数据或隐私信息时先询问，不要写入代码、日志或提交。
- 重大架构调整前，先给出方案并等待确认。
