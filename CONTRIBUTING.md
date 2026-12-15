# Contributing to dsh-qoder-worker

Thank you for your interest in contributing to `dsh-qoder-worker`! This guide explains our branch model, development workflow, and coding conventions.

---

## 1. Branching Workflow (GitHub Flow)

We follow the standard **GitHub Flow** model:
- `main` is the sole evergreen production branch. It is always releasable and protected.
- All developments (features, bug fixes, refactoring, docs) originate from `main` via dedicated work branches.
- Contributions merge back into `main` exclusively through Pull Requests after automated CI checks pass.

### Branch Naming Conventions

Always use the slash-delimited `<type>/<short-desc>` format:

| Prefix | Description | Example |
| :--- | :--- | :--- |
| `feat/` | New functionality or provider feature | `feat/custom-model-pricing` |
| `fix/` | Bug fixes and protocol edge cases | `fix/sse-done-sentinel` |
| `refactor/` | Code structure improvements | `refactor/transport-session` |
| `docs/` | Documentation improvements | `docs/contributing-guide` |
| `test/` | Adding or refactoring tests | `test/image-publication` |
| `chore/` | Toolchain, build, or peer dependencies | `chore/update-pnpm` |

---

## 2. Getting Started & Development

1. **Fork and Clone**:
   ```bash
   git clone https://github.com/<your-username>/dsh-qoder-worker.git
   cd dsh-qoder-worker
   ```

2. **Install Dependencies**:
   ```bash
   pnpm install --frozen-lockfile
   ```

3. **Create a Work Branch**:
   ```bash
   git checkout -b feat/<your-feature-name> main
   ```

4. **Verify Locally Before Submitting**:
   Make sure all tests, builds, and type checks pass:
   ```bash
   pnpm run check
   ```

---

## 3. Pull Request Guidelines

- **Target Branch**: Always open PRs against `main`.
- **PR Title & Commits**: Use [Conventional Commits](https://www.conventionalcommits.org/) (e.g., `feat(client): ...`, `fix(transport): ...`).
- **Squash and Merge**: PRs are merged via **Squash and Merge**. The PR title will become the squashed commit message on `main`. Keep the title descriptive and standard.
- **Verification**: Complete the PR template checklist. Ensure all automated GitHub Actions checks pass (`compatibility.yml`).
- **Clean Up**: Head branches should be deleted after the PR is merged.

---

## 4. Distribution (Maintainers)

This personal fork is installed directly from GitHub pinned commits. `lib/` is committed so
users do not need to build after cloning.

1. Run local checks on `main`:
   ```bash
   pnpm run check
   ```
2. Commit the updated source and rebuilt `lib/` artifacts.
3. Push to `main` and share the full 40-character commit spec:
   ```sh
   dsh plugin --profile web add github:AllenLogo/dsh-qoder-worker#<commit>
   ```
