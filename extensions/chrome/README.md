# Legado Server Cookie Sync 浏览器扩展

> ⚠️ **当前状态：原型代码，暂不可用（尚未完成服务端协议适配）**
>
> 现有实现调用的 `POST /api/sources/{id}/login-cookie` 接口在后端存在，但按当前服务端实现会失败：
> 1. **鉴权未适配（401/403）**：后端强制要求 `legado_session` 会话 Cookie（`SameSite=Strict`）和
>    `X-CSRF-Token` 请求头（见 `server/src/main/kotlin/io/legado/server/Auth.kt`）；扩展既未获取 CSRF
>    Token，跨域 `fetch` 也不会携带 `SameSite=Strict` 会话 Cookie。
> 2. **书源 ID 不匹配（404）**：扩展把当前标签页的 `urlObj.origin` 当作 `{id}`，而服务端书源主键是完整的
>    `bookSourceUrl`（含路径、fragment 或 `##` 注释，见 `SourceCodec.kt`），带路径的书源无法匹配。
> 3. **默认端口不一致**：`popup.html` 默认服务器地址为 `http://127.0.0.1:8080`，而
>    `server/compose.server.yml` 默认映射宿主机端口为 `28095`。
>
> 修复需要单独设计认证流程（含同站多书源选择），在适配完成前加载本扩展将无法同步 Cookie。

### 安装方法 (Chrome / Edge / 360 / Brave 等 Chromium 内核浏览器通用)

1. 打开浏览器的扩展管理页：`chrome://extensions/` 或 `edge://extensions/`
2. 开启右上角的 **「开发者模式 (Developer mode)」**
3. 点击 **「加载已解压的扩展程序 (Load unpacked)」**，选择本仓库的 `extensions/chrome/` 文件夹即可！

### 使用方法

1. 在浏览器新标签页打开任意需要登录的小说网站并完成登录；
2. 点击浏览器右上角扩展栏的「阅读服务器 Cookie 同步」图标；
3. 点击 **「一键同步 Cookie (含 HttpOnly)」**，扩展将把该站点的 Cookie (含 HttpOnly 凭据) 发送至配置的阅读服务器地址（当前版本会因上述鉴权/ID 原因返回错误提示）。
