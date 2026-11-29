# 上游跟进

本插件的技能与 CLI 都来自官方仓库。这里记录**从哪跟、怎么跟、什么时候跟**，方便后续升级。

## 两个上游，分工不同

| 仓库 | 角色 | 用途 |
| --- | --- | --- |
| [WecomTeam/wecom-cli](https://github.com/WecomTeam/wecom-cli) | **权威源** | CLI 源码 + `skills/` + `CHANGELOG.md` + `docs/`。插件 `skills/` 就是它的直接副本 |
| [WecomTeam/wecom-unified](https://github.com/WecomTeam/wecom-unified) | 参考 | 单一总技能 + 扁平 references。比 wecom-cli 旧，**不要拿它当技能权威** |

`wecom-unified` 停在 2026-10-30，不含周期日程 `repeat_mod`；`wecom-cli` 最后一次技能更新是 2026-11-16（`078e7e1 周期日程会议改动`）。

## 技能同步检查

```bash
cd /workspace/DSH/scratch && rm -rf wc-probe
git clone --depth 1 https://github.com/WecomTeam/wecom-cli.git wc-probe

# 只看 skills/：差异在 3 个文件以内 = 已同步（那 3 个是本仓库的本地修正，见下）
diff -rq wc-probe/skills /workspace/DSH/dsh-wecom-cli/skills

# 上游技能最后一次改动
git -C wc-probe log -1 --format="%h %ad %s" --date=short -- skills/
```

> GitHub 在本环境会被 SSRF 拦（`web_fetch` 报 `resolves to private address`），必须用 `git clone` 取内容。

## 本仓库对技能的本地修正（合并时要保留）

| 文件 | 修正内容 |
| --- | --- |
| `wecomcli-smartsheet/references/smart-sheet-read.md` | 原引用了从未发布的 `references/smart-sheet-file-download.md`（上游同样断链）。实测 `smartsheet images/files` 只有 `upload` 没有 `download`，查询结果也不含 `media_id`，已改写为可执行结论 |
| `wecomcli-smartsheet/references/smart-sheet-edit.md` | 补上未文档化的 `smartsheet images/files upload`（写 `image`/`attachment` 字段必须先换 url） |
| `wecomcli-smartsheet/SKILL.md` | 新增「从零建表：先选模版」流程，指向已有的 20 套业务模板 |
| `wecomcli-shared/SKILL.md` | 补「通用执行 flag」「拿不准就查 schema」「退出码与错误形态」三节 |
| 全部技能 | 每个 `SKILL.md` 开头注入 `HOSTED_PREAMBLE`（插件托管说明，由 `lib/index.js` 拼接，不落盘） |

合并上游更新时：先覆盖，再把上面这些差异重新应用一遍。

## 何时只看 CHANGELOG

`skills/` 没动但 `CHANGELOG.md` 有新版本时，通常只需检查插件 Host 侧逻辑是否受影响：

```bash
head -80 wc-probe/CHANGELOG.md
```

已知会直接影响本插件的行为变更：

- **1.3.0 收紧文件沙箱**——只允许 cwd 与系统临时目录；凭据目录与 `**/.config/wecom` 一律拒绝；deny 清单含 `.ssh`/`.aws`/`.kube`/`.env`/`.git`/`*.pem`/`*.key`/`id_rsa`。这就是 `893006` 的来源，也是 `wecom_cli_run` 的 cwd 要跟随调用方、并与凭证目录保持平级的原因。
- **1.3.0 下载落盘改为当前工作目录**（不再是 `<tmp>/requests`），`--output-dir` 也必须落在 cwd 或临时目录内；纯 JSON 响应不再产生文件。
- **1.3.0 移除文件路径模糊纠错**——路径不存在就直接报错，不会自动纠正到相似文件。
- **1.3.1 起支持 `WECOM_CLI_ACCESS_TOKEN`**——直接指定 Bearer token，优先于 `credentials.enc`；该来源不配套 bot 凭据，token 过期（`853004`）时不静默刷新。

## 版本号约定

两个版本号相互独立，不要混：

| 版本 | 含义 | 看哪里 |
| --- | --- | --- |
| **2.0.0** | 本插件（dsh-wecom-cli）的版本 | `package.json` |
| **1.3.4** | 官方 CLI（@wecom/cli）的版本 | `package.json` 的 `dependencies` |

插件版本跟 CLI 版本是两条线：CLI 升级只改 `dependencies`，插件自身改动才动 `version`。设置页底部会同时显示「插件：x.y.z」与「CLI：x.y.z」，`wecom_cli_list` 返回 `pluginVersion` 与 `cliVersion` 两个字段。

## 升级流程

1. 同步技能（上面的 diff）
2. 看 `CHANGELOG.md`，判断 Host 侧是否要改
3. 改 `package.json` 的 `version`
4. 跑三套测试：`node test/harness.mjs`、`node test/client-harness.mjs`、`node test/cwd.mjs`
5. `./scripts/push.sh`（双入口自动切换）
6. 等 GitHub 镜像同步（约 20-25 秒）
7. 插件页重装：`remove_bundle` → `install_bundle`

> 改 `lib/index.js`（Host 面）**必须重启 `dsh web`** 才生效——ESM 已求值过，同 URL 不会重新加载。改 `lib/client.js` 只需重装后刷新页面。

## CLI 里那些不在 --help 里的能力

`docs/cli-reference.md` 记录了几个隐藏但可用的命令，排查问题很有用：

```bash
wecom-cli schema list                        # 所有服务与方法
wecom-cli schema get smartsheet.records.add  # 单个方法的 schema
wecom-cli cache status                       # discovery 缓存状态
wecom-cli cache clear                        # 清缓存重新拉取
```

所有方法通用的 flag：`--dry-run`、`--page-count`、`--page-delay`、`--output`/`-o`、`--output-dir`。

环境变量：`WECOM_CLI_CONFIG_DIR`、`WECOM_CLI_ACCESS_TOKEN`、`WECOM_CLI_ADDITIONAL_HEADERS`（+`_*` 后缀）、`WECOM_CLI_LOG_LEVEL`、`WECOM_CLI_LOG_DIR`（按天写 `ww.log.<date>`，UTC+8）。
