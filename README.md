# Codex 技能管理器

在 Windows 的中文面板中安装 GitHub、SkillHub 和本地文件夹里的 Skill。可选个人或当前项目范围，按 Skill 设置允许自动调用、仅手动调用和禁用，并查看和更新版本。

## 在 Windows Codex 安装或升级（v0.7.2 起）

1. 将交付 ZIP 解压到一个固定目录。该目录应直接包含 `.agents` 和 `skills-manager`。
2. 在该目录打开 PowerShell，首次安装、升级或换目录重装都运行同一条命令。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

安装完成后重新启动 Codex。若从旧版升级，脚本会在遇到同名来源冲突时核对旧市场，并将技能管理器的登记切换到新目录。

安装脚本优先使用 PATH 中的 `codex.exe`，找不到时会自动查找当前用户安装的 Windows Codex 桌面版自带的 CLI。脚本不会修改 PATH。若旧脚本提示「请先将 Codex CLI 加入 PATH」，请使用修正后的安装包重新解压，再运行上面的命令。

插件使用 Node.js 24，会尝试使用 PATH 上的 Node 或 Codex 自带的运行时。也可把 `SKILLS_MANAGER_NODE` 设为 Node 24 的 `node.exe` 绝对路径。GitHub 安装使用 PATH 上的 Git，SkillHub 和本地文件夹安装可独立使用。

## 旧版插件的卸载和重装（v0.7.1 及以前）

在 Codex 插件设置中卸载「技能管理器」后，Codex 可能仍记着旧的解压目录。换目录重装时，就会出现以下提示。

```text
Error: marketplace 'createinstaller-local' is already added from a different source; remove it before adding this source
```

**如果准备升级到 v0.7.2 或更高版本**，完全退出 Codex，在新版解压目录运行上面的 `install.ps1` 即可。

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

## 源码开发

```powershell
npm ci --prefix skills-manager
node --test "tests/*.test.mjs"
node skills-manager/server/main.mjs --standalone "$((Get-Location).Path)"
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package.ps1
```
