# legado-backup (`tools/backup-cli`)

纯 Python 标准库实现的 Legado Android 备份离线检查工具，不访问网络、不连接服务端数据库，独立于 `server/` 和 `plugin/` 的主同步流程。

## 环境与安装

要求 Python `>= 3.10`（无第三方运行依赖）：

```bash
# 在仓库根目录安装
python3 -m pip install --no-deps ./tools/backup-cli

# 或不安装直接运行
cd tools/backup-cli
python3 -m legado_kindle --help
```

## 命令

```bash
# 打印脱敏的备份结构摘要（不输出书源/书架具体值）
legado-backup inspect /path/to/backup.zip

# 按规则特性汇总书源兼容性报告
legado-backup source-report /path/to/backup.zip

# 将备份解析写入版本化的本地状态目录
legado-backup materialize /path/to/backup.zip /path/to/output-dir
```
