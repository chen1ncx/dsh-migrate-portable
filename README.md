# DSH 数据迁移

这是可安装在两台 DSH 上的 Host bundle，提供离线 `dsh-migrate` 命令。它不会在运行中的 DSH 内替换数据，也不会开放网络传输端口。源机和目标机应使用兼容的 DSH/Node 版本和同一操作系统类型；它不安装 DSH 本体、系统服务或其他系统级依赖。

## 安装

在两台机器上将本目录作为本地 bundle 安装：DSH 插件管理器的 `install_bundle` 接收本目录绝对路径；或者通过各自 DSH 的插件管理界面安装此 bundle。安装后 profile 的 `node_modules/.bin/dsh-migrate` 可调用（也可直接 `node /path/to/dsh-migrate-plugin/bin/dsh-migrate.js`）。此包的 CLI 没有第三方运行时依赖。

## 源机导出

1. 停止源机 DSH，使会话、数据库和配置处于一致状态。
2. 在 shell 中设置 `DSH_MIGRATE_PASSPHRASE`，或使用仅属主可读的口令文件 `--passphrase-file /path/to/secret`。不要把口令作为命令行参数传入，也不要将其写进聊天。
3. 运行：

```sh
node /path/to/dsh-migrate-plugin/bin/dsh-migrate.js export \
  --home "$HOME/.dsh" --workspace '/path/to/workspace' --out '/path/outside/workspace/dsh.mig' \
  --go-url 'https://your-dsh.example.com'
```

默认包括 DSH_HOME（配置、会话、凭据、附件、定时任务、各插件状态）、工作区和 profile `package.json` 中 `link:` 指向的本地插件源码；跳过 `node_modules`、`cache`、`logs`，这些依赖需在目标机重装。其他数据目录使用重复的 `--include /absolute/directory` 加入（例如工具自己的 `~/.config/xxx` 或工作区以外的图库）。只有显式列出的目录才会被迁移，无法自动发现全系统所有第三方数据和服务。打包后的文件是 AES-256-GCM 加密包，权限为 0600；临时明文在本机私有临时目录，操作结束会删除。把归档通过安全通道传到目标机，口令通过另一个通道传递。

## 目标机检查和恢复

先停掉目标机 DSH，再检查：

```sh
node /path/to/dsh-migrate-plugin/bin/dsh-migrate.js inspect --in /path/dsh.mig
```

若源机用户目录或工作区路径与目标机不同，使用 `--map /source/prefix=/target/prefix`，例如 `--map /root=/home/newuser`；检查列出的每个落盘路径。确认目标机现有数据可被替换后运行：

```sh
node /path/to/dsh-migrate-plugin/bin/dsh-migrate.js restore \
  --in /path/dsh.mig --map /root=/home/newuser --confirm-replace
```

已有目标目录会被重命名为 `.before-dsh-migrate-*` 保留，不会自动删除。恢复时会按 `--map` 改写 profile `package.json` 的绝对 `link:` 依赖；恢复后仍要核对未覆盖的绝对路径和其他配置，用 DSH 插件管理器安装/修复缺失的 npm 包，然后启动目标机 DSH。请勿在目标机 DSH 运行期间恢复；备份并演练后再迁移正式实例。恢复命令不会自动停机，也不迁移系统服务、环境变量、原生模块、全局 npm 包或手机 App 的本地数据。

## DSH Go 连接信息

归档的清单记录源 DSH 的非秘密 `DSH_WEB_URL`（若可用）和连接提示。它仅用于识别源服务，不能直接作为目标机的连接配置。目标机应提供可由手机访问的 HTTPS 地址或可信的内网访问路径；DSH Web 可配置具体监听 IP、TLS 证书、`--public-url` 与 `--trusted-host`，其中公开 URL 不会自动授予 Host/Origin 信任。目标机启动后获取新的登录/连接凭据，在 DSH Go 中重新添加远程主机并重新认证。不要复用源机的启动 token、cookie 或连接码。DSH Go App 自身的远程主机配置文件格式在此安装中未验证，因此本插件**不写入手机 App 配置**；它只迁移服务端数据并保存非秘密连接提示。加密包包含完整 `.credentials.yaml`，仅在可信目标机导入；对不可信目标机改为重新授权并不要复制该文件。

## 安全限制

解密需要先有可用磁盘空间放一份完整的明文归档，恢复时再有空间放暂存副本和目标机旧数据。`inspect` 不接触目标目录。`restore` 要求显式 `--confirm-replace`；同一用户和相同路径最省事。迁移后旧机如果继续对外服务，源机和目标机可能共享访问授权，请在不再使用的旧实例上撤销凭据。
