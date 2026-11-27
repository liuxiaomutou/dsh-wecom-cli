# 企微机器人消息推送

把官方 **wecom-cli 1.3.4** 封装成 DeepSeek Harness 插件。

- 🧩 **设置界面**：设置 → 企微机器人消息推送，图形化添加/编辑/删除机器人
- 📁 **一个目录存凭证**：每个机器人一个凭证保存目录（默认 `$DSH_HOME/wecom-cli/robots/<id>/`），拷走目录即完成迁移；工作目录由插件自动维护，不用配
- 📦 **CLI 安装时下载，技能随包**：插件只带 2.3MB 官方技能；CLI 在安装插件时由 pnpm 从 npm 拉取平台包，升级插件 = 升级 CLI 与技能

---

## 一、安装

插件目录：`/workspace/DSH/dsh-wecom-cli`。用 **`file:`** 方式装进 profile（见下方说明）。

在 GUI 里：**侧栏 → 插件 → 从本地安装 → 填入** `/workspace/DSH/dsh-wecom-cli`。

或命令行（在 DSH profile 目录执行）：

```bash
cd /data/dsh/profiles/web
pnpm add file:/workspace/DSH/dsh-wecom-cli
```

装好后刷新页面，**设置 → 企微机器人消息推送** 就能看到管理界面。

> ⚠️ **为什么要用 `file:` 而不是 `link:`**
> 插件把 `@wecom/cli` 声明成普通依赖，靠 pnpm 在安装时下载平台二进制。
> 但 `pnpm add link:<dir>` **不会安装被链接目录的依赖**（实测 pnpm 12），
> `file:` 才会。
>
> 代价：`file:` 会在 profile 里落一份副本（可能是硬链也可能是复制，取决于 pnpm
> 的 import method），**新增文件不会自动出现**。所以改完源码要重装：
> 插件页卸载再装，或 `pnpm remove dsh-wecom-cli && pnpm add file:/workspace/DSH/dsh-wecom-cli`。

> ⚠️ **Host 侧代码改动要重启 Host 进程**
> `lib/index.js`（Host 面）改完，光卸载重装不够 —— ESM 模块已在进程内求值过，
> 同一 URL 不会重新加载。要看到 Host 面改动必须重启 `dsh web`。
> `lib/client.js`（设置页）不受影响，重装后刷新页面即可（bundle 的 `rev` 会变）。

> 卸载：插件页点「卸载」或 `pnpm remove dsh-wecom-cli`。已授权的凭证不会自动删除（在 `$DSH_HOME/wecom-cli/` 下），需要时手动清。

> CLI 下载失败时不会静默降级到系统全局 `wecom-cli`（版本与凭证目录都可能对不上），
> 而是在设置页与工具返回里明确报「运行时不可用」，重装插件让 pnpm 重新拉依赖即可。

---

## 二、目录：凭证一个目录，工作目录自动

每个机器人只需要设**一个凭证保存目录**（绝对路径）。设置页里只有这一项，工作目录由插件自动维护：

| 用途 | 实际位置 | 是否可配 |
| --- | --- | --- |
| 凭证存放（`WECOM_CLI_CONFIG_DIR`） | `<凭证目录>` | ✅ 设置页可改 |
| 工作目录（CLI 的 cwd，唯一能读写业务文件的地方） | `$DSH_HOME/wecom-cli/work/<机器人 id>/` | ❌ 插件自动 |

凭证目录里就两个文件：

```
credentials.enc     # 加密后的 Bot 信息 + Bearer token
.encryption_key     # base64 的 32 字节主密钥（mode 0600）
```

**备份 = 复制整个凭证目录；迁移 = 把目录拷到新机器同路径。** 两个文件必须一起走，缺一个都解不开。

凭证目录留空时，插件自动用 `$DSH_HOME/wecom-cli/robots/<机器人 id>`（可在「全局默认」里改根路径）。
插件自动分配的目录，在删除机器人时会一并删除；你手工指定过的目录只删记录、不动文件。
工作目录永远随记录一起清理。

> **为什么工作目录不让配、也不能等于凭证目录？**
> wecom-cli 有两个文件系统域：凭证读写走 `PrivateFs`（`confined_to([configDir])`，永远可用），
> 业务文件走 `WorkspaceFs`（只允许 `cwd` 与 `/tmp`，外加把 `configDir` 整棵加进 **deny 前缀**清单）。
> deny 恒胜 allow —— 所以工作目录一旦等于或落在凭证目录内部，目录里任何业务文件读写都会被拒
> （实测 `media upload --file-path <configDir>/pic.png` 报 `893006`）。
> 因此插件把工作目录固定在别处，且不让用户配，避免踩这个坑。

---

## 三、文件沙箱限制

⚠️ wecom-cli 自带文件沙箱：**业务文件只允许读写 cwd 和 `/tmp`**，其它路径一律拒绝（报 `893006 目标路径被安全策略保护`）。所以：

- 模型要处理文件时，一律用该机器人的 **工作目录** `workDir`（`wecom_cli_list` 会返回）内的路径；
  **不要**用凭证目录 `dir`，它被 deny 前缀屏蔽，读写必失败
- 上传/下载大文件也可以走 `/tmp`

---

## 四、给模型用的三个工具

| 工具 | 作用 |
| --- | --- |
| `wecom_cli_list` | 列出所有机器人、授权状态、凭证目录（`dir`）、工作目录（`workDir`）与 CLI 路径版本 |
| `wecom_cli_run` | 以指定机器人身份跑 wecom-cli（参数透传，如 `["message","send",...]`），cwd 固定为该机器人的工作目录 |
| `wecom_cli_status` | 逐个探测授权状态 |

`wecom_cli_run` 会自动注入 `WECOM_CLI_CONFIG_DIR`（= 凭证目录）与 `cwd`（= 工作目录），所以模型**不需要**自己拼环境变量，也无法把 cwd 指到凭证目录里去。

`auth` 子命令被工具层拦住 —— 授权必须走设置页，避免模型在错误的目录里创建凭证。

---

## 五、技能

插件包 `skills/` 下的 15 个官方技能全部注册为 runtime skill：

`wecomcli-shared` · `contact` · `calendar` · `meeting` · `todo` · `email` · `disk` · `media` · `message` · `doc` · `doc-manage` · `sheet` · `smartsheet` · `smartpage` · `pptx`

每个技能的正文前面都拼了一段「托管说明」，把官方技能里的启动步骤（`wecom-cli --version` / `auth show` / `auth init` / `npm install -g`）替换成：

- 用插件提供的 `wecom_cli_run`
- 授权去设置页，不要在对话里扫码
- 文件路径限定在该机器人的目录内

所以模型读技能时，不会绕过插件去直连全局 CLI。

---

## 六、常见问题

**扫码卡住不动**
CLI 进程会一直等你扫码（最长 5 分钟）。设置页点「取消」可中止。二维码同时给了链接，手机打不开扫码页时可用链接。

**二维码不出来**
插件会把 PNG 输出改写到 `/tmp`（因为 wecom-cli 拒绝往配置目录里写文件）。如果仍然失败，看设置页底部的错误信息。

**只有 Bot ID + Secret，没有扫码条件**
点「用 Secret 绑定」，直接填 `bot_id` 和 `secret`。这走的是 CLI 的隐藏参数 `--bot-id/--secret`，非交互、无需扫码。

**token 过期了怎么办**
设置页点「检测授权」会触发 CLI 的静默刷新（有 Bot ID + Secret 就能自愈）。真失效了再点「扫码授权」重新授权。

**升级**
改 `package.json` 里 `dependencies` 的 `@wecom/cli` 版本（技能跟着插件 `version` 走），重装即可。不需要单独 `npm install -g @wecom/cli`。

---

## 七、目录结构

```
dsh-wecom-cli/
├── lib/
│   ├── index.js        # Host 面：路由、RobotStore、CLI 执行、工具、技能注册
│   └── client.js       # 设置页（手写 __ModuleLoader__ 工厂，只依赖 react）
├── skills/             # 15 个官方技能（含 references/、scripts/），随包分发
├── locale/             # 插件页显示名：zh.json / en.json 的 meta.title
├── test/
│   ├── harness.mjs         # Host 面端到端自测（假 ctx + 真 spawn）
│   └── client-harness.mjs  # 设置页注册面自测
├── cordis.patch.yml
├── LICENSE-wecom-cli   # 原项目 MIT 许可留存（不随包分发，CLI 由 npm 下载时自带）
└── package.json
```

---

## 八、自测

```bash
cd /workspace/DSH/dsh-wecom-cli
pnpm install                   # 自测需要先把 @wecom/cli 依赖装好
node test/harness.mjs          # 62 项：路由、存储、工具、技能注册、路径校验、登录生命周期
node test/client-harness.mjs   # 14 项：客户端导出面与 slot 注册
```

全部用临时目录，不碰真实凭证。

---

## 九、git 仓库

源码仓库：https://git.jianxiao.net/liuxiaomu/dsh-wecom-cli

```bash
cd /workspace/DSH/dsh-wecom-cli
git status          # 看改动
git add -A
git commit -m "..."
git push            # 推到 origin/main
```

仓库本地已写入 `user.name` / `user.email` 与
`credential.helper = store --file=/workspace/DSH/.secrets/git-credentials`，
因此在本目录执行 `git` 不需要额外环境变量。凭据文件权限 600，不在仓库内。

---

## 十、许可

本插件封装官方 [wecom-cli](https://github.com/WecomTeam/wecom-cli)，随包分发其 15 个技能；CLI 二进制由 npm 安装时下载（同属官方发布物）。原项目许可见 [LICENSE](https://github.com/WecomTeam/wecom-cli/blob/main/LICENSE)。
