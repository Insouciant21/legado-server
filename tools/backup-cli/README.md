# legado-backup (`tools/backup-cli`)

纯 Python 标准库实现的 Legado Android 备份离线工具，不访问网络、不连接服务端数据库，独立于 `server/` 和 `plugin/` 的主同步流程。

## 边界与定位（重要）

本工具源于早期「Kindle 设备端本地解析书源、导入五成员备份到本地状态目录」的设计原型（`pyproject.toml` 的 `KOReader integration groundwork`）。当前产品架构已经改为**服务端 Kotlin 解析书源与导入备份、KOReader 插件同步阅读文件与进度**。使用本工具时请注意：

- **`inspect`**：按旧版**五成员**格式（`bookSource.json`、`bookshelf.json`、`readRecord.json`、`readRecordDetail.json`、`readRecordSession.json`）校验并打印脱敏摘要。五个成员缺一不可——当前服务端 `BackupImporter` 并不要求这五个文件，也不读取其中的 `readRecord*.json`。
- **`source-report`**：只做字符串子串特征统计（不执行规则），反映的是该工具内嵌的 **Python 参考求值器**（不含 JS 和 XPath 引擎）的口径；**不能据此判断 JVM 服务端的实际书源兼容性**（服务端具备 Rhino JS 和 JsoupXpath，且支持完整 Jayway JsonPath）。检查书源在服务端的真实可用性请使用服务端书源校验功能。
- **`materialize`**：把备份展开为旧版设备端 `<data>/legado/state/` 布局（`manifest.json` + 5 个 JSON）。当前 `plugin/legado-server.koplugin` 与 `server/` 均**不读取该目录**。

包内同时导出了供 Python 代码离线调用的 API（`legado_kindle/__init__.py` 导出 `BackupBundle`、`StateDirectory`、`import_bundle` 等；`legado_kindle/rules.py` 的 `__all__` 导出 `RuleEngine`、`SourceDefinition`、`expand_templates` 等规则 API）。

当前服务端真实采用的 Android 备份导入契约见仓库根目录的 [`docs/backup-format.md`](../../docs/backup-format.md)。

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
# 打印旧版五成员备份的脱敏结构摘要（不输出书源/书架具体值）
legado-backup inspect /path/to/backup.zip

# 按 Python 参考引擎口径汇总规则字符串特征（非服务端兼容性结论）
legado-backup source-report /path/to/backup.zip

# 将备份解析写入旧版设备端状态目录（当前插件/服务端不消费）
legado-backup materialize /path/to/backup.zip /path/to/output-dir
```
