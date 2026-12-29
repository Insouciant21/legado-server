# Android backup import boundary

本文档描述**当前服务端**的 Android Legado 备份导入边界，具体行为以
`server/src/main/kotlin/io/legado/server/BackupImporter.kt` 的实现为准。

## ZIP 成员与大小限制

服务端只识别以下 7 类顶层成员名（忽略大小写，取条目的 basename 匹配，因此支持 ZIP 内带子目录；
同名只取第一个匹配的非目录条目）：

```text
bookSource.json
replaceRule.json
bookGroup.json
bookshelf.json
bookmark.json
rssSources.json
rssStar.json
```

- 每个成员内容是 UTF-8 JSON 数组（允许 UTF-8 BOM），顶层不是数组时直接报参数错误。
- 单个识别成员展开后不能超过 **64 MiB**；ZIP 内所有非目录成员声明的展开大小总和不能超过 **256 MiB**；
  浏览器上传接口（`/api/webdav/import/upload`）还要求上传文件本身不超过 **256 MiB**、扩展名为 `.zip`。
- 其他 ZIP 成员（包括 `readConfig.json`、主题、RSS 配置之外的文件以及 `readRecord*.json` 阅读统计）
  均忽略。以上 7 类识别成员中，书源（`bookSource.json`）、替换规则（`replaceRule.json`）、书架
  （`bookshelf.json`）、RSS 源（`rssSources.json`）和 RSS 收藏（`rssStar.json`）解析出的记录
  **至少一类非空**，否则判定为无效备份包；只有分组和书签不能独立构成有效备份。

## 字段归并、过滤与关联规则

- **书源与分组**：书源按 `bookSourceUrl` 计算身份，保留原 `bookSourceGroup`（备份导入是唯一采用
  书源自带分组的入口）；解析失败的书源单条跳过并在结果中记录错误，不阻断其余书源导入。
- **书架范围**：只跳过手机本地书（`ShelfKind.LOCAL`，如 `content://`/`file://`/`webDav::` 指向手机本机
  文件的条目）。在线文字书、漫画和有声书全部保留，类型由 `ShelfKind` / 书源 `bookSourceType` 回填确定。
- **书架分组与书签**：只保留本次导入的非本地书架实际引用到的 `bookGroup.json` 分组；书签（`bookmark.json`）
  按 `bookName` 与非空 `bookAuthor` 组合匹配非本地书架条目，匹配不上的跳过并计入 `bookmarksSkipped`。
- **阅读进度**：直接取书架条目内的 `durChapterIndex`、`durChapterTime`、`durChapterPos` 等字段
  （其中 `durChapterPos` 只用于有声书），**不读取** `readRecord.json` / `readRecordDetail.json` /
  `readRecordSession.json`。

## 预览与导入的关系

`BackupImporter.preview()` 与 `BackupImporter.import()` 共用同一个 `parseBackup()` 解析和本地书过滤逻辑，
预览不写数据库、不补抓封面。预览中的数量表示解析后可交给导入器的记录数，不代表最终新增或更新的行数；
实际入库结果以数据库 `import*` 系列方法（去重、更新已有条目）返回的 `BackupImportSummary` 为准。

---

注：早期「Kindle 设备端本地导入五成员备份并生成 `<data>/legado/state/`」的设计文档与旧目录树说明
可从 Git 历史查阅。仓库内 `tools/backup-cli/` 的离线工具仍基于那套历史五成员模型，与本服务端导入器不同
（其 README 已单独说明），不要混用两套导入契约。
