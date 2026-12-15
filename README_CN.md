<div align="center">

  <img src="./assets/icon-full.png" alt="dsh-qoder-worker" width="160" />

  <h1>dsh-qoder-worker</h1>

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-6f42c1.svg)](https://github.com/AllenLogo/dsh-qoder-worker)
[![GitHub stars](https://img.shields.io/github/stars/AllenLogo/dsh-qoder-worker?style=flat)](https://github.com/AllenLogo/dsh-qoder-worker)

[English](./README.md) | 简体中文

在 DeepSeek Harness（DSH）中使用您的 Qoder 订阅。

</div>

> **项目来源**：`dsh-qoder-worker` 是基于
> [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) v0.6.6 的个人 fork，
> 由 AllenLogo 维护。原项目的 MIT 许可证与版权声明完整保留在 [LICENSE](./LICENSE)。
> 本项目与上游作者无隶属或背书关系。

## 功能

- 支持浏览器授权（网页登录）与个人访问令牌（PAT）鉴权。
- 支持国际版和中国区服务切换，按账号分别选择区域。
- **多账号管理**：每个账号拥有独立的 provider 路由、模型目录、凭据和模型选择器分组。
- **企业 VPC 地址**：中国区企业账号可填写 `vpcInstance`，插件自动推导该租户的 VPC 网关、OpenAPI 与登录域名。
- **每日自动签到**：可按账号开启每日福利领取（10:00 UTC+8 窗口），适用于个人/公网站点账号，并记录签到历史。
- **逐模型切换图片能力**：每个模型可选 `auto`（跟随上游 `is_vl`）、`yes` 或 `no`；手动选择不会被目录刷新覆盖。
- **额度展示**：在模型选择器和输入区显示剩余/总积分，并可打开额度面板查看每个积分池。
- 支持 Qoder 模型排队进度、集成 Qoder 联网搜索、多模态输入、图片生成与图片搜索。
- 支持在对话中切换模型提供的上下文档位。
- 在现有模型设置卡片的 Qoder 区块内管理账号：新增、删除、设置 PAT、启用/停用、签到开关与时刻。

## 使用前提

- 拥有与所选服务区域匹配的可用 Qoder 订阅。
- DSH `>=0.2.0-rc.2`（在 Linux/WSL 的 DSH 0.3.x 上开发与验证）。
- 构建/测试环境需要 Node `^22.19.0 || >=24.0.0`。

## 安装

仓库已提交构建好的 `lib/` 产物，可以直接从 Git 安装，无需先在本机构建插件。

### 从 GitHub 安装（推荐）

固定到完整 commit 安装（DSH 插件管理器可对完整 commit hash 提供更新支持）：

```sh
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<40位commit>
```

也可以在 DSH Web 的 **Plugins → Add plugin** 中粘贴同样的 Git spec，检查包信息后安装；之后在 **Plugins** 页面管理该 bundle。

> [!NOTE]
> 本个人 fork 不通过 npm 发布，原项目的 npm 徽章与 npm 安装命令不适用。manifest 中的 `publishConfig` 仅因保留 npm 兼容元数据而存在。

### 更新

安装新版本时替换为新的固定 commit：

```sh
dsh plugin --profile web remove dsh-qoder-worker
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<新40位commit>
```

插件管理器的 Git 更新流程同样接受新的完整 commit spec。

## 配置与使用

### 1. 添加账号并登录

打开 DSH Web 的 **设置 → 模型 → Qoder 账号**，选择服务区域（国际版或中国区）。

- **网页授权（推荐）**：点击 **通过 Qoder 登录**，在官网完成授权后返回 DSH。
- **PAT 鉴权**：点击 **使用 PAT**，填写令牌后点击 **保存并使用 PAT**（或使用已保存的 PAT）。
- **企业 VPC**：在账号管理中新增账号时填写 VPC 实例名（仅中国区生效）。插件会解析 `https://<instance>-gateway.vpc.qoder.com.cn` 及对应的 OpenAPI 域名；非法实例名会回落到公共站。
- **多账号**：在 Qoder 模型设置卡片的账号列表里新增、删除账号，修改 PAT、启用/停用以及设置签到计划。每个账号对应独立 provider 路由 `dsh-qoder-worker-<accountId>` 和独立模型分组。

### 2. 账号与模型管理

打开 **设置 → Qoder** 查看账号额度与重置时间、切换联网搜索策略、开关图片搜索/生成，并调整启用的模型和逐模型图片能力。

### 3. 高级设置

profile 的 YAML 配置（`~/.dsh/profiles/web/cordis.patch.yml`）支持模型传输渠道、请求压缩、排队/超时限制、历史推理保留和签到默认值等设置。详见[配置说明](./docs/wiki/configuration_CN.md)与[英文版](./docs/wiki/configuration.md)。

运行期数据与默认值：

| 项 | 位置 |
| --- | --- |
| 账号配置（含模型目录、签到开关） | `profiles/web/cordis.patch.yml` → `- id: qoder-worker` |
| 每账号 PAT | `~/.dsh/.credentials.yaml` → `QODER_PAT_<ID>` |
| 签到状态与日志 | `~/.dsh/qoder-worker/checkin-status.json`（可用 `DSH_QODER_WORKER_DATA_DIR` 覆盖目录） |
| browser 登录凭证 | `.credentials.yaml` → `records.qoder-worker/<accountId>` |

## 与上游 v0.6.6 的差异

完整改造清单见 [PATCHES.md](./PATCHES.md)。

## 开发

```sh
pnpm install --frozen-lockfile
pnpm run verify     # 构建 + 类型检查 + 离线测试
pnpm run check      # verify + 打包 dry-run
```

测试默认离线运行，不消耗真实 Qoder 配额。

## 项目来源与许可证

本项目基于 [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) v0.6.6，沿用其 MIT 许可证；后续改动由 AllenLogo 维护。原始 `Copyright (c) 2026 mo-n` 声明保留在 [LICENSE](./LICENSE) 中。

## 参考项目

- [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) — 本 fork 所基于的上游项目。
- [pi-provider-qoder](https://github.com/simonsmh/pi-provider-qoder) — Qoder 认证、API 通信及协议处理的参考实现。

## 反馈

请通过 [GitHub Issues](https://github.com/AllenLogo/dsh-qoder-worker/issues) 提交问题，附上插件和 DSH 版本、所选服务区域、复现步骤及脱敏后的错误信息。**请勿提交 PAT、短期令牌或个人账号信息。**

## 声明

> [!WARNING]
> - 本项目是社区适配插件，与 Qoder、DeepSeek 官方均无关联。
> - 使用本项目可能导致账号或功能受限、账号封禁、服务暂停或终止。能够正常调用、正常扣费，不代表获得官方授权或不存在账号风险。
> - 使用 Qoder 服务须遵守其适用的服务条款、订阅限制及账号政策。本项目的 MIT 许可证仅适用于项目代码，不授予任何 Qoder 服务使用权。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
