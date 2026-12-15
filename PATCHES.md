# dsh-qoder-worker 变更记录

本仓库是 [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) v0.6.6 的个人 fork，
由 AllenLogo 维护。本文件记录相对上游 v0.6.6 的改造；原项目许可证与版权声明保留在 [LICENSE](LICENSE)。

## 与上游 v0.6.6 的功能差异

| # | 需求 | 实现位置 | 要点 |
|---|---|---|---|
| 1 | 多账号，每账号一个 provider 分组 | `src/dsh/plugin.ts`、`src/dsh/accounts.ts`、`src/dsh/credential-contract.ts` | 账号 = 一个 provider 路由 `dsh-qoder-worker-<id>` + 独立 transport/catalog/adapter。`legacy` 账号沿用主路由 `dsh-qoder-worker` |
| 2 | 企业账号 VPC 地址 | `src/qoder/transport/endpoints.ts` | `vpcInstance` → `https://<id>-gateway.vpc.qoder.com.cn` / `-openapi.vpc.qoder.com.cn`；**仅对 china 生效**；非法实例名回落公共站 |
| 3 | 个人账号走官网 | 同上 | 无 `vpcInstance` 即公共站（global=`api3.qoder.sh`，china=`gateway.qoder.com.cn`） |
| 4 | 每日自动签到 | `src/qoder/transport/checkin.ts`、`src/dsh/checkin-scheduler.ts`、`src/dsh/checkin-store.ts` | 10:00 UTC+8 窗口判定；只有真领到才记 settled；开机补签；**仅个人账号**（企业 VPC 无 campaign） |
| 5 | 逐模型手动覆盖图片能力 | `src/qoder/catalog.ts`（`imageCapability`）、`src/client/QoderModelCatalog.tsx` | 三态 `auto/yes/no`；`auto` 表示跟随上游 `is_vl`；手动值不被目录刷新覆盖 |
| 6 | 选择模型后显示剩余额度 | `src/client/quota-summary.ts`、`src/client/QoderModelLabel.tsx` | 账号级额度（上游只有账号级池子，无逐模型余额）；标签内显示「剩余/总量」 |
| 7 | 账号管理 UI | `src/client/QoderAccountsCard.tsx`、`QoderCredentialCard.tsx`、`rpc-handler.ts`、`plugin.ts` | 在「设置 → 模型 → Qoder 卡片」内：账号列表、新增、删除、改 PAT（保存前向该账号的站点校验）、启用开关、签到开关与时刻。**不新增独立设置页** |

### 关键语义差异（改动上游逻辑时勿回退）

1. **端点按账号解析**，不是全局开关：企业租户 PAT 在 VPC 域交换、个人 PAT 在公网域交换，二者不能混用同一端点。
2. **企业 VPC 强制 `legacy` 模型传输**：VPC 上 `/model/v1/chat/completions` 路由不可用。
3. **`region` 语义升级为 `QoderRegionArg`**（`region` 或 `{region, vpcInstance}`）。`machine-id` 路径、`session_type` 仍取纯 region，用 `regionOf()`。
4. **凭证按账号分引用**：`QODER_PAT_<ID>`；仅当 `accounts` 字段完全省略（旧版单账号配置）时才读取 `QODER_MANAGED_CREDENTIAL`，显式 `accounts: []` 表示无账号并会在删除最后一个账号时清理旧单账号凭据。
5. **browser grant 按账号 id 存 record**（`qoder-worker/<accountId>`），旧配置仅在 `accounts` 省略时读取 `qoder-worker/<region>`。
6. **账号重建顺序**：先释放旧 slot 的 route，再建新 slot，否则 `DUPLICATE_ADAPTER`。
7. **新 adapter 必须 `detachHistory()`**（仅当替换了不同部署时），否则区域切换后沿用旧上下文档位。
8. **`imageCapability` 不得进入 `discoveredMetadataKeys`**，否则每次刷新目录都会抹掉手动选择。

### 个人 fork 的独立化改动

- 包名、bundle 行 id、provider 路由、客户端模块 id、设置分区、invariant 包名与日志前缀统一改为 `dsh-qoder-worker` / `qoder-worker`。
- 上游 CI 工作流（npm 发布、issue policy、兼容性矩阵）与 issue/PR 模板已移除；本 fork 通过 GitHub 固定 commit 安装，不发布 npm。
- 文档、示例账号与测试中的租户名统一使用中性示例；本地环境路径与个人配置不进入仓库。
- 构建产物 `lib/` 随仓库提交，供 GitHub 直接安装。

## 构建与测试

```sh
pnpm install --frozen-lockfile
pnpm run verify
```

`tests/` 用 Node strip-only 模式运行，**禁止 TypeScript 参数属性**（`constructor(private x)`），只能显式赋值。

`tests/helpers/browser-login.ts` 只对**单个** `.tsx` 做 `ts.transpileModule`，其 `require` 链上的其他 `.tsx` 由 Node 原生加载。因此被它加载的组件（`QoderCredentialCard.tsx`）不能静态 import 其他 `.tsx`，组件通过 slot `inject` 传入（`AccountsPanel`）。

## 安装与更新

```sh
# 安装（固定到完整 commit）
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<40-char-commit>

# 更新
dsh plugin --profile web remove dsh-qoder-worker
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<new-40-char-commit>
```

安装后冒烟检查：

1. 模型选择器出现各账号对应的 Qoder 分组。
2. 企业账号分组能拉取模型列表（VPC 端点与 COSY 签名正常）。
3. 个人分组模型标签显示剩余额度。
4. 任一模型可切换「跟随上游 / 支持图片 / 不支持图片」。
5. 设置 → Qoder 卡片列出账号与签到状态；签到日志可读。
6. 设置 → 模型 → Qoder 卡片可新增/删除账号、设置 PAT。

## 升级上游

1. 拉取上游版本，查看 `git diff --stat v0.6.6 <new-tag> -- src/ tests/`。
2. 以新版本为基线逐项重放“功能差异”一节；上游若已自带同一能力，优先采纳上游实现并删除对应本地改动。
3. 更新文档与测试中的标识，运行 `pnpm run verify` 并重新构建 `lib/`。

## 运行期配置

| 项 | 位置 |
|---|---|
| 账号配置（含模型目录、签到开关） | `profiles/<profile>/cordis.patch.yml` → `- id: qoder-worker` |
| 每账号 PAT | `$DSH_HOME/.credentials.yaml` → `QODER_PAT_<ID>` |
| 签到状态与日志 | `$DSH_HOME/qoder-worker/checkin-status.json`（可用 `DSH_QODER_WORKER_DATA_DIR` 覆盖目录） |
| browser 登录凭证 | `.credentials.yaml` → `records.qoder-worker/<accountId>` |
