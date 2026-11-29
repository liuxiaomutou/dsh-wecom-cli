# 企微机器人消息推送

把官方 **wecom-cli 1.3.4** 封装成 DeepSeek Harness 插件（本插件版本 **2.0.0**，与 CLI 版本相互独立）：图形化管理多个企业微信机器人，让模型主动发消息、查通讯录、写文档。

- 🧩 **设置界面**：设置 → 企微机器人消息推送，添加/编辑/删除机器人，扫码或 Bot ID+Secret 授权
- 📁 **一个目录管一个机器人**：凭证默认存在 `$DSH_HOME/wecom-cli/robots/<id>/`，拷走目录即完成备份/迁移
- 📦 **跟着插件升级**：技能随包分发，CLI 装插件时从 npm 拉取，升级插件 = 升级 CLI 与技能

---

## 安装

GUI：**侧栏 → 插件 → 安装**，填入

```
github:liuxiaomutou/dsh-wecom-cli
```

装好后刷新页面，**设置 → 企微机器人消息推送** 就是管理界面。

卸载时已授权凭证不会被删（在 `$DSH_HOME/wecom-cli/` 下），需要时手动清。

---

## 用起来

点「添加机器人」，起个名字就行。凭证目录留空会用默认位置；想放别处就填绝对路径。

每个机器人的凭证目录里只有两个文件：

```
credentials.enc     # Bot 信息 + Bearer token（加密）
.encryption_key     # 32 字节主密钥
```

**备份 = 复制整个目录；迁移 = 把目录拷到新机器同路径。** 两个文件必须一起走。

工作目录不用配 —— 执行命令时**默认用调用方 agent 的当前工作目录**，可以直接写相对路径。

> **为什么不能是凭证目录？**
> wecom-cli 把凭证目录整棵列进了文件沙箱的拒绝清单，目录里的业务文件读写一律被拒（报 `893006`）。
> 所以 cwd 绝不能等于或位于凭证目录之内。

三种情况插件会自动回退到 `$DSH_HOME/wecom-cli/work/<机器人 id>/`：

| 情况 | 原因 |
| --- | --- |
| 调用没有关联会话（定时任务、内部调用） | 拿不到 cwd |
| 调用方 cwd 落在该机器人的凭证目录内 | 会撞上 `893006` |
| 调用方 cwd 已不存在 | spawn 会直接失败 |

到底用了哪个目录，`wecom_cli_run` 的返回里 `cwd` / `cwdSource`（`caller` 或 `work-dir`）会告诉你，回退时还带一个 `cwdFallbackReason`。

---

## 给模型的三个工具

| 工具 | 作用 |
| --- | --- |
| `wecom_cli_list` | 列出机器人、授权状态、凭证目录、工作目录、CLI 版本 |
| `wecom_cli_run` | 以某机器人身份执行命令，如 `["message","send",...]` |
| `wecom_cli_status` | 逐个探测授权状态 |

`wecom_cli_run` 自动带上凭证目录与 cwd（默认跟随调用方的工作目录），模型不用拼环境变量。`auth` 子命令被拦住 —— 授权只能在设置页做。

⚠️ wecom-cli 只允许在 **cwd** 和 `/tmp` 里读写业务文件，其它路径会被拒。上传图片、文件时用调用方工作目录里的相对路径即可。

---

## 技能

包内 15 个官方技能全部注册：

`wecomcli-shared` · `contact` · `calendar` · `meeting` · `todo` · `email` · `disk` · `media` · `message` · `doc` · `doc-manage` · `sheet` · `smartsheet` · `smartpage` · `pptx`

技能正文已改写：原先的 `wecom-cli auth init`、`npm install -g` 等步骤都换成了「走插件」，模型不会绕过插件直连全局 CLI。

---

## 常见问题

**扫码卡住不动** — CLI 会等你最多 5 分钟，设置页点「取消」可中止。二维码旁边也给了链接，手机扫不动就直接点链接。

**二维码不出来** — 插件把 PNG 输出写到 `/tmp`（CLI 拒绝往凭证目录写文件）。仍失败就看设置页底部的报错。

**只有 Bot ID + Secret** — 点「用 Secret 绑定」填进去即可，无需扫码。

**token 过期** — 点「检测授权」会触发静默刷新；真失效再重新扫码。

**升级** — 插件页点更新即可，CLI 与技能跟着走。不需要 `npm install -g @wecom/cli`。

---

## 开发

```bash
git clone https://github.com/liuxiaomutou/dsh-wecom-cli
cd dsh-wecom-cli
pnpm install
node test/harness.mjs          # 62 项：路由、存储、工具、技能、登录生命周期
node test/client-harness.mjs   # 14 项：设置页注册面
node test/cwd.mjs              # 17 项：cwd 跟随与回退分支
```

本机装来调试用 `file:`（`link:` 不会装依赖，CLI 会缺）：

```bash
cd /data/dsh/profiles/web
pnpm add file:/path/to/dsh-wecom-cli
```

改完源码要重装；改 `lib/index.js`（Host 面）还需重启 `dsh web` —— ESM 已求值过，同 URL 不会重新加载。改 `lib/client.js` 只要重装后刷新页面。

### 跟进上游

技能与 CLI 都来自官方仓库，来源、同步检查方法与本仓库的本地修正都记在 [UPSTREAM.md](UPSTREAM.md)。升级前先看它。

### 推送

```bash
./scripts/push.sh              # 自动选可用入口（默认先 8043，失败转 443）
PREFER=443 ./scripts/push.sh   # 反过来
```

自建 Gitea 有两个入口，可用性会来回切换，所以不写死：脚本先探测仓库页（不带 `.git`，Gitea 对 `.git` 边的响应不稳），谁通用谁，一个失败就换另一个。凭据在 `~/.secrets/git-credentials` 里两条都存了（`git.jianxiao.net` 与 `git.jianxiao.net:8043`），不需要临时塞 token。

```
lib/index.js        # Host 面：路由、存储、CLI 执行、工具、技能注册
lib/client.js       # 设置页（手写 __ModuleLoader__ 工厂，只依赖 react）
skills/             # 15 个官方技能
locale/             # 插件页显示名（zh.json / en.json）
scripts/push.sh     # 双入口自动切换推送
test/               # 三套自测
```

---

## 许可

封装官方 [wecom-cli](https://github.com/WecomTeam/wecom-cli)，随包分发其 15 个技能；CLI 二进制由 npm 安装时下载（同属官方发布物）。原项目许可见 [LICENSE](https://github.com/WecomTeam/wecom-cli/blob/main/LICENSE)。
