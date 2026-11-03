# 安装 dsh-model-pool

`dsh-model-pool` 是一个 DeepSeek Harness bundle：一个 npm 包里同时包含 Host 侧
（`dsh.bundle.patch` → `index.js` + `lib/`）和浏览器侧（`dsh.client` →
`client.js`）。没有任何东西需要构建，也没有文件需要手工拷贝 —— 选择与你运行 DSH 方式
相符的安装路径，重启，插件即可生效。

- 包：[npm 上的 `dsh-model-pool`](https://www.npmjs.com/package/dsh-model-pool)
  （registry.npmjs.org，当前版本 `0.1.0`，MIT）。
- 源码：[github.com/BruceZhang1993/dsh-model-pool](https://github.com/BruceZhang1993/dsh-model-pool)。
- DeepSeek Harness：[github.com/deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。

## 环境要求

| 要求 | 说明 |
|---|---|
| DSH | DeepSeek Harness 桌面版或 DSH CLI。插件已在 `0.2.x` Host 世代（`@deepseek-ai/dsh-desktop-runtime` 0.2.1-rc.3）上验证。 |
| Node.js | **>= 20**（`package.json` 的 `engines`）。 |
| peer 依赖 | `@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery` 由 Host 提供，无需自行安装。 |
| 构建工具 | 不需要。没有打包器，也没有运行时依赖 —— 浏览器侧是手写的 `window.__ModuleLoader__` 模块，只 `require('react')`。 |

## DSH 桌面版

1. 打开设置中的**插件管理器**。
2. 在注册表中搜索 `dsh-model-pool`。
3. 安装，然后**重启 DSH 桌面版**。

插件管理器从 npm 解析这个包，因此不需要选择路径或 tarball。要安装特定版本时，在同
一个对话框里选择 `0.1.0` 即可（前提是管理器提供版本选择）。

## CLI profile

`dsh plugin` 把插件装进一个 profile。`web` 是常用的 profile 名；如果你用别的名字，
替换即可。

```sh
# latest release
dsh plugin --profile web add dsh-model-pool

# pin the current release
dsh plugin --profile web add dsh-model-pool@0.1.0
```

底层发生的事情：`dsh plugin` 在 profile 目录内委托给 pnpm，因此包会进入该 profile 的
`node_modules`；同时它会把包加入 profile `package.json` 中的 `dsh.profile.bundles` ——
正是这个列表让 DSH 在启动时加载该 bundle。**之后重启该 profile**；正在运行的 profile
不会加载新的 bundle。

## 本地检出

开发时安装目录而不是注册表中的包：

```sh
dsh plugin --profile web add /absolute/path/to/dsh-model-pool
```

pnpm 会链接该目录而不是复制它，所以改动在下次重启后就生效 —— 不需要重新发布，也不
需要 `npm pack`。请使用绝对路径；相对路径会基于当前 shell 目录解析，无法在后续重启
中继续使用。

如果你希望同一个检出差量同时装到 DSH 的两侧（桌面版和 CLI），请分别安装。

## 验证安装

1. **设置 → 模型池** 存在。它列出每个池内模型及其提供方数量、思考深度、逐路由状态标
   记，以及策略选择器和峰谷时段卡片。
2. 输入区的模型选择器里有 **Model Pool** 提供方；它的模型就是池内模型，每个都带思考
   深度菜单。
3. 选一个池内模型发送一条消息。输入区停靠栏会显示实际路由，例如
   `实际路由  workbuddy  deepseek-v4.1-flash  max  DeepSeek V4.1 Flash`。
4. 可选：池为空或冻结通常意味着当前没有任何提供方公布模型。检查设置 → 模型池里的提
   供方行，并记住 `cordis.patch.yml` 中的 `include` / `exclude` / `excludeModels`
   会限制能进入池的内容。

如果 bundle 已安装但页面没有显示它，请先重启 profile 或桌面版 —— Host 在启动时构建
插件与路由列表。

## 故障排查

**`dsh plugin add` 之后看不到该 bundle。**
重启 profile。然后检查 profile 的 `package.json`：`dsh-model-pool` 必须出现在
`dependencies` 中，且 `dsh.profile.bundles` 必须列出它。已安装但未列入
`dsh.profile.bundles` 的包只是普通的 npm 依赖，不是已加载的 bundle。重新执行一次
`add` 命令会同时修复这两处。

**插件已安装，但没有 设置 → 模型池 条目，选择器里也没有对应行。**
重启 DSH，然后直接打开**设置 → 模型池**确认该区块是否存在。如果仍然缺失，说明 Host
没有加载这个 bundle：确认 `dsh.profile.bundles` 中的条目、确认 Node.js 版本为 20 或更
高，并检查 Host 是否为插件所针对的 `0.2.x` 世代。

**区块能渲染，但池里没有模型。**
池内模型来自 DSH 已注册的提供方。确认你的提供方公布了模型，然后检查 `include`、
`exclude` 和 `excludeModels` 设置 —— 只写了一个提供方的白名单会排除其余所有提供方。

**输入区的模型选择器里没有 Model Pool 行。**
这条虚拟路由在启动时注册。重启 profile；如果另一个插件替换了模型目录，移除它再对比。
只有当至少一个具体提供方贡献模型时，池内模型才会出现。

**调用以提供方错误失败。**
那是池在转发最后一次尝试的失败：所有候选都失败了。设置 → 模型池会显示每条路由的失
败状态与原因；修好提供方之后用**重置健康状态**清除标记。处于冷却期内的路由在还有其
他可用路由时会被跳过，因此单个提供方故障不会搞垮整个池。

**节假日日历显示“失败”或一直处于过期状态。**
获取是尽力而为的：路由会继续使用缓存的日历，而在首次成功同步之前则使用单纯的星期规
则。检查到 jsDelivr（以及 `raw.githubusercontent.com` 回退）的网络访问，并在峰谷时段
卡片中按**立即同步**。日历不可用期间，池的其他功能不受影响。
