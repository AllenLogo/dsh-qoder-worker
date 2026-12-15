<div align="center">

  <img src="./assets/icon-full.png" alt="dsh-qoder-worker" width="160" />

  <h1>dsh-qoder-worker</h1>

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-6f42c1.svg)](https://github.com/AllenLogo/dsh-qoder-worker)
[![GitHub stars](https://img.shields.io/github/stars/AllenLogo/dsh-qoder-worker?style=flat)](https://github.com/AllenLogo/dsh-qoder-worker)

English | [简体中文](./README_CN.md)

Use your Qoder subscription in DeepSeek Harness (DSH).

</div>

> **Project origin**: `dsh-qoder-worker` is a personal fork of
> [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) v0.6.6, maintained by
> AllenLogo. The original MIT license and copyright notice are retained in [LICENSE](./LICENSE).
> This fork is not affiliated with or endorsed by the upstream author.

## Features

- Browser sign-in and Personal Access Token (PAT) authentication.
- Global and China service regions, selected per account.
- **Multi-account support**: each account gets its own provider route, model catalog, credential and model selector group.
- **Enterprise VPC endpoints**: China enterprise accounts can use a `vpcInstance` host; the plugin derives the VPC gateway, OpenAPI and login hosts for that tenant.
- **Daily check-in**: optional per-account daily benefit claim (10:00 UTC+8 window) for personal/public-site accounts, with persisted history.
- **Per-model image capability override**: choose `auto` (follow upstream `is_vl`), `yes` or `no` per model; manual choices survive catalog refresh.
- **Quota readout**: remaining and total credits are shown in the model selector and composer readout, with a quota panel for every credit pool.
- Qoder model queue progress, integrated Qoder web search, multimodal input, image generation and image search.
- Context tier switching in the conversation.
- Account management inside the existing model-settings card: add/remove accounts, set a PAT, enable/disable accounts, tune check-in schedule.

## Requirements

- An active Qoder subscription matching the selected service region.
- DSH `>=0.2.0-rc.2` (developed and verified against DSH 0.3.x on Linux/WSL).
- Node `^22.19.0 || >=24.0.0` for building/testing.

## Installation

This repository ships the built `lib/` artifacts, so it can be installed directly from Git; no local build is required for the installed plugin.

### From GitHub (recommended)

Install a pinned commit (DSH plugin manager supports updates from a full commit hash):

```sh
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<40-char-commit>
```

In DSH Web you can also open **Plugins → Add plugin**, enter the same Git spec, review the package, and install it. The plugin manager's **Plugins** page manages the bundle afterward.

> [!NOTE]
> The package is not published to npm as part of this personal fork; the npm badge/install command from the original project do not apply here. The `publishConfig` field remains only because the package manifest keeps npm-compatible metadata.

### Updating

Update by installing a newer pinned commit (replace the old dependency with the new commit):

```sh
dsh plugin --profile web remove dsh-qoder-worker
dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<new-40-char-commit>
```

The plugin manager's Git update flow also accepts a new full commit spec for a bundle installed from Git.

## Configuration & Usage

### 1. Add an account and sign in

Open DSH Web **Settings → Models → Qoder account**. Choose the service region (Global or China).

- **Browser sign-in (recommended)**: click **Sign in with Qoder** and complete authorization on the website, then return to DSH.
- **PAT**: click **Use PAT**, paste the token, and click **Save and use PAT** (or use a saved PAT).
- **Enterprise VPC**: when adding an account in the account manager, fill in the VPC instance name (China region only). The plugin resolves `https://<instance>-gateway.vpc.qoder.com.cn` and the matching OpenAPI host. An invalid instance name falls back to the public site.
- **Multiple accounts**: use the account list in the Qoder model-settings card to add, remove, edit a PAT, enable/disable, and configure the check-in schedule. Each account contributes one provider route (`dsh-qoder-worker-<accountId>`) and its own model group.

### 2. Account & model management

Open **Settings → Qoder** to view quota and reset time, switch web search behavior, toggle image search/generation, and adjust enabled models and image capability overrides.

### 3. Advanced settings

YAML options in the profile patch (`~/.dsh/profiles/web/cordis.patch.yml`) include model transport, request compression, queue/timeout limits, reasoning preservation and check-in defaults. See [Configuration](./docs/wiki/configuration.md) and the [Chinese version](./docs/wiki/configuration_CN.md).

Runtime data and defaults:

| Item | Location |
| --- | --- |
| Account config and model catalogs | `profiles/web/cordis.patch.yml` → `- id: qoder-worker` |
| Per-account PAT | `~/.dsh/.credentials.yaml` → `QODER_PAT_<ID>` |
| Check-in state/log | `~/.dsh/qoder-worker/checkin-status.json` (override with `DSH_QODER_WORKER_DATA_DIR`) |
| Browser grant records | `.credentials.yaml` → `records.qoder-worker/<accountId>` |

## Differences from upstream v0.6.6

See [PATCHES.md](./PATCHES.md) for the complete list and the upgrade/verification notes.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run verify     # build + typecheck + offline tests
pnpm run check      # verify + pack dry-run
```

The test suite is offline by default and never consumes real Qoder quota.

## Project origin and license

This project is based on [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) v0.6.6 and retains its MIT license. All subsequent changes are maintained by AllenLogo. The original `Copyright (c) 2026 mo-n` notice remains in [LICENSE](./LICENSE).

## References

- [mo-n/dsh-provider-qoder](https://github.com/mo-n/dsh-provider-qoder) — upstream project this fork is based on.
- [pi-provider-qoder](https://github.com/simonsmh/pi-provider-qoder) — reference implementation for Qoder authentication, API communication, and protocol handling.

## Feedback

Please report issues via [GitHub Issues](https://github.com/AllenLogo/dsh-qoder-worker/issues) with the plugin and DSH versions, selected service region, reproduction steps, and sanitized error messages. Do not submit PATs, short-lived tokens, or personal account information.

## Disclaimer

> [!WARNING]
> - This is a community adapter plugin and is not affiliated with Qoder or DeepSeek.
> - Using this project may result in account or feature restrictions, account bans, or service suspension or termination. Successful requests and normal billing do not imply official authorization or eliminate account risks.
> - Use of Qoder services is subject to the applicable terms of service, subscription limits, and account policies. This project's MIT License applies only to the project code and grants no rights to use Qoder services.

## License

This project is licensed under the [MIT License](LICENSE).
