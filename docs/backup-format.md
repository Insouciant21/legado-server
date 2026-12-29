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

- **书源与分组**：书源身份取 `bookSourceUrl`（也接受 `sourceUrl`、`url` 别名，见 `SourceCodec.parse`），
  既不允许缺字段也不允许空白。普通 JSON/网络/订阅导入（`importSources(..., applyGroups = false)`）
  只填补已有书源为空的 `source_group`，不覆盖用户已设分组；备份导入（`applyGroups = true`）则以备份为准
  覆盖 `source_group`（含备份中的空分组）。解析失败的书源（含缺 `bookSourceUrl`）单条跳过不阻断整批：
  预览在 `BackupImportPreview.errors` 中返回逐条错误文本，正式导入 `BackupImportSummary` 只返回成功/更新计数
  而不携带错误明细。
- **书架解析与本地书过滤**：`parseShelf` 先跳过 `origin` 空白、`bookUrl` 空白或
  `SourceCodec.normalizeSourceId(origin)` 为空白的条目。随后按 `ShelfKind.isLocalBook` 过滤本地书
  （满足任一即判为 `ShelfKind.LOCAL`：`bookUrl` 以 `content://` 或 `file://` 开头（忽略大小写）、`origin`
  以 `webDav::` 或 `loc_book` 开头（含本服务自身导入本地书使用的 `loc_book` 虚拟来源）、或 `type` 去空白后
  等于 `"264"`）。其余在线文字书、漫画和有声书全部保留，类型由 `ShelfKind` / 书源 `bookSourceType` 回填确定。
- **书架分组与书签**：只保留本次导入的非本地书架实际引用到的 `bookGroup.json` 分组。书签（`bookmark.json`，
  自身要求 `bookName` 非空白）按 `name` 和 `author`（两侧的 `null` 都归一化为空字符串 `""`）匹配非本地书架
  条目——因此书签和书架记录都没有作者时也会匹配成功；匹配不上的书签跳过并计入 `bookmarksSkipped`。
- **阅读进度**：落库来源仅为书架条目的 `durChapterIndex`（`chapterIndex`）和 `durChapterPos`
  （`chapterPos`），不读 `durChapterTime` 决定是否生成进度（`durChapterTime` 仅作 `updated_at` 时间戳，
  为空时用当前时间），也**不读取** `readRecord.json` / `readRecordDetail.json` / `readRecordSession.json`。
  仅当 `chapterIndex > 0 || chapterPos > 0` 时写入 `reading_progress`：例如文字书 `durChapterIndex = 0`、
  `durChapterPos = 31` 时仍会写入一条 `chapter_index = 0`、`position_started = 1` 的进度记录
  （`position_started` 由 `chapterPos > 0` 决定）。`position_ms` 仅对 `audio` 类型写入 `chapterPos`
  （毫秒），文字/漫画写 `NULL`。

## 预览与导入的关系

`BackupImporter.preview()` 与 `BackupImporter.import()` 共用同一个 `parseBackup()` 解析和本地书过滤逻辑，
预览不写数据库、不补抓封面。预览中的数量表示解析后可交给导入器的记录数，不代表最终新增或更新的行数；
实际入库结果以数据库 `import*` 系列方法（去重、更新已有条目）统计后汇总成的 `BackupImportSummary` 为准。

---

注：早期「Kindle 设备端本地导入五成员备份并生成 `<data>/legado/state/`」的设计文档与旧目录树说明
可从 Git 历史查阅。仓库内 `tools/backup-cli/` 的离线工具仍基于那套历史五成员模型，与本服务端导入器不同
（其 README 已单独说明），不要混用两套导入契约。
