# 发布 dsh-model-pool

发布由 tag 驱动。`package.json` 中的版本是唯一事实来源，git tag `vX.Y.Z` 必须与它完全
一致。推送 `v*` tag 会运行 `.github/workflows/release.yml`，它会校验 tag 与
`package.json` 是否一致、带 provenance 发布到 npm，并创建 GitHub Release。正常流程中
没有手工发布步骤；同一个工作流也可以用已有 tag 手动触发，用于在 npm 配置之前就已推送
的 tag。

## 维护者一次性设置

1. **创建 npm token。** 在 npmjs.com → Access Tokens → Generate New Token →
   *Granular Access Token*。授予 `dsh-model-pool` 包（或全部包）的 *Read and write* 权
   限，并允许发布。token 只显示一次，请立即保存。
2. **存为 `NPM_TOKEN`。** GitHub 仓库 → Settings → Secrets and variables → Actions →
   New repository secret，名称 `NPM_TOKEN`，值为上一步的 token。发布工作流用它向
   `registry.npmjs.org` 认证。
3. **检查 `package.json` 中的 `repository`。** 它必须指向
   `github.com/BruceZhang1993/dsh-model-pool`。npm provenance 会把发布的产物绑定到该仓
   库以及构建它的工作流运行；URL 错误或缺失会削弱这份证明。
4. **不要改动工作流权限。** 它需要 `contents: write` 创建 GitHub release，以及
   `id-token: write` 用于生成 provenance 所依赖的 OIDC token。两者都已在
   `release.yml` 中声明。

## 发布一个版本

1. 更新 `CHANGELOG.md`：把 `Unreleased` 下的条目移入新的
   `## [X.Y.Z] - YYYY-MM-DD` 标题下。
2. 提升 `package.json` 中的版本号。
3. 提交。
4. 创建一个**附注** tag `vX.Y.Z`。
5. 先推送分支，再推送 tag —— 推送 tag 才是触发发布的那一步。
6. 观察 Actions 运行；npm 与 GitHub release 就是产物。

```sh
# 1. changelog + version (this edits package.json but does not tag)
$EDITOR CHANGELOG.md
npm version 0.2.0 --no-git-tag-version

# 2. commit the release
git add package.json CHANGELOG.md
git commit -m "release: v0.2.0"

# 3. annotated tag, matching package.json exactly
git tag -a v0.2.0 -m "v0.2.0"

# 4. publish: pushing the tag triggers the release workflow
git push origin master
git push origin v0.2.0
```

永远不要移动、复用或强制推送发布 tag。npm 已经存下了那个版本，GitHub release 也绑定
在该 tag 上；坏版本要在新版本中修复，而不是改写历史。

## 工作流做了什么

`.github/workflows/release.yml` 在推送任意 `v*` tag 时运行，也可以手动触发并指定一个 tag：

1. 检出被 tag 的提交并设置 Node.js。
2. 读取 `package.json` 的版本并与 tag 比较（`vX.Y.Z` → `X.Y.Z`），且要求使用**附注**
   tag。版本不一致或使用轻量 tag 都会在发布**之前**使这次运行失败。
3. 运行 `npm publish --access public --provenance`，用 `NPM_TOKEN` secret 向
   `registry.npmjs.org` 认证。由于任务拥有 `id-token: write`，provenance 会生成。
4. 用 `gh release create --title --generate-notes --verify-tag` 为该 tag 创建 GitHub
   release。

因此一个 tag 产生两个必须一致的产物：npm 上带 provenance 证明的
`dsh-model-pool@X.Y.Z`，以及仓库里 `vX.Y.Z` 上带自动生成说明的 GitHub release。

如果缺少 `NPM_TOKEN` secret，第 3 步会被跳过并给出警告注释，运行仍算成功 —— 因此即使
还没配置 npm，tag 和 GitHub release 也已经存在。补上 secret 后用手动触发（见下）发布该
tag。第 3、4 步都是幂等的 —— 已在 npm 上的版本会跳过，已存在的 release 会保留原有说明 ——
所以重复运行发布流程始终是安全的。

## 发布已有 tag

在 `NPM_TOKEN` secret 存在之前推送的 tag 已经有 GitHub release，但那次运行跳过了 npm
发布。存好 secret 后，用该 tag 手动触发同一个工作流：

```sh
gh secret set NPM_TOKEN   # 按提示粘贴 token
gh workflow run release.yml --ref master -f tag=v0.1.0
gh run watch
```

这次触发会检出 `v0.1.0`、用 `package.json` 校验它、带 provenance 发布，并保持已有
release 及其说明不变。

## 手工兜底

如果 GitHub Actions 不可用，或维护者必须从本机发布：

```sh
# from a clean checkout of the tagged commit
git checkout vX.Y.Z
npm test
npm run check
npm publish --access public
```

这样发布**不带** provenance —— 证明来自工作流的 OIDC token，所以优先走 tag 驱动的路
径。之后自行创建 release：

```sh
gh release create vX.Y.Z --title vX.Y.Z --generate-notes --verify-tag
```

## 发布前检查清单

- `npm test` 通过（`node --test test/*.test.mjs`）。
- `npm run check` 通过。
- `npm pack --dry-run` 列出预期的文件：`index.js`、`client.js`、`lib/`、
  `cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`、`README.zh-CN.md`、
  `CHANGELOG.md`、`LICENSE` 以及 `docs/installation.md` 与
  `docs/installation.zh-CN.md`（由 `package.json` 的 `files` 决定）。
- `CHANGELOG.md` 有该版本带日期的条目。
- tag 与 `package.json` 完全一致，且该版本尚未在 npm 上。

项目没有运行时依赖，发布前无需安装步骤。

## 版本策略

遵循语义化版本（SemVer）。项目仍处于 `0.x` 时，破坏性变更可能出现在 minor 版本中；
patch 版本保持向后兼容。
