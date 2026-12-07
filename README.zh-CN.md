# Codex Goal for Paseo

[English](README.md)

在输入框旁显示 Goal 的累计运行时间。点开按钮可查看状态和完整目标、创建或编辑目标、暂停、继续和清除。

界面跟随 Paseo 的语言设置，支持简体中文，其他语言使用英文。Goal 按钮用八种图标区分状态，包括未设置目标和读取失败。桌面浮层和手机底部面板使用相同的状态配色。排除阻碍后，可以从 Goal 面板继续。

各提供方使用同一套计时：目标进行中且 Agent 正在运行时累计，暂停或两轮之间停止，继续后接着已有时间累计。改写或追加目标会保留时间，新建目标会重新计时。Codex 目标以 Codex 记录的秒数为准，并在写入新累计值前估算本轮耗时；其他提供方由插件在 Paseo 主机上计时。

## 提供方支持

- **Codex** 通过当前会话的原生 `/goal` 管理目标，并显示累计时间。在 Paseo 0.19 中切回 Codex 会开启新的原生会话，带入目标即可在新会话中继续。
- **Claude Code** 从当前会话的本地记录读取原生 `/goal` 状态。面板支持新建、替换、暂停、继续和清除目标。暂停会在需要时中断目标运行轮次，清除原生运行，并将正文保存在 Paseo。继续会在同一个 Claude 对话里按原正文启动新的原生目标。面板需要兼容的 `/goal` 命令及本地会话记录。自定义 `CLAUDE_CONFIG_DIR` 时，可在 daemon 或 Claude 提供方的环境变量中设置。
- **OpenCode** 在 Paseo 连接到显式配置的 OpenCode 服务时，支持在面板新建、替换、暂停、继续和清除原生目标。已在 Paseo 0.19.1 和 OpenCode 2.4.4 上验证。在 OpenCode 提供方的环境变量中设置 `PASEO_OPENCODE_SERVER_URL`，需要密码时一并设置 `PASEO_OPENCODE_SERVER_PASSWORD`。面板还会显示原生轮次，以及服务提供的暂停原因。替换目标会新建目标并重置轮次和计时，继续目标会沿用同一目标并重新计算本段轮次。
- **Antigravity** 从 Paseo 会话时间线读取原生 `/goal`。面板支持开始、替换、暂停、继续和清除目标。暂停会停止正在运行的目标轮次并保存正文。继续会在同一对话中按原正文启动新的原生目标。
- **其他提供方**（含未配置服务的 OpenCode）使用 Paseo 主机保存的目标，面板标明「Paseo 插件目标」。可以在面板设置、编辑、暂停、继续和清除。这些操作更新目标的跟踪状态，Agent 的实际运行仍由提供方控制。

连接本机以外的 OpenCode 服务时请使用 HTTPS，因为请求可能携带配置的密码。

## 在聊天中管理目标

能够接收 Paseo 工具的交互会话都可使用 **Goal Manager**（`goal_manager`），包括通过 MCP 接收工具的会话。可以直接问「当前 Goal 是什么？」。遇到复杂或持续的任务，插件会提示 Agent 先查现有目标，再主动跟进，并在阶段完成时复核。

可以请 Antigravity 新建、替换、追加、暂停、继续或清除原生目标。工具会先确认收到请求，再立即投递。原生命令可能接管当前回复，可在面板查看或下一轮询问结果。

使用插件目标时，可以请 Agent 新建、编辑、追加、暂停、继续、标记完成或清除目标，也可以记录当前任务。目标按提供方和会话保存在 Paseo 主机上。对于没有会话 ID 的提供方，目标绑定到当前 Paseo 对话。

可以请 Claude Code 新建、替换、追加、暂停、继续或清除目标。工具会先确认收到已获批的请求，再立即投递。原生命令可能接管当前回复。追加会将原文与新增内容合成一个新的原生目标。可在面板查看结果，也可以下一轮再问。

在已配置的 OpenCode 服务上安装 Paseo 工具桥接后，也可以在聊天中请 OpenCode 新建、替换、暂停、继续或清除目标。替换目标会重置原生轮次。

在 Codex 聊天中说「新建一个 Goal 跑回归测试」会清除旧目标，并从零开始计时。说「把当前 Goal 改成跑回归测试」或「给当前 Goal 追加检查日志」会保留累计时间。这两种编辑都会激活当前目标，也适用于受阻目标。还可以请 Codex 暂停、继续或清除目标。工具会提示 Codex 主动用 Goal 跟踪复杂工作，并在你补齐受阻条件后继续原目标。无关聊天期间，手动暂停的目标仍会保持暂停。

在 **设置 → 对应主机 → Agents** 中开启 Paseo 工具注入，并允许当前提供方使用 Paseo 工具。已有会话重新打开后会获得该工具。调用遵循当前提供方的 MCP 审批策略。Codex 通过原生 Goal 生命周期记录完成与受阻状态。

阶段完成或收到新任务时，插件会提示 Codex 检查 Goal 内容。Codex 可以删减已完成的步骤，保留最终目标、关键约束和尚未完成的工作。这种整理会沿用同一个 Goal 和累计时间。

你在聊天里改方案时，Codex 会先检查已保存的目标。交付内容、约束或整体做法变了，就改写完整目标并汇报新的当前任务，保留同一个 Goal 和累计时间。只有眼前的步骤变了，就只更新当前任务。

Codex 报告当前任务后，面板会优先展示它。目标受阻时，面板可显示具体原因和需要你做的事。选择「查看完整目标」即可展开目标内容。说明按当前 Goal ID 保存在 Paseo 主机上，记录说明会保留原生目标、状态和计时。

## 切换提供方时带入目标

在同一个 Paseo 对话内切换提供方后，如果新会话还没有目标，面板会自动填入上次记录的未完成目标。从 Claude Code 或 Antigravity 切到 Codex 时，点击「带入目标」可以保留目标状态，也可以直接在 Codex 聊天里要求带入。在任一提供方采用同一目标，或带入 Codex，都会延续累计时间。OpenCode 轮次和进展说明留在原会话。

## 快捷键

在桌面端和网页版，快捷键仅在 Goal 面板拥有焦点时生效。默认按 **Enter** 开始或保存，**Shift+Enter** 换行，**E** 编辑，**P** 暂停或继续，**Delete** 打开清除确认，**R** 在读取或同步失败时重试。在宽屏布局中，可按 **Esc** 关闭 Paseo 浮层。

在 **设置 → 插件 → Codex Goal** 中，保存键仍在下拉菜单中选择。要更改编辑、暂停或继续、清除确认或重试键，点当前键位后输入一个字母，或选择 **Delete**。选择「未设置」可停用快捷键。设置按 Paseo 主机保存。

以下截图使用示例数据，展示桌面宽度和手机宽度下的 Paseo Goal 面板。

| 桌面 | 手机 |
| --- | --- |
| ![桌面预览](assets/desktop.png) | ![手机预览](assets/mobile.png) |

![全部八种 Goal 状态图标](assets/market.png)

## 安装

需要 Paseo 客户端和 daemon 0.17.0 或更新版本、支持 `/goal` 的 Codex（Paseo 的最低版本要求为 Codex CLI 0.128.0），以及提供 `node:sqlite` 的插件运行时（Node.js 22.13+）。

从 [Paseo 插件市场](https://paseo.sh/zh-CN/plugins/fu021/codex-goal)安装已审核的版本。使用命令行时，请在运行 Paseo daemon 的机器上执行以下命令。

```sh
paseo plugin install fu021/codex-goal
paseo plugin ls
```

请在 **设置 → 插件** 中启用插件，并确保 daemon 能访问 npm 注册表。若要直接从 npm 安装，可以运行 `paseo plugin install npm:codex-goal`。市场安装使用 Paseo 已审核的版本，直接从 npm 安装时可以用 `npm:codex-goal@<版本号>` 指定版本。

### 从 Git 版迁移

如果之前从旧市场条目 `fu021/codex-goal-ui` 或直接从 Git 安装过，请先运行 `paseo plugin ls` 确认已安装的插件 ID。记下自定义快捷键，用 `paseo plugin remove <已安装的 ID>` 卸载 Git 版，再按上面的命令安装 `fu021/codex-goal`。之后可在 **设置 → 插件 → Codex Goal** 中恢复快捷键。目标记录由 Codex 单独保存，迁移后仍可读取。

回到任意 Codex 会话，在输入框的插件按钮区找到 **Goal**。使用远程主机时，插件和 Codex 数据都要位于该主机。

插件以只读方式查询 Codex 的本地 SQLite。默认使用 Codex 数据目录，支持 `CODEX_HOME`、`CODEX_SQLITE_HOME` 和用户 `config.toml` 顶层的 `sqlite_home`。如果启动脚本为单个会话另设数据目录，请让 Paseo 的 Codex Provider 环境变量指向同一目录。

## 开发

本地开发时，在此目录安装依赖并运行检查。

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

GitHub Actions 会在推送到 `main` 和提交 PR 时，用 Node.js 22 和 24 运行类型检查和回归测试。

如果你信任此插件，并且已在 Paseo 的 **设置 → 插件** 启用插件，在同一目录执行以下命令。

```sh
paseo plugin install "$PWD"
paseo plugin ls
```

## 发布

新版本通过 [npm 上的 codex-goal](https://www.npmjs.com/package/codex-goal) 发布。GitHub 托管源码，并在 `main` 上运行 CI。

[Stage npm release](.github/workflows/npm-stage.yml) 工作流通过 GitHub Actions OIDC 登录 npm。首次使用时，在 npm 包设置中将 `Fu021/paseo-codex-goal` 的 `npm-stage.yml` 添加为仅允许暂存的 Trusted Publisher。具有发布权限的维护者通过 npm 双重验证审批每个暂存版本。

1. 更新 `package.json` 和 `npm-shrinkwrap.json` 中的版本号。运行开发检查，再用 `npm pack --dry-run --ignore-scripts` 确认双语介绍和全部截图都在包内。将发布提交推送到 `main`，等待 CI 通过。
2. 运行 `gh workflow run npm-stage.yml --ref main -f version=<版本>`。打开 npm 的 **Staged Packages** 审阅该版本，并完成双重验证。也可以用 `npm stage approve <暂存 ID>` 审批。
3. 在测试 daemon 上用 `paseo plugin install npm:codex-goal@<版本号>` 安装该版本，确认插件正在运行并试用 Goal 面板。
4. 检查 Paseo 注册表是否已收录该版本，或是否已有同版本的开放 PR。如果都没有，按 [AGENTS.md](AGENTS.md) 中的流程为 `fu021/codex-goal` 提交更新 PR。Paseo 审核并合并后，市场才会提供新版本。

[npm 暂存发布](https://docs.npmjs.com/staged-publishing/) · [Paseo 插件发布](https://paseo.sh/docs/plugins/publishing)

## 许可证

本项目采用 GPL-3.0-only 许可证，详见 [LICENSE](LICENSE)。
