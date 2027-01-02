local DataStorage = require("datastorage")
local InputContainer = require("ui/widget/container/inputcontainer")
local UIManager = require("ui/uimanager")
local InfoMessage = require("ui/widget/infomessage")
local InputDialog = require("ui/widget/inputdialog")
local MenuPage = require("legado_server/menu_page")
local ConfirmBox = require("ui/widget/confirmbox")
local NetworkMgr = require("ui/network/manager")
local Background = require("legado_server/background")
local Store = require("legado_server/store")
local Client = require("legado_server/client")
local Discovery = require("legado_server/discovery")
local Reader = require("legado_server/reader")
local logger = require("logger")
local json = require("rapidjson")
local time = require("ui/time")
local T = require("ffi/util").template
local _ = require("gettext")

local Plugin = InputContainer:extend{ name = "legado_server", is_doc_only = false }
local AUTO_RETRY_INTERVAL = 30
local SYNC_META_PERSIST_INTERVAL = 60 * 60
local REDISCOVERY_COOLDOWN = 5 * 60
-- KOReader recreates the plugin when switching between the reader and file
-- manager. Keep one schedule and one worker for the entire KOReader process.
local automatic_tasks = {
    sync = { interval = 5 * 60, setting = "auto_sync" },
}
local active_plugin
local active_worker = nil
local active_bookshelf = nil
local network_generation = 0
local prompted_book_updates = {}
local prompted_remote_progress = {}
local active_remote_prompt = nil
local pending_remote_prompt_book = nil

local function close_active_remote_prompt()
    if active_remote_prompt and active_remote_prompt.widget then
        UIManager:close(active_remote_prompt.widget)
    end
    active_remote_prompt = nil
end

local function format_duration(seconds)
    seconds = math.max(0, math.floor(tonumber(seconds) or 0))
    if seconds < 60 then return T(_("%1s"), seconds) end
    if seconds < 3600 then
        local minutes = math.floor(seconds / 60)
        local rem = seconds % 60
        if rem == 0 then return T(_("%1m"), minutes) end
        return T(_("%1m %2s"), minutes, rem)
    end
    local hours = math.floor(seconds / 3600)
    local minutes = math.floor((seconds % 3600) / 60)
    return T(_("%1h %2m"), hours, minutes)
end

local function worker_elapsed_seconds(worker)
    worker = worker or active_worker
    if not worker or not worker.started_at then return 0 end
    return time.to_s(time.since(worker.started_at))
end

local function clear_automatic_failure(kind)
    local task = automatic_tasks[kind]
    if not task then return end
    task.idle_delay = nil
    task.retry_delay = nil
    task.retry_at = nil
    task.last_rediscovery_at = nil
    task.consecutive_failures = 0
    task.last_error = nil
    task.last_skip_reason = nil
end

local function cancel_automatic(task)
    if task.callback then
        UIManager:unschedule(task.callback)
        task.callback = nil
    end
end

local function finish_automatic(kind, result, worker_generation)
    local task = automatic_tasks[kind]
    if type(result) == "table" and result.cancelled then
        logger.info("Legado server background", kind, "cancelled by user")
        if active_plugin then active_plugin:scheduleAutomatic(kind, task.interval) end
        return
    end
    local delay = task.interval
    if result and result.ok then
        local previous = task.idle_delay or task.interval
        local recovered_from_failure = (task.consecutive_failures or 0) > 0
        clear_automatic_failure(kind)
        if type(result.synced_at) == "string" and result.synced_at ~= "" then
            task.last_sync_at = result.synced_at
        end
        if active_plugin and active_bookshelf then
            active_plugin:refreshOpenBookshelf()
        end
        if active_plugin and not active_plugin.suspended
                and (result.changed == true or recovered_from_failure) then
            active_plugin:handleBackgroundSyncUpdate(result)
        end
        if result.idle and active_plugin and not active_plugin.ui.document then
            delay = math.min(previous + task.interval, 15 * 60)
            task.idle_delay = delay
        end
    else
        task.idle_delay = nil
        delay = math.min(task.interval, (task.retry_delay or AUTO_RETRY_INTERVAL / 2) * 2)
        task.retry_delay = delay
        task.retry_at = time.now() + time.s(delay)
        task.consecutive_failures = (task.consecutive_failures or 0) + 1
        if type(result) == "table" and result.rediscovery_tried == true
                and worker_generation == network_generation then
            task.last_rediscovery_at = time.now()
        end
        task.last_error = type(result) == "table" and {
            code = result.code,
            message = result.message,
            status = result.status,
            server_url = result.server_url,
            rediscovery_tried = result.rediscovery_tried,
        } or { message = tostring(result or "") }
        logger.warn("Legado server background", kind, "failed (#" .. tostring(task.consecutive_failures) .. "):",
            tostring(task.last_error.code or "unknown"),
            tostring(task.last_error.message or ""),
            "server:", tostring(task.last_error.server_url or ""),
            "retry in", delay, "seconds")
    end
    if active_plugin then active_plugin:scheduleAutomatic(kind, delay) end
end

local function local_device_name()
    local loaded, Device = pcall(require, "device")
    if loaded and Device and type(Device.getModel) == "function" then
        local called, model = pcall(Device.getModel, Device)
        if called and type(model) == "string" and model ~= "" then
            return ("Kindle " .. model):sub(1, 100)
        end
    end
    return "Kindle"
end

local function parse_utc_like(value)
    if type(value) ~= "string" then return nil end
    local year, month, day, hour, minute, second =
        value:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)")
    if not year then return nil end
    if not value:match("Z$") then return nil end
    return os.time({
        year = tonumber(year), month = tonumber(month), day = tonumber(day),
        hour = tonumber(hour), min = tonumber(minute), sec = tonumber(second),
        isdst = false,
    })
end

local function local_epoch_from_utc(value)
    local as_local = parse_utc_like(value)
    if not as_local then return nil end
    local utc_ref = os.date("!*t", as_local)
    utc_ref.isdst = false
    local offset = os.difftime(as_local, os.time(utc_ref))
    return as_local + offset
end

local function format_relative_time(utc_iso, now_utc_like)
    local ts = parse_utc_like(utc_iso)
    if not ts then return nil end
    local now_ts = now_utc_like or parse_utc_like(os.date("!%Y-%m-%dT%H:%M:%SZ"))
    if not now_ts then return nil end
    local diff = os.difftime(now_ts, ts)
    if diff < 0 then diff = 0 end
    if diff < 60 then return _("Just now") end
    if diff < 3600 then return T(_("%1m ago"), math.floor(diff / 60)) end
    if diff < 86400 then return T(_("%1h ago"), math.floor(diff / 3600)) end
    if diff < 172800 then return _("Yesterday") end
    if diff < 7 * 86400 then return T(_("%1d ago"), math.floor(diff / 86400)) end
    local local_ts = local_epoch_from_utc(utc_iso)
    return local_ts and os.date("%Y-%m-%d", local_ts) or utc_iso:sub(1, 10)
end

local function format_bytes(bytes)
    bytes = tonumber(bytes)
    if not bytes or bytes < 0 then return nil end
    if bytes < 1024 then return T(_("%1 B"), math.floor(bytes)) end
    if bytes < 1024 * 1024 then return T(_("%1 KiB"), string.format("%.1f", bytes / 1024)) end
    return T(_("%1 MiB"), string.format("%.2f", bytes / (1024 * 1024)))
end

local function sync_meta_persist_due(persisted_at, current_at)
    local previous = parse_utc_like(persisted_at)
    local current = parse_utc_like(current_at)
    if not previous or not current then return true end
    local elapsed = os.difftime(current, previous)
    return elapsed < 0 or elapsed >= SYNC_META_PERSIST_INTERVAL
end

local function effective_last_sync_at(persisted)
    local live = automatic_tasks.sync.last_sync_at
    if type(persisted) ~= "string" or persisted == "" then return live end
    if type(live) ~= "string" or live == "" then return persisted end
    return live > persisted and live or persisted
end

local function display_sync_time(value)
    if type(value) ~= "string" or value == "" then return _("Never") end
    local year, month, day, hour, minute, second =
        value:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.?%d*Z$")
    if year then
        local as_local = os.time({
            year = tonumber(year), month = tonumber(month), day = tonumber(day),
            hour = tonumber(hour), min = tonumber(minute), sec = tonumber(second),
            isdst = false,
        })
        if as_local then
            local utc_ref = os.date("!*t", as_local)
            utc_ref.isdst = false
            local offset = os.difftime(as_local, os.time(utc_ref))
            return os.date("%Y-%m-%d %H:%M:%S", as_local + offset)
        end
    end
    return value:gsub("T", " "):gsub("Z$", "")
end

local function display_percent(value)
    return math.max(0, math.min(100, math.floor((tonumber(value) or 0) * 100 + 0.5)))
end

local function normalize_error(value)
    if type(value) == "table" then return value end
    if type(value) ~= "string" or value == "" then return nil end
    local lower = value:lower()
    local http_status = value:match("HTTP (%d+)")
    if http_status then
        return { code = "http_error", status = tonumber(http_status), message = value }
    end
    if lower:find("server connection failed", 1, true)
            or lower:find("timed out", 1, true)
            or lower:find("timeout", 1, true)
            or lower:find("connection refused", 1, true)
            or lower:find("unreachable", 1, true)
            or lower:find("https", 1, true)
            or lower:find("trusted ca", 1, true)
            or lower:find("exceeds size limit", 1, true) then
        return { code = "network_error", message = value }
    end
    return { message = value }
end

local function network_reason_short(raw)
    local lower = tostring(raw or ""):lower()
    if lower:find("timeout", 1, true) or lower:find("timed out", 1, true) then
        return _("Timeout")
    end
    if lower:find("refused", 1, true) then
        return _("Connection refused")
    end
    if lower:find("unreachable", 1, true) or lower:find("no route", 1, true) then
        return _("Host unreachable")
    end
    if lower:find("closed", 1, true) then
        return _("Connection closed")
    end
    if lower:find("certificate", 1, true) or lower:find("handshake", 1, true)
            or lower:find("https", 1, true) or lower:find("tls", 1, true)
            or lower:find("ca bundle", 1, true) or lower:find("sni", 1, true) then
        return _("HTTPS error")
    end
    if lower:find("size limit", 1, true) then
        return _("Response too large")
    end
    return _("Network error")
end

local function network_reason_detail(raw)
    local lower = tostring(raw or ""):lower()
    if lower:find("timeout", 1, true) or lower:find("timed out", 1, true) then
        return _("Connection timed out. Check that the server is running, on the same LAN, and not blocked by a firewall.")
    end
    if lower:find("refused", 1, true) then
        return _("Connection refused. Check that the Legado server is running and listening on this port.")
    end
    if lower:find("unreachable", 1, true) or lower:find("no route", 1, true) then
        return _("Host unreachable. Check the Kindle Wi-Fi connection and LAN routing.")
    end
    if lower:find("closed", 1, true) then
        return _("The server closed the connection unexpectedly.")
    end
    if lower:find("certificate", 1, true) or lower:find("handshake", 1, true)
            or lower:find("https", 1, true) or lower:find("tls", 1, true)
            or lower:find("ca bundle", 1, true) or lower:find("sni", 1, true) then
        return _("HTTPS/TLS verification or handshake failed.")
    end
    if lower:find("size limit", 1, true) then
        return _("The server response exceeded the local size limit.")
    end
    return nil
end

local function short_error_label(value)
    local err = normalize_error(value)
    if not err then return _("Retry needed") end
    local code = err.code
    if code == "network_error" then return network_reason_short(err.message) end
    if code == "device_revoked" then return _("Device revoked") end
    if code == "device_unauthorized" then return _("Auth failed") end
    if code == "not_paired" then return _("Not paired") end
    if code == "http_error" then
        return err.status and T(_("HTTP %1"), err.status) or _("HTTP error")
    end
    if code == "epub_failed" or code == "bundle_failed" then
        return _("Download failed")
    end
    if code == "local_write_failed" or code == "local_state_invalid" then
        return _("Storage error")
    end
    if code == "worker_start_failed" or code == "worker_result_missing" then
        return _("Worker error")
    end
    return _("Retry needed")
end

local function localize_local_error(message)
    if message == "published book is not available locally" then
        return _("This book is not available locally. Sync with the server first.")
    end
    if message == "chapter has not been downloaded by the server" then
        return _("This chapter has not been cached on the server yet.")
    end
    if message == "chapter content is not available locally; sync first" then
        return _("This chapter is not downloaded locally yet. Sync with the server first.")
    end
    if message == "local chapter checksum mismatch" then
        return _("Local chapter data failed checksum verification. Try syncing again.")
    end
    return nil
end

local function format_progress_message(message, server_url)
    if type(server_url) == "string" and server_url ~= "" then
        return T(_("%1\nServer: %2\n\nTap screen to cancel"), message, server_url)
    end
    return T(_("%1\n\nTap screen to cancel"), message)
end

function Plugin:notifyToast(text, timeout)
    local ok, Notification = pcall(require, "ui/widget/notification")
    if ok and type(Notification) == "table" and type(Notification.new) == "function" then
        UIManager:show(Notification:new{
            text = tostring(text),
            timeout = timeout or 2.5,
        })
    end
end

local function same_nullable(store, left, right)
    if store:is_null(left) and store:is_null(right) then return true end
    return left == right
end

local function current_local_base_version(store, session, progress_snapshot)
    local book_id = session.book_id
    local pending = progress_snapshot and progress_snapshot.pending and progress_snapshot.pending[book_id]
    if type(pending) == "table" and pending.binding_version == session.binding_version then
        local anchor = type(pending.wire) == "table"
            and pending.wire.original_base_progress_version or pending.base_progress_version
        if not store:is_null(anchor) and type(anchor) == "string" and anchor ~= "" then
            return anchor
        end
        return nil
    end
    local session_base = type(session.base_progress_version) == "string"
        and session.base_progress_version ~= "" and session.base_progress_version or nil
    local version = progress_snapshot and progress_snapshot.versions and progress_snapshot.versions[book_id]
    local local_pos = progress_snapshot and progress_snapshot.positions and progress_snapshot.positions[book_id]
    if type(version) == "table" and type(version.progress_version) == "string"
            and (version.binding_version == nil or version.binding_version == session.binding_version)
            and type(local_pos) == "table" and version.device_seq == local_pos.device_seq
            and same_nullable(store, version.base_progress_version, session_base) then
        return version.progress_version
    end
    return session_base
end

function Plugin:promptRemoteProgressIfNeeded(expected_book_id, latest)
    if not self.store or self.suspended then return false end
    local session = self.reader and self.reader:session()
    if not session or type(session.book_id) ~= "string" then
        close_active_remote_prompt()
        return false
    end
    local book_id = session.book_id
    if expected_book_id and book_id ~= expected_book_id then return false end
    local progress_snapshot = self.store:progress_snapshot()
    local remote = progress_snapshot and progress_snapshot.remote_positions
        and progress_snapshot.remote_positions[book_id]
    local has_pending = progress_snapshot and progress_snapshot.pending
        and progress_snapshot.pending[book_id] ~= nil
    local acknowledged = progress_snapshot and progress_snapshot.versions
        and progress_snapshot.versions[book_id]
    local is_acknowledged = type(acknowledged) == "table"
        and type(remote) == "table"
        and acknowledged.progress_version == remote.progress_version
    local my_device_id = self.settings and self.settings.device_id
    local eligible = type(remote) == "table" and not has_pending and not is_acknowledged
        and remote.binding_version == session.binding_version
        and type(remote.progress_version) == "string" and remote.progress_version ~= ""
        and remote.progress_version ~= session.base_progress_version
        and (not my_device_id or remote.device_id ~= my_device_id)
    local differs = false
    local remote_ratio = type(remote) == "table" and tonumber(remote.chapter_progress) or 0
    if eligible then
        local measured = self.reader:measure()
        local cur_chapter_id = measured and measured.session and measured.session.chapter_id or session.chapter_id
        if remote.chapter_id ~= cur_chapter_id then
            differs = true
        elseif measured and tonumber(measured.ratio) then
            differs = math.abs(remote_ratio - tonumber(measured.ratio)) >= 0.02
        end
    end
    if active_remote_prompt and active_remote_prompt.book_id == book_id then
        if not eligible or not differs
                or active_remote_prompt.progress_version ~= remote.progress_version
                or active_remote_prompt.chapter_id ~= remote.chapter_id then
            close_active_remote_prompt()
            if not eligible or not differs then
                self.reader:page_changed()
            end
        end
    end
    if not eligible or not differs or prompted_remote_progress[book_id] == remote.progress_version then
        return false
    end
    local latest_book = type(latest) == "table" and latest or self.store:book(book_id)
    local active_is_older_epub = type(latest_book) == "table" and latest_book.epub
        and not self.store:is_null(latest_book.epub)
        and type(session.artifact_sha256) == "string"
        and (latest_book.epub.sha256 ~= session.artifact_sha256
            or (latest_book.toc_version and latest_book.toc_version ~= session.toc_version))
    local in_active_chapters = false
    local chapter_title
    if type(session.chapters) == "table" then
        for chapter_index, chapter in ipairs(session.chapters) do
            if chapter.chapter_id == remote.chapter_id then
                in_active_chapters = true
                chapter_title = chapter.title
                break
            end
        end
    end
    local stay_in_active_file = active_is_older_epub and in_active_chapters
    local requires_file_switch = active_is_older_epub and not in_active_chapters
    if requires_file_switch then
        self.store:invalidate_epub_verifications()
        if not self.store:book_epub_valid(latest_book, false) then
            return false
        end
    end
    if not chapter_title then
        local chapters = (type(latest_book) == "table" and latest_book.chapters) or {}
        for chapter_index, chapter in ipairs(chapters) do
            if chapter.chapter_id == remote.chapter_id then
                chapter_title = chapter.title
                break
            end
        end
    end
    prompted_remote_progress[book_id] = remote.progress_version
    local ch_num = (tonumber(remote.chapter_index) or 0) + 1
    local pct = display_percent(remote_ratio)
    local pos_label = chapter_title
        and T(_("Ch.%1 %2 · %3%"), ch_num, chapter_title, pct)
        or T(_("chapter %1, %2%"), ch_num, pct)
    local source_name = type(remote.device_name) == "string" and remote.device_name ~= ""
        and remote.device_name or _("another device")
    local expected_version = remote.progress_version
    local expected_chapter_id = remote.chapter_id
    local expected_binding = session.binding_version
    local prompt_text = requires_file_switch
        and T(_("Newer reading progress synced from %1:\n%2\n\nSwitch to the latest book file and jump to this position?"),
            source_name, pos_label)
        or T(_("Newer reading progress synced from %1:\n%2\n\nJump to this position?"),
            source_name, pos_label)
    -- Pause any deferred capture of an unchanged restored page while the user
    -- decides whether to jump; genuine page turns will reschedule capture.
    self.reader:cancel_capture()
    local box
    box = ConfirmBox:new{
        text = prompt_text,
        cancel_text = _("Stay here"),
        ok_text = _("Jump"),
        cancel_callback = function()
            if active_remote_prompt and active_remote_prompt.widget == box then
                active_remote_prompt = nil
            end
            if active_plugin == self and self.reader then
                self.reader:page_changed()
            end
        end,
        ok_callback = function()
            if active_remote_prompt and active_remote_prompt.widget == box then
                active_remote_prompt = nil
            end
            if active_plugin ~= self then return end
            local cur_session = self.reader and self.reader:session()
            if not cur_session or cur_session.book_id ~= book_id
                    or cur_session.binding_version ~= expected_binding then
                return
            end
            local snap = self.store and self.store:progress_snapshot()
            local cur_remote = snap and snap.remote_positions and snap.remote_positions[book_id]
            local cur_pending = snap and snap.pending and snap.pending[book_id] ~= nil
            if cur_pending or type(cur_remote) ~= "table"
                    or cur_remote.progress_version ~= expected_version
                    or cur_remote.chapter_id ~= expected_chapter_id then
                if not self:promptRemoteProgressIfNeeded(book_id) then
                    self:info(_("Reading progress has changed since this prompt appeared."))
                end
                return
            end
            local opened, open_err = self.reader:open(book_id, nil, {
                chapter_id = expected_chapter_id,
                binding_version = expected_binding,
                resume = true,
                prefer_remote = true,
                expected_progress_version = expected_version,
                stay_in_active_file = stay_in_active_file,
            })
            if not opened then self:info(self:error_text(open_err)) end
        end,
    }
    active_remote_prompt = {
        book_id = book_id,
        progress_version = expected_version,
        chapter_id = expected_chapter_id,
        widget = box,
    }
    UIManager:show(box)
    return true
end

function Plugin:handleBackgroundSyncUpdate(result)
    if not self.store or self.suspended then return end
    local session = self.reader and self.reader:session()
    if session and type(session.book_id) == "string" then
        local book_id = session.book_id
        local latest = self.store:book(book_id)
        if type(latest) == "table" and latest.epub and not self.store:is_null(latest.epub) then
            local artifact_changed = latest.binding_version ~= session.binding_version
                or (latest.toc_version and latest.toc_version ~= session.toc_version)
                or latest.epub.sha256 ~= session.artifact_sha256
            if artifact_changed then
                self.store:invalidate_epub_verifications()
            end
            if artifact_changed and self.store:book_epub_valid(latest, false) then
                local update_key = table.concat({
                    tostring(latest.binding_version or ""),
                    tostring(latest.toc_version or ""),
                    tostring(latest.epub.sha256 or ""),
                }, ":")
                if prompted_book_updates[book_id] ~= update_key then
                    prompted_book_updates[book_id] = update_key
                    local old_count = type(session.chapters) == "table" and #session.chapters or 0
                    local new_count = type(latest.chapters) == "table" and #latest.chapters or 0
                    local text
                    if old_count > 0 and new_count > old_count then
                        text = T(_("New chapters synced for \"%1\" (%2 → %3 chapters).\n\nSwitch to the latest version and keep your reading position?"),
                            latest.title, old_count, new_count)
                    else
                        text = T(_("\"%1\" has an updated book file.\n\nSwitch to the latest version and keep your reading position?"),
                            latest.title)
                    end
                    UIManager:show(ConfirmBox:new{
                        text = text,
                        cancel_text = _("Later"),
                        ok_text = _("Switch now"),
                        cancel_callback = function()
                            if active_plugin == self then
                                self:promptRemoteProgressIfNeeded(book_id, latest)
                            end
                        end,
                        ok_callback = function()
                            if active_plugin ~= self then return end
                            local cur_session = self.reader and self.reader:session()
                            local fresh = self.store and self.store:book(book_id)
                            if cur_session and cur_session.book_id == book_id and type(fresh) == "table" then
                                if cur_session.binding_version == fresh.binding_version then
                                    local measured = self.reader:measure()
                                    local keep_chapter_id = measured and measured.session
                                        and measured.session.chapter_id or cur_session.chapter_id
                                    if not self.reader:chapter_position(fresh, keep_chapter_id) then
                                        self:info(_("The current chapter is no longer in the published table of contents."))
                                        return
                                    end
                                    self.reader:close()
                                    local snap = self.store:progress_snapshot()
                                    local local_pos = snap and snap.positions and snap.positions[book_id]
                                    local keep_ratio = measured and measured.ratio
                                        or (type(local_pos) == "table" and local_pos.chapter_id == keep_chapter_id
                                            and local_pos.chapter_progress) or 0
                                    local keep_base = current_local_base_version(self.store, cur_session, snap)
                                    pending_remote_prompt_book = book_id
                                    local opened, open_err = self.reader:open(book_id, nil, {
                                        chapter_id = keep_chapter_id,
                                        binding_version = fresh.binding_version,
                                        keep_position = {
                                            chapter_progress = keep_ratio,
                                            base_progress_version = keep_base,
                                        },
                                        skip_capture = true,
                                    })
                                    if not opened then
                                        pending_remote_prompt_book = nil
                                        self:info(self:error_text(open_err))
                                    end
                                else
                                    self.reader:cancel_capture()
                                    local opened, open_err = self.reader:open(book_id, nil, {
                                        resume = true,
                                        skip_capture = true,
                                    })
                                    if not opened then self:info(self:error_text(open_err)) end
                                end
                            else
                                self:openBook(book_id)
                            end
                        end,
                    })
                    return
                end
            end
        end

        if self:promptRemoteProgressIfNeeded(book_id, latest) then
            return
        end
    end

    local epubs = tonumber(result and result.epubs) or 0
    if epubs > 0 then
        self:notifyToast(T(_("Legado: synced %1 updated books"), epubs))
    elseif result and result.library_changed == true then
        self:notifyToast(_("Legado: bookshelf and progress updated"))
    end
end

function Plugin:info(text, timeout)
    UIManager:show(InfoMessage:new{ text = tostring(text), timeout = timeout })
end

function Plugin:error_text(value)
    if type(value) == "string" then
        local localized = localize_local_error(value)
        if localized then return localized end
    end
    local err = normalize_error(value)
    if not err then return _("Unknown server operation error.") end
    local code = err.code
    local raw = type(err.message) == "string" and err.message ~= "" and err.message or nil
    local server_url = type(err.server_url) == "string" and err.server_url ~= "" and err.server_url
        or (self.settings and self.settings.server_url) or nil
    local lines = {}
    local function add_line(line)
        if type(line) == "string" and line ~= "" then lines[#lines + 1] = line end
    end

    if code == "network_error" then
        add_line(_("Cannot connect to the Legado server."))
        add_line(network_reason_detail(raw))
        if server_url then add_line(T(_("Server: %1"), server_url)) end
        if err.rediscovery_tried then
            add_line(_("Automatic LAN rediscovery also did not find this server."))
        end
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "not_paired" then return _("Pair this Kindle with the server first.") end
    if code == "device_revoked" then
        add_line(_("This Kindle pairing was revoked on the server."))
        add_line(_("Open the Server menu to forget the pairing, then pair this Kindle again."))
        return table.concat(lines, "\n")
    end
    if code == "device_unauthorized" then
        add_line(_("Server rejected this Kindle's device token."))
        add_line(_("Check device status on WebUI, or forget the pairing and pair again."))
        return table.concat(lines, "\n")
    end
    if code == "invalid_pairing_code" then
        return _("The pairing code is invalid or expired. Generate a new code in WebUI.")
    end
    if code == "pairing_rate_limited" then
        return _("Too many pairing attempts. Wait a moment and try again.")
    end
    if code == "server_identity_mismatch" then return _("The discovered server identity does not match this Kindle pairing.") end
    if code == "invalid_pairing" then return _("The server returned invalid pairing data.") end
    if code == "foreign_server" then return _("The server response points to an unpaired address.") end
    if code == "invalid_json" then
        add_line(_("The server returned invalid data."))
        if server_url then add_line(T(_("Server: %1"), server_url)) end
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "local_write_failed" then
        add_line(_("Cannot save local Kindle data."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "local_state_invalid" then
        add_line(_("The local Kindle data is invalid."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "invalid_sync" then
        add_line(_("The server returned incomplete published-book data."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "bundle_failed" then
        add_line(_("A published-book package could not be installed."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "epub_failed" then
        add_line(_("A published-book EPUB could not be installed."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "snapshot_failed" then
        add_line(_("The published bookshelf could not be updated."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "worker_start_failed" then
        add_line(_("Could not start the background worker process."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "worker_result_missing" then
        return _("The background worker exited without returning a result.")
    end
    if code == "client_error" then
        add_line(_("The server operation failed."))
        if raw then add_line(T(_("Details: %1"), raw)) end
        return table.concat(lines, "\n")
    end
    if code == "http_error" then
        add_line(err.status and T(_("The server returned HTTP %1."), err.status) or _("The server returned an HTTP error."))
        if server_url then add_line(T(_("Server: %1"), server_url)) end
        if raw and not raw:match("^server returned HTTP %d+$") then
            add_line(T(_("Details: %1"), raw))
        end
        return table.concat(lines, "\n")
    end
    if raw then
        add_line(raw)
        if err.status then add_line(T(_("HTTP status: %1"), err.status)) end
        if server_url and err.status then add_line(T(_("Server: %1"), server_url)) end
        return table.concat(lines, "\n")
    end
    return _("Unknown server operation error.")
end

function Plugin:init()
    local root = DataStorage:getDataDir() .. "/legado-server"
    if root:sub(1, 1) ~= "/" then
        root = require("libs/libkoreader-lfs").currentdir() .. "/" .. root:gsub("^%./", "")
    end
    local ok, value = pcall(Store.new, { root = root })
    if ok then
        self.store = value
        local settings, err = self.store:settings()
        self.settings, self.storage_error = settings or {}, err
        self.reader = Reader.new{
            store = self.store, ui = self.ui, device_id = self.settings.device_id,
            on_toc = function(book_id) self:showChapters(book_id) end,
            on_error = function(message) self:info(self:error_text(message)) end,
            on_progress = function()
                self:invalidateMainMenuSummary()
                automatic_tasks.sync.idle_delay = nil
                self:scheduleAutomatic("sync", automatic_tasks.sync.interval)
            end,
        }
    else
        self.storage_error = tostring(value)
    end
    active_plugin = self
    self:registerDispatcherActions()
    if self.ui.menu then self.ui.menu:registerToMainMenu(self) end
    if not automatic_tasks.sync.callback then
        self:scheduleAutomatic("sync", 5)
    elseif self.ui.document then
        self:scheduleAutomatic("sync", automatic_tasks.sync.interval)
    end
end

function Plugin:registerDispatcherActions()
    local ok, Dispatcher = pcall(require, "dispatcher")
    if not ok or type(Dispatcher) ~= "table" or type(Dispatcher.registerAction) ~= "function" then return end
    Dispatcher:registerAction("legado_open_bookshelf", {
        category = "none",
        event = "LegadoOpenBookshelf",
        title = _("Legado: My Books"),
        general = true,
    })
    Dispatcher:registerAction("legado_sync_now", {
        category = "none",
        event = "LegadoSyncNow",
        title = _("Legado: Sync Now"),
        general = true,
    })
    Dispatcher:registerAction("legado_open_chapters", {
        category = "none",
        event = "LegadoOpenChapters",
        title = _("Legado: Table of Contents"),
        reader = true,
        separator = true,
    })
end

function Plugin:onLegadoOpenBookshelf()
    self:showBooks()
    return true
end

function Plugin:onLegadoSyncNow()
    self:sync(false)
    return true
end

function Plugin:onLegadoOpenChapters()
    local session = self.reader and self.reader:session()
    if not session or not session.book_id then
        self:info(_("Open a Legado book first."))
        return true
    end
    self:showChapters(session.book_id)
    return true
end

function Plugin:addToMainMenu(items)
    items.legado_server = {
        text = _("Legado server"),
        sorting_hint = "tools",
        sub_item_table = self:getMainMenuItems(),
    }
end

-- Keep the top-level menu focused on content and routine actions. Technical
-- diagnostics live in Sync Center, while pairing commands are only shown by
-- the dynamic Server menu.
function Plugin:getMainMenuItems()
    local function action(callback)
        return { callback = callback }
    end
    local library = action(function() self:showBooks() end)
    library.text = _("My Books")
    library.text_func = function()
        return T(_("My Books · %1"), self:libraryMenuSubtitle())
    end
    local sync_now = {
        text = _("Sync Now"),
        callback = function() self:sync(false) end,
        text_func = function() return T(_("Sync Now · %1"), self:syncMenuSubtitle()) end,
    }
    local sync_center = action(function() self:showSyncCenter() end)
    sync_center.text = _("Sync Center")
    sync_center.text_func = function()
        return T(_("Sync Center · %1"), self:syncCenterMenuSubtitle())
    end
    local server = action(function() self:showServer() end)
    server.text = _("Server")
    server.text_func = function() return T(_("Server · %1"), self:serverMenuSubtitle()) end
    return { library, sync_now, sync_center, server }
end

function Plugin:invalidateMainMenuSummary()
    self.main_menu_summary = nil
end

function Plugin:mainMenuSummary()
    if self.main_menu_summary then return self.main_menu_summary end
    if not self.store then return { unavailable = true } end
    local active = self.reader and self.reader:session()
    local dashboard, err = self.store:dashboard(active and active.book_id or nil)
    if not dashboard then
        logger.warn("Legado server menu summary failed:", tostring(err))
        return { unavailable = true }
    end
    local summary = {
        library = T(_("Count: %1"), dashboard.book_count),
        server = dashboard.paired and (dashboard.server_name or _("Paired")) or _("Not paired"),
    }
    if active and dashboard.active_book then
        local progress = self.reader:reading_progress(
            dashboard.active_book, active, dashboard.progress_snapshot)
        if progress then
            summary.library = T(_("%1 books · %2%"), dashboard.book_count,
                display_percent(progress.percent))
        end
    end
    local pending = dashboard.pending_progress > 0
        and T(_("%1 pending"), dashboard.pending_progress) or nil
    local conflicts = dashboard.conflict_count > 0
        and T(_("%1 conflicts"), dashboard.conflict_count) or nil
    local sync_error = automatic_tasks.sync.last_error or dashboard.last_sync_error
    local error_badge = sync_error and T(_("Failed: %1"), short_error_label(sync_error)) or nil
    summary.sync = error_badge or conflicts or pending
        or display_sync_time(effective_last_sync_at(dashboard.last_sync_at))
    summary.sync_center = error_badge or conflicts or pending or _("Up to date")
    self.main_menu_summary = summary
    return summary
end

function Plugin:libraryMenuSubtitle()
    local summary = self:mainMenuSummary()
    return summary.unavailable and _("Unavailable") or summary.library
end

function Plugin:syncMenuSubtitle()
    if active_worker then
        return T(_("%1 (%2)"), active_worker.short_label or _("Running"), format_duration(worker_elapsed_seconds()))
    end
    local summary = self:mainMenuSummary()
    return summary.unavailable and _("Unavailable") or summary.sync
end

function Plugin:syncCenterMenuSubtitle()
    if active_worker then
        return T(_("%1 (%2)"), active_worker.short_label or _("Running"), format_duration(worker_elapsed_seconds()))
    end
    local summary = self:mainMenuSummary()
    return summary.unavailable and _("Unavailable") or summary.sync_center
end

function Plugin:serverMenuSubtitle()
    local summary = self:mainMenuSummary()
    return summary.unavailable and _("Unavailable") or summary.server
end

function Plugin:withServerClient(operation, options)
    if not self.store or self.storage_error then return nil, self.storage_error or _("Local storage is unavailable.") end
    local settings, settings_err = self.store:settings()
    if not settings then return nil, settings_err end
    if not settings.server_url or not settings.device_token then return nil, _("Pair this Kindle with the server first.") end
    local function client_for(current)
        return Client.new{
            server_url = current.server_url,
            server_id = current.server_id,
            server_name = current.server_name,
            discovery_port = current.discovery_port,
            device_id = current.device_id,
            device_token = current.device_token,
            store = self.store,
        }
    end
    local result, err = operation(client_for(settings))
    local allow_rediscovery = type(options) ~= "table" or options.allow_rediscovery ~= false
    if result or type(err) ~= "table" or err.code ~= "network_error" or not settings.server_id
            or not allow_rediscovery then
        if type(err) == "table" and not err.server_url then err.server_url = settings.server_url end
        return result, err
    end

    local server = Discovery.find_server(settings.server_id, {
        timeout = 1.5,
        port = settings.discovery_port,
    })
    if not server or server.server_url == settings.server_url then
        err.server_url = err.server_url or settings.server_url
        err.rediscovery_tried = true
        return result, err
    end
    local saved, save_err = self.store:update_settings(function(current)
        current.server_url = server.server_url
        current.server_name = server.server_name
        current.discovery_port = server.discovery_port
    end)
    if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
    logger.info("Legado server rediscovered at", server.server_url)
    return operation(client_for(saved))
end

function Plugin:notifyWorkerBusy(on_cancelled)
    local worker = active_worker
    if not worker then
        if on_cancelled then on_cancelled() end
        return
    end
    local elapsed = format_duration(worker_elapsed_seconds(worker))
    local label = worker.label or _("Server operation")
    if worker.automatic and worker.handle and type(worker.handle.cancel) == "function" then
        local text
        if type(worker.server_url) == "string" and worker.server_url ~= "" then
            text = T(_("A background task is currently running:\n%1 (elapsed %2)\nServer: %3\n\nIf the server is unreachable, it may be waiting for a connection timeout."),
                label, elapsed, worker.server_url)
        else
            text = T(_("A background task is currently running:\n%1 (elapsed %2)\n\nIf the server is unreachable, it may be waiting for a connection timeout."),
                label, elapsed)
        end
        UIManager:show(ConfirmBox:new{
            text = text,
            cancel_text = _("Keep waiting"),
            ok_text = _("Stop background task"),
            ok_callback = function()
                if active_worker == worker and worker.handle and worker.handle.cancel then
                    worker.handle.cancel()
                end
                if on_cancelled then
                    on_cancelled()
                else
                    self:info(T(_("Stopped background task: %1"), label), 2)
                end
            end,
        })
        return
    end
    if type(worker.server_url) == "string" and worker.server_url ~= "" then
        self:info(T(_("Another server operation is already running:\n%1 (elapsed %2)\nServer: %3"),
            label, elapsed, worker.server_url))
    else
        self:info(T(_("Another server operation is already running:\n%1 (elapsed %2)"),
            label, elapsed))
    end
end

function Plugin:run(message, task, finished, options)
    local automatic_kind, label, short_label, server_url
    if type(options) == "table" then
        automatic_kind = options.automatic_kind
        label = options.label
        short_label = options.short_label
        server_url = options.server_url
    else
        automatic_kind = options
    end
    label = label or message
    short_label = short_label or _("Running")
    if server_url == nil and self.settings and self.settings.server_url then
        server_url = self.settings.server_url
    end
    local function run_task()
        local called, result, err = pcall(task)
        if called and result then return { ok = true, result = result } end
        return {
            ok = false,
            code = type(err) == "table" and err.code or nil,
            status = type(err) == "table" and err.status or nil,
            server_url = type(err) == "table" and err.server_url or nil,
            rediscovery_tried = type(err) == "table" and err.rediscovery_tried or nil,
            message = type(err) == "table" and err.message or tostring(err or result),
        }
    end
    local function finish(result, worker_generation)
        active_worker = nil
        if active_plugin then
            if result and result.ok and active_plugin.store then
                active_plugin.store:invalidate_epub_verifications()
                local reloaded = active_plugin.store:settings()
                if reloaded then active_plugin.settings = reloaded end
            end
            active_plugin:invalidateMainMenuSummary()
        end
        for kind, scheduled in pairs(automatic_tasks) do
            if scheduled.waiting then
                scheduled.waiting = nil
                if active_plugin then active_plugin:scheduleAutomatic(kind, 1) end
            end
        end
        if automatic_kind then
            finish_automatic(automatic_kind, result, worker_generation)
        elseif result and active_plugin == self then
            if not result.ok then
                self:info(self:error_text(result))
            elseif finished then
                finished(result.result)
            end
        end
    end
    local function execute()
        if self ~= active_plugin or self.suspended then return end
        if active_worker then
            if not automatic_kind then
                self:notifyWorkerBusy(function()
                    self:run(message, task, finished, options)
                end)
            end
            return
        end
        local worker_generation = network_generation
        local worker = {
            kind = automatic_kind or "manual",
            label = label,
            short_label = short_label,
            automatic = automatic_kind ~= nil,
            started_at = time.now(),
            network_generation = worker_generation,
            server_url = server_url ~= false and server_url or nil,
        }
        active_worker = worker
        self:invalidateMainMenuSummary()
        if self.reader then
            local saved, err = self.reader:close(automatic_kind ~= nil)
            if automatic_kind and saved == nil then
                logger.warn("Legado server could not save local reading progress:", tostring(err))
            end
        end
        if automatic_kind then
            worker.handle = Background.run(run_task, function(result)
                finish(result, worker_generation)
            end)
            return
        end
        local Trapper = require("ui/trapper")
        local progress_text = format_progress_message(message, worker.server_url)
        Trapper:wrap(function()
            local completed, payload = Trapper:dismissableRunInSubprocess(function()
                return json.encode(run_task())
            end, progress_text, true)
            if not completed then
                finish(nil)
                if active_plugin == self then
                    self:info(T(_("Cancelled: %1"), label), 2)
                end
                return
            end
            local decoded, result = pcall(json.decode, payload or "")
            if not decoded or type(result) ~= "table" then
                result = { ok = false, message = _("Server operation returned no result.") }
            end
            finish(result)
        end)
    end
    if active_worker then
        if not automatic_kind then
            self:notifyWorkerBusy(function()
                self:run(message, task, finished, options)
            end)
        end
        return false
    end
    if automatic_kind then
        execute()
    else
        NetworkMgr:runWhenConnected(execute)
    end
    return true
end

function Plugin:autoSyncEnabled()
    return self.settings ~= nil and self.settings.auto_sync ~= false
end

function Plugin:setAutoSync(enabled)
    if not self.store then self:info(self.storage_error); return end
    local saved, err = self.store:update_settings(function(settings)
        settings.auto_sync = enabled == true
    end)
    if not saved then self:info(err); return end
    self.settings = saved
    self:invalidateMainMenuSummary()
    if enabled then
        self:scheduleAutomatic("sync", 1)
    else
        cancel_automatic(automatic_tasks.sync)
    end
end

function Plugin:isNetworkReady()
    local called, value = pcall(NetworkMgr.isConnected, NetworkMgr)
    if called and value == true then return true end

    -- KOReader can miss the initial connectivity event when Wi-Fi was already
    -- connected before KOReader launched. Fall back to the kernel's live
    -- interface and routing state without asking NetworkMgr to enable Wi-Fi.
    local interface = "wlan0"
    local name_called, value_name = pcall(NetworkMgr.getNetworkInterfaceName, NetworkMgr)
    if name_called and type(value_name) == "string" and value_name ~= "" then
        interface = value_name
    end
    local state_file = io.open("/sys/class/net/" .. interface .. "/operstate", "r")
    if not state_file then return false end
    local state = (state_file:read("*l") or ""):gsub("%s+$", "")
    state_file:close()
    if state ~= "up" then return false end
    local routes = io.open("/proc/net/route", "r")
    if not routes then return false end
    for line in routes:lines() do
        local route_interface, destination, gateway, flags = line:match(
            "^(%S+)%s+(%S+)%s+(%S+)%s+(%S+)")
        if route_interface == interface and destination == "00000000"
                and tonumber(flags, 16) and bit.band(tonumber(flags, 16), 1) ~= 0 then
            routes:close()
            return true
        end
    end
    routes:close()
    return false
end

function Plugin:canScheduleAutomatic(kind)
    return self == active_plugin and not self.suspended and not self.storage_error
        and self.settings and self.settings.server_url and self.settings.device_token
        and self.settings[automatic_tasks[kind].setting] ~= false
end

function Plugin:scheduleAutomatic(kind, delay, replace)
    if not self:canScheduleAutomatic(kind) then return end
    local task = automatic_tasks[kind]
    local when = time.now() + time.s(delay)
    if task.retry_at and when < task.retry_at then when = task.retry_at end
    if not replace and task.callback and task.when <= when then return end
    cancel_automatic(task)
    -- unschedule() takes the original callback, not schedule()'s return value.
    task.when = when
    task.callback = function()
        task.callback = nil
        if active_plugin then active_plugin:runAutomatic(kind) end
    end
    UIManager:schedule(when, task.callback)
end

function Plugin:runAutomatic(kind)
    if not self:canScheduleAutomatic(kind) then return end
    local task = automatic_tasks[kind]
    local retry_at = task.retry_at
    if retry_at and time.now() < retry_at then
        self:scheduleAutomatic(kind, 0)
        return
    end
    task.retry_at = nil
    if active_worker then
        task.waiting = true
        return
    end
    if not self:isNetworkReady() then
        task.last_skip_reason = "offline"
        task.offline_delay = math.min((task.offline_delay or AUTO_RETRY_INTERVAL / 2) * 2, task.interval)
        self:scheduleAutomatic(kind, task.offline_delay)
        return
    end
    task.last_skip_reason = nil
    task.offline_delay = nil
    self:sync(true)
end

local function append_progress_summary(lines, counts, conflicts)
    if counts.applied > 0 then
        lines[#lines + 1] = T(_("Reading progress uploaded: %1"), counts.applied)
    end
    if counts.duplicate > 0 then
        lines[#lines + 1] = T(_("Reading progress already on server: %1"), counts.duplicate)
    end
    if counts.rejected > 0 then
        lines[#lines + 1] = T(_("Reading progress rejected by server: %1"), counts.rejected)
    end
    if counts.conflict > 0 then
        lines[#lines + 1] = T(_("Reading progress events in conflict: %1"), counts.conflict)
    end
    if conflicts > 0 then
        lines[#lines + 1] = T(_("%1 reading progress conflicts need attention (resolve in Sync Center)."), conflicts)
    end
end

function Plugin:sync(automatic)
    local last_rediscovery = automatic_tasks.sync.last_rediscovery_at
    local allow_rediscovery = not automatic or not last_rediscovery
        or time.to_s(time.since(last_rediscovery)) >= REDISCOVERY_COOLDOWN
    self:run(_("Syncing bookshelf and reading progress…"), function()
        local synced, sync_err = self:withServerClient(function(client)
            return client:sync_all({ automatic = automatic == true })
        end, { allow_rediscovery = allow_rediscovery })
        if not synced then
            if self.store then
                self.store:record_sync_result(type(sync_err) == "table" and sync_err.message or tostring(sync_err), nil)
            end
            return nil, sync_err
        end
        local synced_at = os.date("!%Y-%m-%dT%H:%M:%SZ")
        local idle = synced.changed == false and synced.progress_sent == 0 and synced.conflict_count == 0
            and synced.progress and synced.progress.rejected == 0 and synced.progress.conflict == 0
        local should_persist = not automatic or not idle or synced.had_sync_error
            or synced.conflicts_checked
            or not synced.last_sync_at
            or sync_meta_persist_due(synced.last_sync_at, synced_at)
        if should_persist then
            local saved, save_err = self.store:record_sync_result(nil, synced.conflicts, synced_at)
            if not saved then
                return nil, { code = "local_write_failed", message = save_err, retryable = true }
            end
            if synced.conflict_check_needed and synced.conflicts_checked then
                pcall(self.store.clear_conflict_check_needed, self.store)
            end
            if synced.conflicts_checked and type(synced.conflicts) == "table" then
                pcall(self.store.prune_resolved_conflict_receipts, self.store, synced.conflicts)
            end
        end
        synced.synced_at = synced_at
        return synced
    end, function(result)
        clear_automatic_failure("sync")
        if type(result.synced_at) == "string" and result.synced_at ~= "" then
            automatic_tasks.sync.last_sync_at = result.synced_at
        end
        self:invalidateMainMenuSummary()
        self:refreshOpenBookshelf()
        local lines = {}
        local epubs = tonumber(result.epubs) or 0
        if result.changed or epubs > 0 then
            if epubs > 0 then
                lines[#lines + 1] = T(_("Sync complete. Bookshelf updated (%1 EPUBs downloaded)."), epubs)
            else
                lines[#lines + 1] = _("Sync complete. Bookshelf updated.")
            end
        end
        append_progress_summary(lines, result.progress, result.conflict_count)
        if #lines == 0 then
            lines[1] = _("Sync complete. Bookshelf and reading progress are up to date.")
        end
        self:info(table.concat(lines, "\n"))
    end, {
        automatic_kind = automatic and "sync" or nil,
        label = automatic and _("Automatic bookshelf & progress sync") or _("Manual bookshelf & progress sync"),
        short_label = _("Syncing"),
    })
end

function Plugin:sendProgress()
    self:run(_("Sending reading progress…"), function()
        return self:withServerClient(function(client)
            local result, err = client:flush_progress()
            if not result then return nil, err end
            local conflicts, conflict_err = client:conflicts()
            if not conflicts then return nil, conflict_err end
            local saved, save_err = self.store:record_conflicts(conflicts)
            if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
            pcall(self.store.clear_conflict_check_needed, self.store)
            pcall(self.store.prune_resolved_conflict_receipts, self.store, conflicts)
            result.conflict_count = #conflicts
            return result
        end)
    end,
        function(result)
            self:invalidateMainMenuSummary()
            local lines = {}
            append_progress_summary(lines, result, result.conflict_count)
            if #lines == 0 then lines[1] = _("No pending reading progress to upload.") end
            self:info(table.concat(lines, "\n"))
        end,
        {
            label = _("Sending reading progress"),
            short_label = _("Sending progress"),
        })
end

function Plugin:automaticTaskSummary(kind, enabled)
    if not enabled then return _("Off") end
    local task = automatic_tasks[kind]
    if active_worker and active_worker.kind == kind then
        return T(_("On (running %1)"), format_duration(worker_elapsed_seconds()))
    end
    local parts = { _("On") }
    if task.last_skip_reason == "offline" then
        parts[#parts + 1] = _("waiting for Wi-Fi")
    end
    if (task.consecutive_failures or 0) > 0 then
        parts[#parts + 1] = T(_("%1 failed"), task.consecutive_failures)
    end
    local retry_at = task.retry_at or (task.last_skip_reason == "offline" and task.when)
    if task.callback and retry_at then
        local remaining = math.ceil(time.to_s(retry_at - time.now()))
        if remaining > 0 then
            parts[#parts + 1] = T(_("retry in %1"), format_duration(remaining))
        end
    end
    if #parts == 1 then return parts[1] end
    return parts[1] .. " (" .. table.concat(parts, ", ", 2) .. ")"
end

function Plugin:showSyncStatus()
    if not self.store then self:info(self.storage_error); return end
    local status, err = self.store:sync_status()
    if not status then self:info(self:error_text(err)); return end
    local settings = self.store:settings() or {}
    local lines = {}
    if active_worker then
        lines[#lines + 1] = T(_("Current task: %1 (running %2)"),
            active_worker.label or _("Server operation"),
            format_duration(worker_elapsed_seconds()))
    else
        lines[#lines + 1] = _("Current task: Idle")
    end
    if settings.server_url and settings.device_token then
        lines[#lines + 1] = T(_("Server: %1 (%2)"),
            settings.server_name or _("Legado server"), settings.server_url)
    else
        lines[#lines + 1] = _("Server: Not paired")
    end
    lines[#lines + 1] = T(_("Network: %1"),
        self:isNetworkReady() and _("Wi-Fi connected") or _("Wi-Fi not connected"))
    local last_sync_at = effective_last_sync_at(status.last_sync_at)
    lines[#lines + 1] = T(_("Last successful sync: %1"), display_sync_time(last_sync_at))
    if status.last_sync_attempt_at and status.last_sync_attempt_at ~= last_sync_at
            and (not last_sync_at or status.last_sync_attempt_at > last_sync_at) then
        lines[#lines + 1] = T(_("Last sync attempt: %1"), display_sync_time(status.last_sync_attempt_at))
    end
    lines[#lines + 1] = T(_("Pending progress: %1"), status.pending_progress)
    if status.rejected_progress > 0 then
        lines[#lines + 1] = T(_("Saved rejection receipts: %1"), status.rejected_progress)
    end
    lines[#lines + 1] = T(_("Unresolved conflicts: %1"), status.conflict_count)
    lines[#lines + 1] = T(_("Automatic synchronization: %1"),
        self:automaticTaskSummary("sync", self:autoSyncEnabled()))

    local sync_error = automatic_tasks.sync.last_error or status.last_sync_error
    if sync_error then
        lines[#lines + 1] = ""
        lines[#lines + 1] = _("Last sync error:")
        lines[#lines + 1] = self:error_text(sync_error)
    end
    self:info(table.concat(lines, "\n"))
end

function Plugin:showSyncCenter()
    if not self.store then self:info(self.storage_error); return end
    local status = self.store:sync_status()
    if not status then self:info(_("Cannot load synchronization status.")); return end
    local menu
    local items = {}
    if active_worker then
        local running_label = active_worker.label or _("Server operation")
        items[#items + 1] = {
            text = T(_("Active task: %1"), running_label),
            mandatory = T(_("Running %1"), format_duration(worker_elapsed_seconds())),
            callback = function()
                self:notifyWorkerBusy(function()
                    UIManager:close(menu)
                    self:info(T(_("Stopped background task: %1"), running_label), 2)
                    self:showSyncCenter()
                end)
            end,
        }
    end
    local sync_error = automatic_tasks.sync.last_error or status.last_sync_error
    local status_badge
    if active_worker then
        status_badge = T(_("Running %1"), format_duration(worker_elapsed_seconds()))
    elseif sync_error then
        status_badge = short_error_label(sync_error)
    else
        status_badge = display_sync_time(effective_last_sync_at(status.last_sync_at))
    end
    items[#items + 1] = {
        text = _("Sync status"),
        mandatory = status_badge,
        callback = function() self:showSyncStatus() end,
    }
    items[#items + 1] = {
        text = _("Send reading progress"),
        mandatory = status.pending_progress > 0
            and T(_("%1 pending"), status.pending_progress) or _("Up to date"),
        callback = function()
            UIManager:close(menu)
            self:sendProgress()
        end,
    }
    items[#items + 1] = {
        text = _("Reading progress conflicts"),
        mandatory = status.conflict_count > 0
            and T(_("%1 conflicts"), status.conflict_count) or _("None"),
        callback = function()
            UIManager:close(menu)
            self:showConflicts()
        end,
    }
    items[#items + 1] = {
        text = T(_("Automatic synchronization: %1"),
            self:autoSyncEnabled() and _("On") or _("Off")),
        callback = function()
            UIManager:close(menu)
            self:setAutoSync(not self:autoSyncEnabled())
            self:showSyncCenter()
        end,
    }
    menu = MenuPage:new{
        title = _("Sync Center"),
        item_table = items,
        items_per_page = 8,
    }
    UIManager:show(menu)
    return menu
end

function Plugin:showServerDetails()
    if not self.store then self:info(self.storage_error); return end
    local settings = self.store:settings()
    if not settings then self:info(_("Cannot load server pairing information.")); return end
    if not settings.server_url or not settings.device_token then
        self:info(_("This Kindle is not paired with a server."))
        return
    end
    local lines = {
        T(_("Server: %1"), settings.server_name or _("Legado server")),
        T(_("Address: %1"), settings.server_url),
        T(_("Network: %1"), self:isNetworkReady() and _("Wi-Fi connected") or _("Wi-Fi not connected")),
        T(_("Automatic synchronization: %1"), self:autoSyncEnabled() and _("On") or _("Off")),
    }
    local status = self.store:sync_status()
    local sync_error = automatic_tasks.sync.last_error or (status and status.last_sync_error)
    if sync_error then
        lines[#lines + 1] = ""
        lines[#lines + 1] = _("Last connection error:")
        lines[#lines + 1] = self:error_text(sync_error)
    end
    self:info(table.concat(lines, "\n"))
end

function Plugin:showServer()
    if not self.store then self:info(self.storage_error); return end
    local settings = self.store:settings()
    if not settings then self:info(_("Cannot load server pairing information.")); return end
    local paired = settings.server_url ~= nil and settings.device_token ~= nil
    local menu
    local items
    if paired then
        local status = self.store:sync_status()
        local sync_error = normalize_error(automatic_tasks.sync.last_error or (status and status.last_sync_error))
        local server_badge = _("Paired")
        if sync_error and (sync_error.code == "network_error"
                or sync_error.code == "device_revoked"
                or sync_error.code == "device_unauthorized") then
            server_badge = short_error_label(sync_error)
        end
        items = {
            {
                text = (settings.server_name or _("Paired server")) .. "\n" .. settings.server_url,
                mandatory = server_badge,
                callback = function() self:showServerDetails() end,
            },
            {
                text = _("Forget server pairing"),
                callback = function() self:forgetServer(menu) end,
            },
        }
    else
        items = {
            {
                text = _("Not paired"),
                mandatory = _("Pairing required"),
            },
            {
                text = _("Find server on LAN"),
                callback = function()
                    UIManager:close(menu)
                    self:findServer()
                end,
            },
            {
                text = _("Pair manually"),
                callback = function()
                    UIManager:close(menu)
                    self:showPairing()
                end,
            },
        }
    end
    menu = MenuPage:new{
        title = _("Server"),
        item_table = items,
        items_per_page = 8,
        items_max_lines = 3,
    }
    UIManager:show(menu)
    return menu
end

local function conflict_position_text(position, chapter_titles, now_utc, detailed)
    if type(position) ~= "table" then return _("no saved position") end
    local percent = math.max(0, math.min(100, math.floor((tonumber(position.chapter_progress) or 0) * 100 + 0.5)))
    local ch_num = (tonumber(position.chapter_index) or 0) + 1
    local title = chapter_titles and position.chapter_id and chapter_titles[position.chapter_id]
    local base = title and T(_("Ch.%1 %2, %3%"), ch_num, title, percent)
        or T(_("chapter %1, %2%"), ch_num, percent)
    if not detailed then return base end
    local extras = {}
    if type(position.device_name) == "string" and position.device_name ~= "" then
        extras[#extras + 1] = position.device_name
    end
    local rel = type(position.recorded_at) == "string"
        and format_relative_time(position.recorded_at, now_utc) or nil
    if rel then extras[#extras + 1] = rel end
    if #extras == 0 then return base end
    return base .. " (" .. table.concat(extras, " · ") .. ")"
end

function Plugin:chapterTitleMap(book_id, cache)
    if cache[book_id] ~= nil then return cache[book_id] or nil end
    local book = self.store and self.store:book(book_id)
    if type(book) ~= "table" or type(book.chapters) ~= "table" then
        cache[book_id] = false
        return nil
    end
    local titles = {}
    for chapter_index, chapter in ipairs(book.chapters) do
        if type(chapter) == "table" and chapter.chapter_id and chapter.title then
            titles[chapter.chapter_id] = chapter.title
        end
    end
    cache[book_id] = titles
    return titles
end

function Plugin:renderConflicts(conflicts)
    if type(conflicts) ~= "table" or #conflicts == 0 then
        self:info(_("There are no unresolved reading progress conflicts."))
        return
    end
    local now_utc = parse_utc_like(os.date("!%Y-%m-%dT%H:%M:%SZ"))
    local title_cache = {}
    local items = {}
    for conflict_index, conflict in ipairs(conflicts) do
        local chapter_titles = self:chapterTitleMap(conflict.book_id, title_cache)
        items[#items + 1] = {
            text = tostring(conflict.title or conflict.book_id) .. "\n" .. T(_("Server: %1 · Kindle: %2"),
                conflict_position_text(conflict.current, chapter_titles, now_utc, false),
                conflict_position_text(conflict.candidate, chapter_titles, now_utc, false)),
            conflict = conflict,
            chapter_titles = chapter_titles,
        }
    end
    local menu = MenuPage:new{
        title = _("Reading progress conflicts"),
        item_table = items,
        items_max_lines = 4,
        onMenuSelect = function(instance, item)
            UIManager:close(instance)
            local conflict = item.conflict
            local titles = item.chapter_titles
            local detail_now = parse_utc_like(os.date("!%Y-%m-%dT%H:%M:%SZ"))
            UIManager:show(ConfirmBox:new{
                text = T(_("Choose the reading position to keep.\n\nServer: %1\nKindle: %2"),
                    conflict_position_text(conflict.current, titles, detail_now, true),
                    conflict_position_text(conflict.candidate, titles, detail_now, true)),
                cancel_text = _("Keep server"),
                ok_text = _("Use Kindle"),
                cancel_callback = function() self:resolveConflict(conflict, "server") end,
                ok_callback = function() self:resolveConflict(conflict, "kindle") end,
            })
        end,
    }
    UIManager:show(menu)
    return menu
end

function Plugin:showConflicts()
    if not self.store then self:info(self.storage_error); return end
    self:run(_("Refreshing reading progress conflicts…"), function()
        return self:withServerClient(function(client)
            local conflicts, err = client:conflicts()
            if not conflicts then return nil, err end
            local saved, save_err = self.store:record_conflicts(conflicts)
            if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
            pcall(self.store.clear_conflict_check_needed, self.store)
            pcall(self.store.prune_resolved_conflict_receipts, self.store, conflicts)
            return conflicts
        end)
    end, function(conflicts)
        self:invalidateMainMenuSummary()
        self:renderConflicts(conflicts)
    end, {
        label = _("Refreshing reading progress conflicts"),
        short_label = _("Checking conflicts"),
    })
end

function Plugin:resolveConflict(conflict, resolution)
    self:run(_("Resolving reading progress conflict…"), function()
        return self:withServerClient(function(client)
            local resolved, resolve_err = client:resolve_conflict(conflict.conflict_id, resolution)
            if not resolved then return nil, resolve_err end
            if resolution == "kindle" and type(resolved.progress) == "table" then
                local confirmed, confirm_err = self.store:confirm_resolved_progress(
                    conflict.book_id, resolved.progress, conflict.binding_version)
                if not confirmed then
                    return nil, { code = "local_write_failed", message = confirm_err, retryable = true }
                end
            end
            local synced, sync_err = client:sync()
            if not synced then return nil, sync_err end
            local conflicts, conflict_err = client:conflicts()
            if not conflicts then return nil, conflict_err end
            local saved, save_err = self.store:record_conflicts(conflicts)
            if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
            pcall(self.store.clear_conflict_check_needed, self.store)
            pcall(self.store.prune_resolved_conflict_receipts, self.store, conflicts)
            return { conflicts = conflicts, resolution = resolution }
        end)
    end, function(result)
        self:invalidateMainMenuSummary()
        self:info(_("Reading progress conflict resolved."))
        if #result.conflicts > 0 then self:renderConflicts(result.conflicts) end
    end, {
        label = _("Resolving reading progress conflict"),
        short_label = _("Resolving conflict"),
    })
end

local function normalize_utc_timestamp(value)
    if type(value) ~= "string" or value == "" then return nil end
    local base, frac = value:match("^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d)%.?(%d*)Z$")
    if not base then return value end
    return base .. "." .. (frac .. "000000000"):sub(1, 9) .. "Z"
end

local function latest_recorded_at(book_id, progress_snapshot)
    if type(progress_snapshot) ~= "table" then return nil, nil end
    local best_time
    local function consider(entry)
        local value = type(entry) == "table" and normalize_utc_timestamp(entry.recorded_at) or nil
        if value and (not best_time or value > best_time) then best_time = value end
    end
    consider(progress_snapshot.pending and progress_snapshot.pending[book_id])
    consider(progress_snapshot.positions and progress_snapshot.positions[book_id])
    consider(progress_snapshot.remote_positions and progress_snapshot.remote_positions[book_id])
    local local_pos = progress_snapshot.positions and progress_snapshot.positions[book_id]
    local local_seq = type(local_pos) == "table" and type(local_pos.device_seq) == "string"
        and local_pos.device_seq ~= "" and local_pos.device_seq or nil
    return best_time, local_seq
end

function Plugin:saveBookshelfPreferences(group, sort_mode)
    if not self.store then return end
    local current = self.settings or {}
    local group_changed = group ~= nil and group ~= current.shelf_group
    local current_sort = current.shelf_sort or "recent"
    local sort_changed = sort_mode ~= nil and sort_mode ~= current_sort
    if not group_changed and not sort_changed then return end
    local saved = self.store:update_settings(function(settings)
        if group_changed then settings.shelf_group = group end
        if sort_changed then settings.shelf_sort = sort_mode end
    end)
    if saved then self.settings = saved end
end

function Plugin:buildBookshelfGroups()
    local books, err = self.store:book_summaries()
    if not books then return nil, err end
    if #books == 0 then return nil, "empty" end
    local active = self.reader and self.reader:session()
    local active_book_id = active and active.book_id or nil
    local progress_snapshot = self.store:progress_snapshot() or false
    local synced_groups = self.store:shelf_reading_groups()
    local now_utc = parse_utc_like(os.date("!%Y-%m-%dT%H:%M:%SZ"))
    local items_by_group = { all = {}, read = {}, unread = {}, reading = {} }
    for book_index, book in ipairs(books) do
        local progress = self.reader and self.reader:reading_progress(
            book, active_book_id == book.book_id and active or false, progress_snapshot)
        local progress_text = progress
            and T(_("%1/%2 · %3%"), progress.lua_position, progress.total_chapters,
                display_percent(progress.percent)) or _("No chapters")
        local author = type(book.author) == "string" and book.author ~= "" and book.author or nil
        local last_read_at, local_seq = latest_recorded_at(book.book_id, progress_snapshot)
        local rel_time = last_read_at and format_relative_time(last_read_at, now_utc) or nil
        local subtitle_parts = {}
        if author then subtitle_parts[#subtitle_parts + 1] = author end
        if rel_time then subtitle_parts[#subtitle_parts + 1] = rel_time end
        local subtitle_text = table.concat(subtitle_parts, " · ")
        local item = {
            text = author and (book.title .. "\n" .. author) or book.title,
            title_text = book.title,
            subtitle_text = subtitle_text,
            sort_title = book.title,
            search_text = (author and (book.title .. "\n" .. author) or book.title):lower(),
            mandatory = progress_text,
            progress_percent = progress and progress.percent or 0,
            book_id = book.book_id,
            bold = active_book_id == book.book_id,
            is_active = active_book_id == book.book_id,
            last_read_at = last_read_at,
            local_seq = local_seq,
        }
        items_by_group.all[#items_by_group.all + 1] = item
        local groups = synced_groups and synced_groups[book.book_id]
        if not synced_groups then
            -- Offline shelves and older servers only provide the published TOC and position.
            local index = progress and progress.chapter_index or 0
            local total = book.chapter_count
            groups = {
                unread = index == 0 and (not progress or progress.chapter_progress == 0),
                reading = total > 0 and index > 0 and index < total - 1,
                read = total > 0 and index >= total - 1,
            }
        end
        if type(groups) == "table" then
            if groups.read then items_by_group.read[#items_by_group.read + 1] = item end
            if groups.unread then items_by_group.unread[#items_by_group.unread + 1] = item end
            if groups.reading then items_by_group.reading[#items_by_group.reading + 1] = item end
        end
    end
    return items_by_group
end

function Plugin:refreshOpenBookshelf()
    if not active_bookshelf or not self.store then return end
    local groups, err = self:buildBookshelfGroups()
    if not groups and err == "empty" then
        groups = { all = {}, read = {}, unread = {}, reading = {} }
    end
    if groups and active_bookshelf and type(active_bookshelf.updateData) == "function" then
        active_bookshelf:updateData(groups)
    end
end

function Plugin:showBookDetails(book_id)
    if not self.store then self:info(self.storage_error); return end
    local book, err = self.store:book(book_id)
    if not book then self:info(self:error_text(err)); return end
    local progress_snapshot = self.store:progress_snapshot() or false
    local progress = self.reader and self.reader:reading_progress(book, nil, progress_snapshot)
    local last_read_at = latest_recorded_at(book.book_id, progress_snapshot)
    local lines = { book.title }
    if type(book.author) == "string" and book.author ~= "" then
        lines[#lines + 1] = T(_("Author: %1"), book.author)
    end
    lines[#lines + 1] = T(_("Chapters: %1"), #(book.chapters or {}))
    if progress then
        local chapter = book.chapters and book.chapters[progress.lua_position]
        local chapter_label = chapter and chapter.title
            and T(_("%1/%2 · %3% (%4)"), progress.lua_position, progress.total_chapters,
                display_percent(progress.percent), chapter.title)
            or T(_("%1/%2 · %3%"), progress.lua_position, progress.total_chapters,
                display_percent(progress.percent))
        lines[#lines + 1] = T(_("Progress: %1"), chapter_label)
    end
    if last_read_at then
        lines[#lines + 1] = T(_("Last read: %1"), display_sync_time(last_read_at))
    end
    if type(book.epub) == "table" and not self.store:is_null(book.epub) then
        local ext = type(book.epub.file_ext) == "string" and book.epub.file_ext:upper() or "EPUB"
        local size_text = format_bytes(book.epub.size_bytes)
        lines[#lines + 1] = size_text
            and T(_("Local file: %1 (%2)"), ext, size_text)
            or T(_("Local file: %1"), ext)
    end
    self:info(table.concat(lines, "\n"))
end

function Plugin:showBookActions(item, parent_menu)
    local ButtonDialog = require("ui/widget/buttondialog")
    local dialog
    dialog = ButtonDialog:new{
        title = item.title_text or item.sort_title or item.book_id,
        buttons = {
            {
                {
                    text = _("Table of Contents"),
                    callback = function()
                        UIManager:close(dialog)
                        self:showChapters(item.book_id, parent_menu)
                    end,
                },
            },
            {
                {
                    text = _("Start from beginning"),
                    callback = function()
                        UIManager:close(dialog)
                        if parent_menu then UIManager:close(parent_menu) end
                        self:openBook(item.book_id, { from_start = true })
                    end,
                },
            },
            {
                {
                    text = _("Book details"),
                    callback = function()
                        UIManager:close(dialog)
                        self:showBookDetails(item.book_id)
                    end,
                },
            },
        },
    }
    UIManager:show(dialog)
end

function Plugin:showBooks()
    if not self.store then self:info(self.storage_error); return end
    local items_by_group, err = self:buildBookshelfGroups()
    if not items_by_group then
        if err == "empty" then
            self:info(_("No published books are stored. Publish from the WebUI and sync this Kindle."))
        else
            self:info(err)
        end
        return
    end
    local Bookshelf = require("legado_server/bookshelf")
    if active_bookshelf then
        UIManager:close(active_bookshelf)
        active_bookshelf = nil
    end
    local settings = self.settings or {}
    local menu = Bookshelf:new{
        items_by_group = items_by_group,
        selected_group = settings.shelf_group or "reading",
        using_default_group = settings.shelf_group == nil,
        sort_mode = settings.shelf_sort or "recent",
        on_sync = function() self:sync(false) end,
        on_preferences_changed = function(group, sort_mode)
            self:saveBookshelfPreferences(group, sort_mode)
        end,
        on_closed = function(instance)
            if active_bookshelf == instance then active_bookshelf = nil end
        end,
        onMenuSelect = function(instance, item)
            UIManager:close(instance)
            self:openBook(item.book_id)
        end,
        onMenuHold = function(instance, item)
            self:showBookActions(item, instance)
            return true
        end,
    }
    active_bookshelf = menu
    UIManager:show(menu)
    return menu
end

function Plugin:openBook(book_id, options)
    local opened, open_err
    if type(options) == "table" and options.from_start then
        opened, open_err = self.reader:open(book_id, 1, { from_start = true })
    else
        opened, open_err = self.reader:open(book_id, nil, { resume = true })
    end
    if not opened then self:info(self:error_text(open_err)) end
end

function Plugin:showChapters(book_id, parent_menu)
    local book, err = self.store:book(book_id)
    if not book then self:info(self:error_text(err)); return end
    if #book.chapters == 0 then self:info(_("No chapters have been published yet.")); return end
    local current = self.reader:current_position(book)
    local current_id = current and book.chapters[current].chapter_id
    local binding_version = book.binding_version
    local whole_book = book.epub ~= nil and not self.store:is_null(book.epub)
    local reverse = false
    local search_query = ""

    local function toc_title()
        if search_query ~= "" then
            return book.title .. "\n" .. T(_("Table of Contents · Filter: %1"), search_query)
        end
        if reverse then
            return book.title .. "\n" .. _("Table of Contents · Newest first")
        end
        return book.title .. "\n" .. _("Table of Contents")
    end

    local function build_items()
        local indices = search_query ~= ""
            and MenuPage.filterChapterIndices(book.chapters, search_query, reverse) or nil
        return MenuPage.chapterItems(book.chapters, current, {
            reverse = reverse,
            whole_book = whole_book,
            indices = indices,
        })
    end

    local items, visible_current = build_items()
    local menu
    local function refresh_toc(jump_to_current)
        items, visible_current = build_items()
        local target_item = (#items > 0) and (jump_to_current and visible_current or 1) or nil
        menu:switchItemTable(toc_title(), items, target_item)
    end

    local function prompt_chapter_search()
        local dialog
        local row = {
            { text = _("Cancel"), callback = function() UIManager:close(dialog) end },
        }
        if search_query ~= "" then
            row[#row + 1] = {
                text = _("Clear"),
                callback = function()
                    UIManager:close(dialog)
                    search_query = ""
                    refresh_toc(true)
                end,
            }
        end
        row[#row + 1] = {
            text = _("Search"),
            is_enter_default = true,
            callback = function()
                local value = (dialog:getInputText() or ""):match("^%s*(.-)%s*$")
                UIManager:close(dialog)
                search_query = value
                refresh_toc(search_query == "")
            end,
        }
        dialog = InputDialog:new{
            title = _("Search chapters"),
            input = search_query,
            input_hint = _("Chapter number or title"),
            buttons = { row },
        }
        UIManager:show(dialog)
        dialog:onShowKeyboard()
    end

    local function show_toc_options()
        local ButtonDialog = require("ui/widget/buttondialog")
        local dialog
        local search_row = {
            {
                text = _("Search chapters"),
                callback = function()
                    UIManager:close(dialog)
                    prompt_chapter_search()
                end,
            },
        }
        if search_query ~= "" then
            search_row[#search_row + 1] = {
                text = _("Clear search"),
                callback = function()
                    UIManager:close(dialog)
                    search_query = ""
                    refresh_toc(true)
                end,
            }
        end
        local buttons = {
            search_row,
            {
                {
                    text = reverse and _("Order: Oldest first") or _("Order: Newest first"),
                    callback = function()
                        UIManager:close(dialog)
                        reverse = not reverse
                        refresh_toc(false)
                    end,
                },
            },
        }
        if current then
            buttons[#buttons + 1] = {
                {
                    text = _("Jump to current chapter"),
                    callback = function()
                        UIManager:close(dialog)
                        if search_query ~= "" then
                            search_query = ""
                            items, visible_current = build_items()
                            menu:switchItemTable(toc_title(), items, visible_current)
                        elseif visible_current then
                            menu:onGotoPage(math.ceil(visible_current / (menu.perpage or menu.items_per_page or 12)))
                        end
                    end,
                },
            }
        end
        dialog = ButtonDialog:new{ buttons = buttons }
        UIManager:show(dialog)
    end

    menu = MenuPage:new{
        title = toc_title(),
        title_bar_left_icon = "appbar.menu",
        item_table = items,
        items_per_page = 12,
        onLeftButtonTap = function()
            show_toc_options()
            return true
        end,
        onMenuSelect = function(instance, item)
            UIManager:close(instance)
            if parent_menu then UIManager:close(parent_menu) end
            local opened, open_err = self.reader:open(book_id, nil, {
                chapter_id = item.chapter_id,
                binding_version = binding_version,
                resume = item.chapter_id == current_id,
            })
            if not opened then self:info(self:error_text(open_err)) end
        end,
    }
    UIManager:show(menu)
    return menu
end

function Plugin:prompt(title, input, hint, submitted, password)
    local dialog
    dialog = InputDialog:new{
        title = title, input = input or "", input_hint = hint, text_type = password and "password" or nil,
        buttons = { {
            { text = _("Cancel"), callback = function() UIManager:close(dialog) end },
            { text = _("OK"), is_enter_default = true, callback = function()
                local value = dialog:getInputText(); UIManager:close(dialog); submitted(value)
            end },
        } },
    }
    UIManager:show(dialog); dialog:onShowKeyboard()
end

function Plugin:pairDiscovered(server)
    self:prompt(_("Pairing code from WebUI"), "", nil, function(code)
        local valid, candidate = pcall(Client.new, {
            server_url = server.server_url,
            server_id = server.server_id,
            server_name = server.server_name,
            discovery_port = server.discovery_port,
            store = self.store,
        })
        if not valid then self:info(_("The discovered server address is invalid.")); return end
        self:run(_("Pairing Kindle…"), function()
            return candidate:pair(code, local_device_name())
        end, function()
            self.settings = self.store:settings() or {}
            self.reader.device_id = self.settings.device_id
            automatic_tasks.sync.last_sync_at = nil
            prompted_book_updates = {}
            prompted_remote_progress = {}
            pending_remote_prompt_book = nil
            close_active_remote_prompt()
            self:invalidateMainMenuSummary()
            self:info(T(_("Kindle paired with %1."), server.server_name))
            self:scheduleAutomatic("sync", 1)
        end, {
            label = _("Pairing Kindle"),
            short_label = _("Pairing"),
            server_url = server.server_url,
        })
    end, true)
end

function Plugin:showDiscoveredServers(servers)
    if type(servers) ~= "table" or #servers == 0 then
        self:info(_("No Legado server was found on this LAN.\n\nCheck that both devices are on the same Wi-Fi, the server is running with UDP port 47832 allowed, or use Pair manually instead."))
        return
    end
    local items = {}
    for server_index, server in ipairs(servers) do
        items[#items + 1] = {
            text = server.server_name .. " · " .. server.server_url,
            server = server,
        }
    end
    local menu = MenuPage:new{
        title = _("Legado servers on this LAN"),
        item_table = items,
        items_max_lines = 3,
        onMenuSelect = function(instance, item)
            UIManager:close(instance)
            self:pairDiscovered(item.server)
        end,
    }
    UIManager:show(menu)
    return menu
end

function Plugin:findServer()
    if not self.store then self:info(self.storage_error); return end
    local settings = self.store:settings() or {}
    if settings.device_id then
        self:info(_("This Kindle is already paired. The plugin will rediscover the same server automatically when its LAN address changes."))
        return
    end
    self:run(_("Looking for Legado server…"), function()
        return Discovery.scan{ timeout = 2.5 }
    end, function(servers)
        self:showDiscoveredServers(servers)
    end, {
        label = _("Searching LAN for server"),
        short_label = _("Searching LAN"),
        server_url = false,
    })
end

function Plugin:forgetServer(parent_menu)
    if active_worker then
        self:notifyWorkerBusy(function() self:forgetServer(parent_menu) end)
        return
    end
    if not self.store then self:info(self.storage_error); return end
    local settings = self.store:settings() or {}
    if not settings.device_token and not settings.device_id and not settings.server_id then
        self:info(_("This Kindle is not paired with a server."))
        return
    end
    UIManager:show(ConfirmBox:new{
        text = _("Forget the server pairing? Downloaded books and reading state will be kept on this Kindle."),
        ok_text = _("Forget"),
        ok_callback = function()
            if active_worker then
                self:notifyWorkerBusy(function() self:forgetServer(parent_menu) end)
                return
            end
            local cleared, clear_err = self.store:forget_server_pairing()
            if not cleared then self:info(self:error_text(clear_err)); return end
            settings.server_url = nil
            settings.server_id = nil
            settings.server_name = nil
            settings.device_id = nil
            settings.device_token = nil
            local saved, save_err = self.store:save_settings(settings)
            if not saved then self:info(self:error_text(save_err)); return end
            self.settings = settings
            for kind, task in pairs(automatic_tasks) do
                cancel_automatic(task)
                clear_automatic_failure(kind)
                task.last_sync_at = nil
            end
            prompted_book_updates = {}
            prompted_remote_progress = {}
            pending_remote_prompt_book = nil
            close_active_remote_prompt()
            if self.reader then self.reader.device_id = nil end
            self:invalidateMainMenuSummary()
            if parent_menu then UIManager:close(parent_menu) end
            self:info(_("Server pairing removed from this Kindle."))
            if parent_menu then self:showServer() end
        end,
    })
end

function Plugin:showPairing()
    if not self.store then self:info(self.storage_error); return end
    local settings = self.store:settings() or {}
    if settings.device_id then
        self:info(_("This local library is already paired. Reuse its existing server device token; a new pairing requires a separate local library."))
        return
    end
    self:prompt(_("Server URL"), settings.server_url, "https://reader.example.com", function(url)
        local valid, candidate = pcall(Client.new, {
            server_url = url,
            server_name = "Legado server",
            discovery_port = settings.discovery_port or 47832,
            store = self.store,
        })
        if not valid then self:info(_("Enter a complete HTTP or HTTPS server URL.")); return end
        self:prompt(_("Pairing code from WebUI"), "", nil, function(code)
            self:run(_("Pairing Kindle…"), function() return candidate:pair(code, local_device_name()) end, function()
                self.settings = self.store:settings() or {}
                self.reader.device_id = self.settings.device_id
                automatic_tasks.sync.last_sync_at = nil
                prompted_book_updates = {}
                prompted_remote_progress = {}
                pending_remote_prompt_book = nil
                close_active_remote_prompt()
                self:invalidateMainMenuSummary()
                self:info(_("Kindle paired. Sync published books to begin."))
                self:scheduleAutomatic("sync", 1)
            end, {
                label = _("Pairing Kindle"),
                short_label = _("Pairing"),
                server_url = candidate.server_url,
            })
        end, true)
    end)
end

function Plugin:onReaderReady()
    if self.reader then self.reader:ready() end
    local book_id = pending_remote_prompt_book
    if book_id then
        pending_remote_prompt_book = nil
        UIManager:nextTick(function()
            if active_plugin == self and not self.suspended then
                self:promptRemoteProgressIfNeeded(book_id)
            end
        end)
    end
end
function Plugin:onTocReset()
    if self.reader then self.reader.title_index = nil end
end
function Plugin:onPageUpdate()
    if self.reader then self.reader:page_changed() end
end
function Plugin:onPosUpdate()
    if self.reader then self.reader:page_changed() end
end
function Plugin:onSaveSettings() if self.reader and not active_worker then self.reader:capture() end end
function Plugin:onCloseDocument()
    close_active_remote_prompt()
    if self.reader and self.reader:session() then
        self.reader:close()
        self:scheduleAutomatic("sync", 4, true)
    end
end
function Plugin:onCloseWidget()
    if self.reader then self.reader:cancel_capture() end
    if self == active_plugin then active_plugin = nil end
end
function Plugin:onSuspend()
    self.suspended = true
    if self == active_plugin then
        cancel_automatic(automatic_tasks.sync)
        if active_worker and active_worker.automatic and active_worker.handle
                and type(active_worker.handle.cancel) == "function" then
            active_worker.handle.cancel()
        end
    end
    if self.reader then self.reader:close() end
end
function Plugin:onResume()
    self.suspended = false
    network_generation = network_generation + 1
    automatic_tasks.sync.offline_delay = nil
    automatic_tasks.sync.idle_delay = nil
    automatic_tasks.sync.last_rediscovery_at = nil
    self:scheduleAutomatic("sync", 2)
end
function Plugin:onNetworkConnected()
    if self ~= active_plugin then return end
    network_generation = network_generation + 1
    for kind, task in pairs(automatic_tasks) do
        task.retry_at, task.retry_delay = nil, nil
        task.idle_delay, task.offline_delay = nil, nil
        task.last_rediscovery_at = nil
        task.last_skip_reason = nil
        self:scheduleAutomatic(kind, 2)
    end
end

return Plugin
