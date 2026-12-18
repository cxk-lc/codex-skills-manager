# Codex 技能管理器

在 Windows 的中文面板中安装 GitHub、SkillHub 和本地文件夹里的 Skill。可选个人或当前项目范围，按 Skill 设置允许自动调用、仅手动调用和禁用，并查看和更新版本。

## 安装到 Windows Codex

从 v0.8.0 起，可以选择以下任一方式。使用同一份安装即可。三种方式都包含插件运行依赖，使用时需要 Windows、Codex 桌面版和 Node.js 24.5 或更高版本。插件会查找 PATH 中的 Node 和 Codex 自带运行时，也可将 `SKILLS_MANAGER_NODE` 设为 `node.exe` 的绝对路径。预览 GitHub 仓库还需要 PATH 中的 Git。

### 方式一 · 从 GitHub 添加插件市场

1. 在 Codex 的「插件」页面，点击右上角「添加」→「添加插件市场」。
2. 在「来源」中粘贴 `https://github.com/cxk-lc/codex-skills-manager`。Git 引用和稀疏路径留空，点击「添加插件市场」。
3. 在插件来源中选择「Codex 技能管理器」（`createinstaller-local`），找到「Codex 技能管理器」并点击安装。

从本地安装切换到 GitHub 时，两个来源使用同一个市场名。若遇到同名来源冲突，先按下文的「卸载旧版并清理市场登记」移除原登记，再添加 GitHub 地址。

### 方式二 · 上传单插件 ZIP

1. 在「插件」页面点击「添加」→「上传插件压缩包」。
2. 直接选择文件名含 `-Plugin-` 的插件上传包，例如 `Codex-Skills-Manager-Plugin-v0.9.0.zip`。保留 ZIP 原样上传。
3. 按客户端提示添加插件，确认本机已安装并启用。这个插件使用本地 MCP 服务，需要当前账号和工作区允许此类插件。

上传包的根目录直接包含 `plugin.json`、`mcp.json` 和插件运行文件。文件名含 `-Windows-` 的安装包、GitHub 自动生成的 Source code 压缩包用于其他安装方式。

### 方式三 · Windows 安装脚本或本地目录

1. 将 Windows 安装包（例如 `Codex-Skills-Manager-Windows-v0.9.0.zip`）解压到一个固定目录，确认该目录直接包含 `.agents`、`skills-manager` 和 `install.ps1`。
2. 在该目录打开 PowerShell，首次安装、升级或换目录重装都运行以下命令。安装脚本从 v0.7.2 起提供。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

安装完成后重新启动 Codex。若从旧版升级，脚本会在遇到同名来源冲突时核对旧市场，并将技能管理器的登记切换到新目录。

安装脚本优先使用 PATH 中能运行的 `codex.exe`，其次尝试 Windows Codex 桌面版自带的 CLI。如果 Windows 拒绝直接启动桌面应用包内的 CLI，脚本会查找 Codex 在本机保存的副本，确认其 SHA-256 与当前桌面版一致后再运行。脚本不会修改 PATH。若提示「未找到可运行的 Codex CLI」，请启动或更新 Codex 桌面版后重试，也可以将可用的 `codex.exe` 所在目录加入 PATH 后重新打开 PowerShell。

如需用图形界面安装本地包，可在「添加插件市场」的「来源」中填写解压根目录的完整路径，添加后从该市场安装插件。

## 旧版插件的卸载和重装（v0.7.1 及以前）

在 Codex 插件设置中卸载「技能管理器」后，Codex 可能仍记着旧的解压目录。换目录重装时，就会出现以下提示。

```text
Error: marketplace 'createinstaller-local' is already added from a different source; remove it before adding this source
```

**如果准备通过 Windows 安装包升级到 v0.7.2 或更高版本**，完全退出 Codex，在新版解压目录运行上面的 `install.ps1` 即可。

### 卸载旧版并清理市场登记

1. 在 Codex 的插件设置中卸载「技能管理器」。已经卸载的用户从第 2 步开始。
2. 完全退出 Codex，在 Windows 中单独打开 PowerShell。若卸载时提示文件被占用或拒绝访问，先运行 `codex plugin remove skills-manager@createinstaller-local` 完成卸载。
3. 确认 `createinstaller-local` 只包含技能管理器后，运行以下命令移除旧市场登记。已安装的个人及项目 Skill 和备份文件都会保留。

```powershell
codex plugin marketplace remove createinstaller-local
```

### 继续使用旧版安装包

清理旧登记后，在包含 `.agents` 和 `skills-manager` 的解压目录里打开 PowerShell，依次运行以下命令，再启动 Codex。

```powershell
codex plugin marketplace add "$((Get-Location).Path)"
codex plugin add skills-manager@createinstaller-local
```

## 打开面板

点击 Codex 左侧栏的「技能管理器」图标，直接进入完整的管理界面。若左侧栏还没有入口，在左侧「探索」中找到「技能管理器」，选择「固定到侧栏」。需要装到项目时，在面板中选择项目文件夹，安装前核对项目路径和范围。

浏览器兼容入口仍可从本地聊天使用。输入「打开技能管理器」，再点击工具返回的本地链接即可。

## 安装和更新

- **GitHub**：输入仓库名搜索公开仓库，选择匹配项后预览其中的 Skill。也可以用 owner/repo、仓库地址或目录链接直接预览。插件记录所选目录、跟踪的引用和提交。默认分支或分支链接跟踪后续提交，固定提交链接对应固定版本。
- **SkillHub**：搜索关键词，或粘贴详情链接。选中发布者并确认版本后安装。更新检查按原发布者查询。
- **本地文件夹**：点击「选择文件夹」或粘贴路径。文件夹应包含 `SKILL.md`，配套文件会一并复制。源目录内容变化后可重新检查更新。
- **已有独立 Skill**：列表会读取其声明版本。缺少来源的条目可在检查更新时指定一个包含同名 Skill 的来源。更新前显示当前版和候选版，确认后才应用。更新保留调用方式，旧版保存在安装目录的相邻 `.skills-manager-backups` 中。
- **调用方式**：允许自动调用由 Codex 按任务选择。仅手动调用时用 `$技能名`。禁用保留安装文件。改完可新开聊天验证，配置尚未刷新时重启 Codex。系统与插件附带的 Skill 在列表中供查看。
- **卸载**可在个人或项目 Skill 的「详情」中操作。确认安装目录后，可以使用默认备份文件夹、自选备份文件夹，或取消备份并删除安装文件。

个人目录默认使用 `CODEX_HOME/skills`。项目 Skill 放在项目的 `.agents/skills`，安装来源与版本记录保存在本机 `CODEX_HOME/skills-manager/installs.json`。

## 侧栏面板自动重连

从 v0.9.0 起，内嵌面板在下次操作时自动恢复失效的会话，并核对原项目。只要 Codex 仍可调用插件，通常无需关闭面板。服务暂时不可用时最多尝试三次，随后可点击「重新连接」。如果原项目已移动或所属 Git 仓库已变更，请重新选择项目。

安装或更新的预览失效后会自动重新获取，请核对内容后再次确认。重连后卸载也需要再次确认。写入结果未知时请先核对列表。独立浏览器链接仍需在过期后从 Codex 重新获取。

## 源码开发

从仓库根目录安装构建依赖并运行测试。修改运行依赖时，先执行 `node scripts/build-runtime.mjs`，并提交生成的 `skills-manager/server/vendor.mjs` 和 `skills-manager/THIRD-PARTY-NOTICES.txt`。

```powershell
npm ci --prefix skills-manager
npm ci --prefix scripts
node --test "tests/*.test.mjs" scripts/package.test.mjs
node skills-manager/server/main.mjs --standalone "$((Get-Location).Path)"
```

## 打包

在仓库根目录运行打包命令。脚本会检查依赖构建结果、清单、图标、版本一致性和 ZIP 内文件。上传包遵循 [OpenAI 插件打包指南](https://developers.openai.com/plugins/build/plugins)，校验使用 `scripts/schemas` 中保存的官方 [plugin.json](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) 和 [mcp.json](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json) 规范。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\package.ps1
```

默认在 `dist` 生成 `Codex-Skills-Manager-Plugin.zip`（直接上传）和 `Codex-Skills-Manager-Windows.zip`（解压安装）。使用 `-PluginOutputPath` 和 `-OutputPath` 可分别指定带版本号的文件名。
