-- V1 device protocol only. There are no management cookies, CSRF tokens,
-- source rules, or direct upstream requests in this adapter.
local TLS = require("legado_server/tls")
local Formats = require("legado_server/formats")
local time = require("ui/time")

local Client = {}
Client.__index = Client
local MAX_TRANSFER_SECONDS = 5 * 60

local function need(value, message)
    if not value then error(message or "client operation failed", 0) end
    return value
end

local function identifier(value)
    return type(value) == "string" and #value > 0 and #value <= 512
        and not value:find("[%z\1-\31\127]")
end

local function encode_query(value)
    return (value:gsub("[^%w%-._~]", function(character) return string.format("%%%02X", character:byte()) end))
end

local function checked(callback)
    local ok, value, other = pcall(callback)
    if not ok then return nil, { code = "client_error", message = tostring(value), retryable = false } end
    return value, other
end

local function origin(value)
    if type(value) ~= "string" or value:find("[%z\1-\32\127\\#]") then return nil end
    local scheme, authority = value:match("^(https?)://([^/%?#]+)")
    if not scheme or authority:find("@", 1, true) then return nil end
    return scheme:lower() .. "://" .. authority:lower()
end

local function header(headers, name)
    for key, value in pairs(headers or {}) do
        if tostring(key):lower() == name:lower() then return tostring(value) end
    end
end

local function trusted_ca()
    local paths = { os.getenv("SSL_CERT_FILE") or "", "data/ca-bundle.crt", "common/ca-bundle.crt", "common/cacert.pem" }
    for path_index, path in ipairs(paths) do
        if path ~= "" then
            local file = io.open(path, "rb")
            if file then file:close(); return path end
        end
    end
end

local function http_transport(request, sink)
    local ltn12 = require("ltn12")
    local requester = require("socket.http")
    local timeout = request.timeout or 30
    local timeout_span = time.s(timeout)
    local started = time.now()
    local deadline = started + timeout_span
    -- File transfers can outlast a normal request. Bound both stalls and
    -- total transfer time, even when the peer keeps sending tiny chunks.
    local transfer_limit = started + time.s(math.max(timeout, MAX_TRANSFER_SECONDS))
    local chunks, length = {}, 0
    local parameters = {
        url = request.url, method = request.method, headers = request.headers,
        redirect = false,
        sink = function(chunk)
            local now = time.now()
            if now > deadline then return nil, "sync request timed out" end
            if chunk then
                length = length + #chunk
                if length > request.max_bytes then return nil, "sync response exceeds size limit" end
                if sink then
                    if #chunk > 0 then deadline = math.min(now + timeout_span, transfer_limit) end
                    return sink(chunk)
                end
                chunks[#chunks + 1] = chunk
            end
            return 1
        end,
    }
    if request.body then parameters.source = ltn12.source.string(request.body) end
    if request.url:match("^https://") then
        local cafile = trusted_ca()
        if not cafile then return nil, "trusted CA bundle is unavailable" end
        -- socket.http handles framing while this create callback performs the
        -- local LuaSec chain and RFC 2818 hostname checks in tls.lua.
        parameters.create = function()
            return TLS.lazy_connect(request.url, { cafile = cafile, timeout = timeout })
        end
    end
    local previous_timeout = requester.TIMEOUT
    requester.TIMEOUT = timeout
    local called, ok, status, headers = pcall(requester.request, parameters)
    requester.TIMEOUT = previous_timeout
    if length > request.max_bytes then return nil, "sync response exceeds size limit", true end
    if not called then return nil, "server connection failed: " .. tostring(ok) end
    if not ok then return nil, "server connection failed: " .. tostring(status) end
    return { status = tonumber(status), headers = headers or {}, body = sink and nil or table.concat(chunks) }
end

function Client.new(options)
    options = options or {}
    local base = tostring(options.server_url or ""):gsub("/+$", "")
    assert(origin(base) and not base:find("?", 1, true), "a valid server URL is required")
    return setmetatable({
        server_url = base, server_origin = origin(base),
        device_id = options.device_id, device_token = options.device_token,
        server_id = options.server_id, server_name = options.server_name,
        discovery_port = options.discovery_port,
        store = options.store, json = options.json or require("rapidjson"),
        transport = options.transport or http_transport, timeout = options.timeout or 30,
    }, Client)
end

function Client:_request(method, path, payload, unauthenticated, sink, max_bytes, extra_headers)
    local url = path:match("^https?://") and path or self.server_url .. path
    if origin(url) ~= self.server_origin or url:sub(1, #self.server_url + 1) ~= self.server_url .. "/" then
        return nil, { code = "foreign_server", message = "sync URL does not belong to the paired server", server_url = self.server_url, retryable = false }
    end
    local headers = { Accept = sink and "application/zip" or "application/json", ["Accept-Encoding"] = "identity" }
    for key, value in pairs(extra_headers or {}) do headers[key] = value end
    if not unauthenticated then
        if type(self.device_token) ~= "string" or self.device_token == "" then
            return nil, { code = "not_paired", message = "pair this Kindle with the server first", retryable = false }
        end
        headers.Authorization = "Bearer " .. self.device_token
    end
    local body
    if payload then
        body = self.json.encode(payload)
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = tostring(#body)
    end
    local response, err, oversized = self.transport({
        method = method, url = url, headers = headers, body = body,
        timeout = self.timeout, redirect = false, max_bytes = max_bytes or 16 * 1024 * 1024,
    }, sink)
    if oversized then
        return nil, { code = "response_too_large", message = err, retryable = false }
    end
    if not response then return nil, { code = "network_error", message = type(err) == "string" and err or "server connection failed", server_url = self.server_url, retryable = true } end
    local status = tonumber(response.status)
    if not status or status < 200 or status >= 300 then
        local decoded, value = pcall(self.json.decode, response.body or "")
        local failure = decoded and type(value) == "table" and value.error
        if type(failure) ~= "table" then failure = { code = "http_error", message = "server returned HTTP " .. tostring(status), retryable = status and status >= 500 or false } end
        failure.status = status
        failure.server_url = self.server_url
        return nil, failure
    end
    if sink then return response end
    if status == 204 then return {} end
    local decoded, value = pcall(self.json.decode, response.body or "")
    if not decoded or type(value) ~= "table" then
        return nil, { code = "invalid_json", message = "server returned invalid JSON", server_url = self.server_url, retryable = false }
    end
    -- A large shelf response creates both a raw JSON buffer and a Lua graph.
    -- Leave small status and progress replies to normal Lua GC.
    if #(response.body or "") >= 1024 * 1024 then
        response.body = nil
        collectgarbage("collect")
    end
    return value
end

function Client:pair(pairing_code, device_name)
    return checked(function()
        local result, err = self:_request("POST", "/api/v1/devices/pair", {
            protocol_version = 1, pairing_code = pairing_code, device_name = device_name or "Kindle",
        }, true)
        if not result then return nil, err end
        if result.protocol_version ~= 1 or not identifier(result.server_id)
                or not identifier(result.device_id)
                or type(result.device_token) ~= "string" or result.device_token == "" or result.token_type ~= "Bearer" then
            return nil, { code = "invalid_pairing", message = "server returned invalid pairing data", retryable = false }
        end
        if self.server_id and result.server_id ~= self.server_id then
            return nil, { code = "server_identity_mismatch", message = "paired server identity does not match discovery", retryable = false }
        end
        if self.store then
            local cleared, clear_err = self.store:forget_server_pairing()
            if not cleared then return nil, { code = "local_write_failed", message = clear_err, retryable = true } end
            local settings, settings_err = self.store:settings()
            if not settings then return nil, { code = "local_state_invalid", message = settings_err, retryable = false } end
            settings.server_url = self.server_url
            settings.server_id = result.server_id
            settings.server_name = self.server_name or settings.server_name
            settings.discovery_port = self.discovery_port or settings.discovery_port or 47832
            settings.device_id = result.device_id
            settings.device_token = result.device_token
            local saved, save_err = self.store:save_settings(settings)
            if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
        end
        self.server_id, self.device_id, self.device_token = result.server_id, result.device_id, result.device_token
        return { server_id = result.server_id, device_id = result.device_id, paired = true }
    end)
end

function Client:download_bundle(descriptor, sink, resume_offset)
    local url = type(descriptor.url) == "string" and descriptor.url
    if not url or url:sub(1, 2) == "//" or url:find("?", 1, true) then
        return nil, "invalid bundle URL"
    end
    local absolute = url:match("^https?://") and url or self.server_url .. url
    if absolute:sub(1, #self.server_url + #"/api/v1/bundles/") ~= self.server_url .. "/api/v1/bundles/"
            or origin(absolute) ~= self.server_origin then return nil, "bundle URL does not belong to the paired server" end
    resume_offset = resume_offset or 0
    if resume_offset < 0 or resume_offset > descriptor.size_bytes then return nil, "invalid bundle resume offset" end
    local range_headers = {}
    if resume_offset > 0 then
        range_headers.Range = "bytes=" .. resume_offset .. "-"
        range_headers["If-Range"] = '"' .. descriptor.sha256 .. '"'
    end
    local result, err = self:_request("GET", absolute, nil, false, sink, descriptor.size_bytes, range_headers)
    if not result then return nil, err.message end
    if resume_offset > 0 and result.status == 200 then
        -- If-Range says the server resource no longer matches the descriptor.
        -- The caller must discard the old prefix and download a complete bundle.
        return nil, { bundle_changed = true, message = "sync bundle changed on the server" }
    end
    if result.status ~= (resume_offset > 0 and 206 or 200) then return nil, "unexpected bundle response status" end
    if resume_offset > 0 then
        local expected_range = "bytes " .. resume_offset .. "-" .. (descriptor.size_bytes - 1) .. "/" .. descriptor.size_bytes
        if header(result.headers, "Content-Range") ~= expected_range then
            return nil, "bundle Content-Range does not match its descriptor"
        end
    end
    if header(result.headers, "ETag") ~= '"' .. descriptor.sha256 .. '"' then return nil, "bundle ETag does not match its immutable hash" end
    return true
end

function Client:download_book_epub(book_id, descriptor, sink, resume_offset)
    need(identifier(book_id), "invalid published book identity")
    local url = type(descriptor) == "table" and descriptor.url
    if not url or url:sub(1, 2) == "//" or url:find("?", 1, true) then
        return nil, "invalid published EPUB URL"
    end
    local absolute = url:match("^https?://") and url or self.server_url .. url
    local expected = self.server_url .. "/api/v1/books/" .. book_id .. "/epub"
    if absolute ~= expected or origin(absolute) ~= self.server_origin then
        return nil, "published EPUB URL does not belong to the paired server"
    end
    resume_offset = resume_offset or 0
    if resume_offset < 0 or resume_offset > descriptor.size_bytes then
        return nil, "invalid published EPUB resume offset"
    end
    local headers = {}
    if resume_offset > 0 then
        headers.Range = "bytes=" .. resume_offset .. "-"
        headers["If-Range"] = '"' .. descriptor.sha256 .. '"'
    end
    local result, err = self:_request("GET", absolute, nil, false, sink, descriptor.size_bytes, headers)
    if not result then
        local changed = err.status == 416 or err.code == "response_too_large"
        return nil, { status = err.status, changed = changed, network = err.code == "network_error", message = err.message }
    end
    if resume_offset > 0 and result.status == 200 then
        return nil, { changed = true, message = "published EPUB changed on the server" }
    end
    if result.status ~= (resume_offset > 0 and 206 or 200) then
        return nil, "unexpected published EPUB response status"
    end
    if resume_offset > 0 then
        local expected_range = "bytes " .. resume_offset .. "-" .. (descriptor.size_bytes - 1) .. "/" .. descriptor.size_bytes
        if header(result.headers, "Content-Range") ~= expected_range then
            return nil, "published EPUB Content-Range does not match its descriptor"
        end
    end
    if header(result.headers, "ETag") ~= '"' .. descriptor.sha256 .. '"' then
        return nil, "published EPUB ETag does not match its immutable hash"
    end
    return true
end

function Client:ack_pending()
    local pending, err, library, meta = self.store:pending_ack()
    if not pending then
        if err then return nil, { code = "local_state_invalid", message = err, retryable = false } end
        return true, nil, library, meta
    end
    local response, failure = self:_request("POST", "/api/v1/sync/ack", pending)
    if not response then return nil, failure end
    local saved, save_err = self.store:confirm_ack(response)
    if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
    return true
end

function Client:ack_v2_pending(stream_name, stream)
    local pending, err = stream
    if not pending then pending, err = self.store:v2_sync_meta(stream_name) end
    if not pending then return nil, { code = "local_state_invalid", message = err, retryable = false } end
    if self.store:is_null(pending.pending_ack) then return pending end
    if stream_name == "progress" then
        -- A suspended/interrupted worker may have persisted progress.json before
        -- replacing shelf-reading-groups.json. Republish the saved groups before
        -- acknowledging the batch so recovery is idempotent even if interrupted again.
        local groups_saved, groups_err = self.store:save_shelf_reading_groups(pending.shelf_groups or {})
        if not groups_saved then
            return nil, { code = "local_write_failed", message = groups_err, retryable = true }
        end
    end
    local path = "/api/v2/sync/" .. stream_name .. "/ack"
    local response, failure = self:_request("POST", path, pending.pending_ack)
    if not response then
        if failure and failure.status == 409 and failure.code == "sync_ack_mismatch" then
            local reset, reset_err = self.store:reset_v2_stream(stream_name)
            if not reset then return nil, { code = "local_write_failed", message = reset_err, retryable = true } end
            return {}
        end
        return nil, failure
    end
    local saved, save_err = self.store:confirm_v2_ack(stream_name, response)
    if not saved then return nil, { code = "local_write_failed", message = save_err, retryable = true } end
    pending.cursor = pending.pending_ack.next_cursor
    pending.pending_ack = nil
    return pending
end

function Client:_capability_headers()
    return {
        ["X-Legado-Raw-Formats"] = Formats.supported(),
        ["X-Legado-Max-Artifact-Bytes"] = tostring(self.store.max_epub_bytes or (260 * 1024 * 1024)),
    }
end

function Client:sync_v2(known_library, known_progress, known_meta)
    local recovered_ack = (type(known_library) == "table" and not self.store:is_null(known_library.pending_ack))
        or (type(known_progress) == "table" and not self.store:is_null(known_progress.pending_ack))
    local library_meta, library_err = self:ack_v2_pending("library", known_library)
    if not library_meta then return nil, library_err end
    local progress_meta, ack_err = self:ack_v2_pending("progress", known_progress)
    if not progress_meta then return nil, ack_err end
    local library_cursor = library_meta.cursor
    local library_path = "/api/v2/sync/library"
        .. (type(library_cursor) == "string" and library_cursor ~= "" and ("?cursor=" .. encode_query(library_cursor)) or "")
    local capability_headers = self:_capability_headers()
    local library, err = self:_request("GET", library_path, nil, false, nil, nil, capability_headers)
    if library_cursor and not library and err.status == 410 and err.code == "cursor_expired" then
        library, err = self:_request("GET", "/api/v2/sync/library", nil, false, nil, nil, capability_headers)
    end
    if not library then return nil, err end
    need(type(library.books) == "table" and type(library.deleted_books) == "table"
        and type(library.bundles) == "table", "invalid v2 library response")
    local epub_count = 0
    for book_index, book in ipairs(library.books) do
        need(type(book) == "table" and identifier(book.book_id), "invalid v2 published book")
        local descriptor = book.epub
        if not self.store:is_null(descriptor) then
            need(type(descriptor) == "table", "invalid v2 published EPUB descriptor")
            local already_valid = self.store:book_epub_valid(book, false)
            local installed, install_err = self.store:install_book_epub(
                book.book_id,
                descriptor,
                function(sink, offset)
                    return self:download_book_epub(book.book_id, descriptor, sink, offset)
                end
            )
            if not installed then return nil, { code = "epub_failed", message = install_err, retryable = true } end
            if not already_valid then epub_count = epub_count + 1 end
        end
    end
    for bundle_index, descriptor in ipairs(library.bundles) do
        local installed, install_err = self.store:install_bundle(descriptor, function(sink, offset)
            return self:download_bundle(descriptor, sink, offset)
        end)
        if not installed then return nil, { code = "bundle_failed", message = install_err, retryable = true } end
    end
    local library_applied, changed = self.store:apply_v2_library(library, library_meta)
    if not library_applied then
        return nil, { code = "snapshot_failed", message = changed, retryable = true }
    end
    if not self.store:is_null(library.batch_id) then
        local confirmed, err = self:ack_v2_pending("library")
        if not confirmed then return nil, err end
    end

    local progress_cursor = progress_meta.cursor
    local progress_path = "/api/v2/sync/progress"
        .. (type(progress_cursor) == "string" and progress_cursor ~= "" and ("?cursor=" .. encode_query(progress_cursor)) or "")
    local progress, progress_err = self:_request("GET", progress_path)
    if progress_cursor and not progress and progress_err.status == 410 and progress_err.code == "cursor_expired" then
        progress, progress_err = self:_request("GET", "/api/v2/sync/progress")
    end
    if not progress then return nil, progress_err end
    need(type(progress.positions) == "table" and type(progress.shelf_groups) == "table", "invalid v2 progress response")
    local progress_applied, progress_changed = self.store:apply_v2_progress(progress, progress_meta)
    if not progress_applied then
        return nil, { code = "progress_snapshot_failed", message = progress_changed, retryable = true }
    end
    if not self.store:is_null(progress.batch_id) then
        local groups_progress_saved, groups_progress_err = self.store:save_shelf_reading_groups(progress.shelf_groups)
        if not groups_progress_saved then
            return nil, { code = "local_write_failed", message = groups_progress_err, retryable = true }
        end
        if known_meta and known_meta.v1_groups_active then
            local cleared, clear_err = self.store:mark_v1_groups_active(false)
            if not cleared then
                return nil, { code = "local_write_failed", message = clear_err, retryable = true }
            end
        end
        local confirmed, err = self:ack_v2_pending("progress")
        if not confirmed then return nil, err end
    elseif type(progress_cursor) == "string" then
        -- Restore cached groups only when a downgraded V1 sync could have
        -- overwritten them or the groups file is missing.
        local need_restore = not known_meta or known_meta.v1_groups_active == true
            or not self.store:has_shelf_reading_groups()
        if need_restore then
            local saved, err = self.store:save_shelf_reading_groups(progress_meta.shelf_groups or {})
            if not saved then return nil, { code = "local_write_failed", message = err, retryable = true } end
            if known_meta and known_meta.v1_groups_active then
                local cleared, clear_err = self.store:mark_v1_groups_active(false)
                if not cleared then
                    return nil, { code = "local_write_failed", message = clear_err, retryable = true }
                end
            end
        end
    end
    local known_conflict_count = (not recovered_ack and known_meta) and (known_meta.conflict_count or 0) or nil
    local last_sync_at = (not recovered_ack and known_meta and not self.store:is_null(known_meta.last_sync_at))
        and known_meta.last_sync_at or nil
    local had_sync_error = known_meta ~= nil
        and not self.store:is_null(known_meta.last_sync_error) and known_meta.last_sync_error ~= ""
    return {
        synced = true,
        changed = changed or progress_changed,
        library_changed = changed == true,
        bundles = #library.bundles,
        epubs = epub_count,
        known_conflict_count = known_conflict_count,
        last_sync_at = last_sync_at,
        had_sync_error = had_sync_error,
    }
end

function Client:sync(known_progress)
    return checked(function()
        assert(self.store, "sync storage is required")
        self.store:invalidate_epub_verifications()
        local acked, ack_err, library, meta = self:ack_pending()
        -- The server can prune a pending batch after a restore or restart.
        -- Replace it with a verified full snapshot before advancing the cursor.
        local needs_reset = not acked and ack_err.status == 409 and ack_err.code == "sync_ack_mismatch"
        if not acked and not needs_reset then return nil, ack_err end
        -- A confirmed stream belongs to this pairing. Forgetting a server
        -- clears its cursors. Re-probe if the endpoint has disappeared.
        if library and type(library.cursor) == "string" then
            local synced, failure = self:sync_v2(library, known_progress, meta)
            if synced or (failure.status ~= 404 and failure.status ~= 405) then return synced, failure end
        end
        local capabilities, capabilities_err = self:_request("GET", "/api/v2/capabilities", nil, true)
        if capabilities then
            if capabilities.protocol_version == 2 and type(capabilities.sync_streams) == "table" then
                if needs_reset then
                    local reset, reset_err = self.store:reset_legacy_sync_ack()
                    if not reset then return nil, { code = "local_write_failed", message = reset_err, retryable = true } end
                    meta = nil
                end
                return self:sync_v2(nil, known_progress, meta)
            end
            return nil, { code = "invalid_capabilities", message = "server returned invalid sync capabilities", retryable = false }
        end
        if not capabilities_err or (capabilities_err.status ~= 404 and capabilities_err.status ~= 405) then
            return nil, capabilities_err
        end
        local cursor
        if not needs_reset then
            local sync_meta, state_err = self.store:sync_meta()
            if not sync_meta then return nil, { code = "local_state_invalid", message = state_err, retryable = false } end
            if sync_meta.cursor ~= "0" then cursor = sync_meta.cursor end
        end
        local capability_headers = self:_capability_headers()
        local path = "/api/v1/sync?shelf_groups=1"
        local response, err = self:_request("GET", path .. (cursor and ("&cursor=" .. encode_query(cursor)) or ""), nil, false, nil, nil, capability_headers)
        if cursor and not response and err.status == 410 and err.code == "cursor_expired" then
            cursor = nil
            response, err = self:_request("GET", path, nil, false, nil, nil, capability_headers)
        end
        if not response then return nil, err end
        if not cursor and response.reset ~= true then
            return nil, { code = "invalid_reset", message = "server did not return a complete reset snapshot", retryable = false }
        end
        if type(response.books) ~= "table" then return nil, { code = "invalid_sync", message = "sync book list is missing", retryable = false } end
        if type(response.bundles) ~= "table" then return nil, { code = "invalid_sync", message = "sync bundle list is missing", retryable = false } end
        local epub_count = 0
        local v1_library_changed = response.reset == true
            or #response.deleted_books > 0 or #response.bundles > 0
        for book_index, book in ipairs(response.books) do
            need(type(book) == "table" and identifier(book.book_id), "invalid published book")
            local descriptor = book.epub
            if not self.store:is_null(descriptor) then
                need(type(descriptor) == "table", "invalid published EPUB descriptor")
                local already_valid = self.store:book_epub_valid(book, false)
                local installed, install_err = self.store:install_book_epub(
                    book.book_id,
                    descriptor,
                    function(sink, offset)
                        return self:download_book_epub(book.book_id, descriptor, sink, offset)
                    end
                )
                if not installed then
                    return nil, { code = "epub_failed", message = install_err, retryable = true }
                end
                if not already_valid then
                    epub_count = epub_count + 1
                    v1_library_changed = true
                end
            end
            if not v1_library_changed then
                local existing = self.store:book(book.book_id)
                local existing_sha = type(existing) == "table" and type(existing.epub) == "table"
                    and not self.store:is_null(existing.epub) and existing.epub.sha256 or nil
                local next_sha = not self.store:is_null(descriptor) and descriptor.sha256 or nil
                if type(existing) ~= "table"
                        or existing.binding_version ~= book.binding_version
                        or existing.toc_version ~= book.toc_version
                        or existing.title ~= book.title
                        or existing.author ~= book.author
                        or #(existing.chapters or {}) ~= #(book.chapters or {})
                        or existing_sha ~= next_sha then
                    v1_library_changed = true
                end
            end
        end
        for bundle_index, descriptor in ipairs(response.bundles) do
            local installed, install_err = self.store:install_bundle(descriptor, function(sink, offset) return self:download_bundle(descriptor, sink, offset) end)
            if not installed then return nil, { code = "bundle_failed", message = install_err, retryable = true } end
        end
        local applied, changed = self.store:apply_sync(response)
        if not applied then return nil, { code = "snapshot_failed", message = changed, retryable = true } end
        local groups_saved, groups_changed = self.store:save_shelf_reading_groups(response.shelf_groups)
        if not groups_saved then
            return nil, { code = "local_write_failed", message = groups_changed, retryable = true }
        end
        if groups_changed == true and not changed then
            local marked, mark_err = self.store:mark_v1_groups_active(true)
            if not marked then
                return nil, { code = "local_write_failed", message = mark_err, retryable = true }
            end
        end
        local confirmed, confirm_err = self:ack_pending()
        if not confirmed then return nil, confirm_err end
        local known_conflict_count = meta and (meta.conflict_count or 0) or nil
        local last_sync_at = meta and not self.store:is_null(meta.last_sync_at) and meta.last_sync_at or nil
        local had_sync_error = meta ~= nil
            and not self.store:is_null(meta.last_sync_error) and meta.last_sync_error ~= ""
        return {
            synced = true,
            changed = changed,
            library_changed = changed == true and v1_library_changed,
            bundles = #response.bundles,
            epubs = epub_count,
            known_conflict_count = known_conflict_count,
            last_sync_at = last_sync_at,
            had_sync_error = had_sync_error,
        }
    end)
end

function Client:conflicts()
    return checked(function()
        local response, err = self:_request("GET", "/api/v1/progress/conflicts")
        if not response then return nil, err end
        need(type(response.conflicts) == "table", "invalid progress conflict response")
        local conflicts = self.json.array and self.json.array() or {}
        for conflict_index, conflict in ipairs(response.conflicts) do
            need(type(conflict) == "table" and identifier(conflict.conflict_id)
                and identifier(conflict.book_id) and type(conflict.title) == "string"
                and type(conflict.candidate) == "table" and identifier(conflict.candidate.chapter_id),
                "invalid progress conflict")
            conflicts[#conflicts + 1] = conflict
        end
        return conflicts
    end)
end

function Client:resolve_conflict(conflict_id, resolution)
    return checked(function()
        need(identifier(conflict_id), "invalid progress conflict identity")
        need(resolution == "server" or resolution == "kindle", "invalid conflict resolution")
        local path = "/api/v1/progress/conflicts/" .. encode_query(conflict_id) .. "/resolve"
        local response, err = self:_request("POST", path, { resolution = resolution })
        if not response then return nil, err end
        need(response.conflict_id == conflict_id and response.resolution == resolution
            and type(response.resolved_at) == "string", "invalid conflict resolution response")
        return response
    end)
end

function Client:sync_all(options)
    return checked(function()
        options = options or {}
        local progress, progress_stream = self:flush_progress()
        if not progress then return nil, progress_stream end
        local synced, sync_err = self:sync(progress_stream)
        if not synced then return nil, sync_err end
        pcall(self.store.collect_deferred_artifacts, self.store)
        local conflict_check_needed = type(progress_stream) == "table"
            and progress_stream.conflict_check_needed == true
        local skip_conflicts = options.automatic == true
            and synced.changed == false
            and synced.known_conflict_count == 0
            and type(synced.last_sync_at) == "string" and synced.last_sync_at ~= ""
            and not conflict_check_needed
            and progress.sent == 0
            and progress.conflict == 0
            and progress.rejected == 0
        local conflicts
        if not skip_conflicts then
            local conflict_err
            conflicts, conflict_err = self:conflicts()
            if not conflicts then return nil, conflict_err end
        end
        return {
            synced = synced.synced,
            changed = synced.changed,
            library_changed = synced.library_changed == true,
            bundles = synced.bundles,
            epubs = synced.epubs,
            progress_sent = progress.sent,
            progress = progress,
            conflict_count = conflicts and #conflicts or 0,
            conflicts = conflicts,
            conflicts_checked = not skip_conflicts,
            conflict_check_needed = conflict_check_needed,
            had_sync_error = synced.had_sync_error == true,
            last_sync_at = synced.last_sync_at,
        }
    end)
end

local function valid_progress_result(store, result)
    local no_error = store:is_null(result.error_code)
    local no_conflict = store:is_null(result.conflict_id)
    if result.status == "applied" or result.status == "duplicate" then
        if no_error and no_conflict and identifier(result.progress_version) then return true end
    elseif result.status == "conflict" then
        local version = result.progress_version
        if no_error and identifier(result.conflict_id) and (store:is_null(version) or identifier(version)) then
            return true
        end
    elseif result.status == "rejected" then
        if no_conflict and store:is_null(result.progress_version) and identifier(result.error_code) then return true end
    end
    return false
end

function Client:_send_progress_batch(events)
    local response, err = self:_request("POST", "/api/v1/progress", { events = events })
    if not response then return nil, err end
    local results = response.results
    if type(results) ~= "table" or #results ~= #events then
        return nil, { code = "invalid_json", message = "unexpected progress acknowledgement" }
    end
    for index, event in ipairs(events) do
        local result = results[index]
        if type(result) ~= "table" or result.event_id ~= event.event_id
                or not valid_progress_result(self.store, result) then
            return nil, { code = "invalid_json", message = "invalid progress result" }
        end
    end
    return results
end

function Client:flush_progress()
    return checked(function()
        local counts = { applied = 0, duplicate = 0, conflict = 0, rejected = 0 }
        local remaining = 50
        local limit = remaining
        local events, progress_stream = self.store:next_progress_batch(limit)
        if not events then return nil, { code = "local_state_invalid", message = progress_stream, retryable = false } end
        while #events > 0 do
            local results, err = self:_send_progress_batch(events)
            -- Older servers can reject a whole request. Isolate the failing
            -- event before attempting any change to its persisted payload.
            if not results and #events > 1 and (err.code == "idempotency_key_reused"
                    or err.status == 400 or err.status == 413) then
                limit = 1
                events = { events[1] }
                results, err = self:_send_progress_batch(events)
            end
            if not results and err.code ~= "idempotency_key_reused" then return nil, err end
            for index, event in ipairs(events) do
                local code = results and results[index].error_code or (err and err.code)
                if code == "idempotency_key_reused" then
                    local retry = self.store:retry_progress_original_payload(index, event.event_id, code)
                    if retry then
                        local retried, retry_err = self:_send_progress_batch({ retry })
                        if not retried then return nil, retry_err end
                        results = results or {}
                        results[index] = retried[1]
                    end
                end
            end
            if not results then return nil, err end
            remaining = remaining - #results
            events, progress_stream = self.store:next_progress_batch(math.min(limit, remaining), results)
            if not events then return nil, { code = "local_write_failed", message = progress_stream, retryable = true } end
            for index, result in ipairs(results) do
                counts[result.status] = counts[result.status] + 1
            end
        end
        counts.sent = counts.applied + counts.duplicate
        return counts, progress_stream
    end)
end

return Client
