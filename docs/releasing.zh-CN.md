# 发布 dsh-model-pool

发布由 tag 驱动。`package.json` 中的版本是唯一事实来源，git tag `vX.Y.Z` 必须与它完全
一致。推送 `v*` tag 会运行 `.github/workflows/release.yml`，它会校验 tag 与
`package.json` 是否一致，通过 **Trusted Publishing**（OIDC）带 provenance 发布到 npm，
并创建 GitHub Release。同一个工作流也可以用已有 tag 手动触发。

## Trusted Publishing（不需要 npm token）

发布使用 **Trusted Publishing** 认证：工作流声明 `id-token: write`，由工作流升级到支持
OIDC 的 npm CLI 会自动识别 GitHub Actions 环境，用 OIDC token 换取一次性的短时 npm 凭
证并完成发布。本仓库没有 `NPM_TOKEN` secret，CI 也不需要它。npm 会签发一份指向该工作流
运行的 provenance 证明。

保持这套配置的两个理由：

- 长期 token 可能泄漏、需要轮换，还要存放在 secret 里；OIDC 凭证只在一个任务的生命周期
  内存在。
- npm 将于 **2027 年 1 月**停止支持「绕过 2FA 的 token 直接发布」，token 驱动的 CI 发布
  已经有了明确的终止时间。

### 一次性设置

trusted publisher 只能在**包已存在于 npm** 之后配置 —— 这正是 `0.1.0` 用一次性 token
引导发布的原因。包存在后，配置一次即可：

1. 打开包的访问设置：
   <https://www.npmjs.com/package/dsh-model-pool/access>
2. 在 **Trusted Publisher** 下选择 **GitHub Actions**，填写：
   - **Organization or user**：`BruceZhang1993`
   - **Repository**：`dsh-model-pool`
   - **Workflow filename**：`release.yml`（只填文件名，不是路径）
   - **Environment name**：留空
   - **Allowed actions**：允许 `npm publish`（可选再允许 `npm stage publish`）
3. 保存。

也可以用 CLI（需要 npm >= 11.15，会提示交互式 2FA）：

```sh
npm trust github dsh-model-pool --repo BruceZhang1993/dsh-model-pool \
  --file release.yml --allow-publish
npm trust list dsh-model-pool   # 验证配置
```

除此之外不需要存任何东西：CI 没有 secret 要添加、轮换或吊销。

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
2. 把 npm 升级到支持 Trusted Publishing 的版本（>= 11.5.1）。
3. 读取 `package.json` 的版本并与 tag 比较（`vX.Y.Z` → `X.Y.Z`），且要求使用**附注**
   tag。版本不一致或使用轻量 tag 都会在发布**之前**使这次运行失败。
4. 运行 `npm publish --access public --provenance`。发布通过工作流的 OIDC token
   （`id-token: write`）认证，而不是 token secret；npm 会附加 provenance 证明。已在 npm
   上的版本会被跳过。
5. 用 `gh release create --title --generate-notes --verify-tag` 为该 tag 创建 GitHub
   release；已存在的 release 会保留原有说明。

因此一个 tag 产生两个必须一致的产物：npm 上带 provenance 证明的
`dsh-model-pool@X.Y.Z`，以及仓库里 `vX.Y.Z` 上的 GitHub release。

如果 trust 关系缺失或配置错误，第 4 步会在任何内容进入 npm 之前失败。在 npmjs.com 上改好
配置，然后用该 tag 重新手动触发工作流即可 —— 发布与 release 两步都是幂等的，重复运行是
安全的。

## 发布已有 tag

某次 release 运行失败、或在配置 Trusted Publishing 之前推送的 tag，都可以在不移动 tag 的
情况下补发布：

```sh
gh workflow run release.yml --repo BruceZhang1993/dsh-model-pool --ref master -f tag=v0.1.0
gh run watch
```

这次触发会检出 `v0.1.0`、用 `package.json` 校验它、带 provenance 发布，并保持已有
release 及其说明不变。不需要任何 secret。

## 手工兜底

如果 GitHub Actions 不可用、必须从本机发布，则需要交互式 2FA。这种方式不会产生 provenance
证明，所以优先走 tag 驱动的路径：

```sh
# from a clean checkout of the tagged commit
git checkout vX.Y.Z
npm test
npm run check
npm login                    # interactive browser/2FA login
npm publish --access public --otp <six digit code>
```

之后自行创建 release：

```sh
gh release create vX.Y.Z --title vX.Y.Z --generate-notes --verify-tag
```

## 验证已发布的版本

```sh
npm view dsh-model-pool version dist-tags      # 已发布版本与 latest tag
npm audit signatures --prefix <scratch dir>    # 校验注册表签名与 provenance
```

provenance 声明也可以从 npm 包页面看到，或访问
<https://registry.npmjs.org/-/npm/v1/attestations/dsh-model-pool@VERSION>。

## 发布前检查清单

- `npm test` 通过（`node --test test/*.test.mjs`）。
- `npm run check` 通过。
- `npm pack --dry-run` 列出预期的文件：`index.js`、`client.js`、`lib/`、
  `cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`、`README.zh-CN.md`、
  `CHANGELOG.md`、`LICENSE` 以及 `docs/installation.md` 与
  `docs/installation.zh-CN.md`（由 `package.json` 的 `files` 决定）。
- `CHANGELOG.md` 有该版本带日期的条目。
- tag 与 `package.json` 完全一致，且该版本尚未在 npm 上。
- `release.yml` 的 trusted publisher 仍然配置着（npm 包 → Access）。

项目没有运行时依赖，发布前无需安装步骤。

## 版本策略

遵循语义化版本（SemVer）。项目仍处于 `0.x` 时，破坏性变更可能出现在 minor 版本中；
patch 版本保持向后兼容。
