-- Offline chapters rendered by KOReader. There is no second layout engine.
local _ = require("gettext")
local Formats = require("legado_server/formats")
local time = require("ui/time")

local Reader = {}
Reader.__index = Reader
local CAPTURE_DEBOUNCE_SECONDS = 20
local CAPTURE_MAX_DELAY_SECONDS = 60
-- Keep the one-shot restore jump in process memory across KOReader's
-- FileManager -> ReaderUI plugin switch, avoiding a second reader.json write
-- on ReaderReady while still honoring legacy on-disk session.restore.
local pending_restore = nil

local function take_pending_restore(session)
    local pending = pending_restore
    pending_restore = nil
    if type(pending) ~= "table" or pending.path ~= session.path
            or pending.book_id ~= session.book_id
            or pending.binding_version ~= session.binding_version then
        return nil
    end
    if session.artifact_sha256 ~= nil then
        if pending.artifact_sha256 ~= session.artifact_sha256 then return nil end
    elseif pending.chapter_id ~= session.chapter_id or pending.content_hash ~= session.content_hash then
        return nil
    end
    return pending.restore, pending.prefer_remote == true
end

local function has_pending_restore(session)
    if type(session) ~= "table" then return false end
    if type(session.restore) == "table" then return true end
    local pending = pending_restore
    if type(pending) ~= "table" or pending.path ~= session.path
            or pending.book_id ~= session.book_id
            or pending.binding_version ~= session.binding_version then
        return false
    end
    if session.artifact_sha256 ~= nil then
        return pending.artifact_sha256 == session.artifact_sha256
    end
    return pending.chapter_id == session.chapter_id and pending.content_hash == session.content_hash
end

local PRESENTATION_KEYS = {
    font_face = true, font_family_fonts = true, css = true, style_tweaks = true,
    style_tweaks_enabled = true, book_style_tweak = true, book_style_tweak_enabled = true,
    book_style_tweak_last_edit_pos = true, text_lang = true, text_lang_embedded_langs = true,
    hyphenation = true, hyph_force_algorithmic = true, hyph_soft_hyphens_only = true,
    hyph_trust_soft_hyphens = true, floating_punctuation = true, inverse_reading_order = true,
    page_overlap_style = true, hide_nonlinear_flows = true,
}
local function presentation(key)
    return type(key) == "string" and (PRESENTATION_KEYS[key] or key:match("^copt_") or key:match("^kopt_"))
end
local function copy(value, depth)
    if type(value) ~= "table" then return value end
    if (depth or 0) > 8 then return nil end
    local result = {}
    for key, child in pairs(value) do result[key] = copy(child, (depth or 0) + 1) end
    return result
end
local function fraction(value)
    return type(value) == "number" and value == value and math.max(0, math.min(1, value)) or nil
end
local function matches_remote(version, local_progress, remote_progress)
    return type(version) == "table" and type(remote_progress.progress_version) == "string"
        and version.device_seq == local_progress.device_seq
        and version.progress_version == remote_progress.progress_version
end
local function remote_progress_for(book, snapshot)
    local remote = snapshot and snapshot.remote_positions and snapshot.remote_positions[book.book_id]
    if type(remote) ~= "table" then return nil end
    if type(remote.binding_version) == "string" then
        return remote.binding_version == book.binding_version and remote or nil
    end
    local version = snapshot and snapshot.versions and snapshot.versions[book.book_id]
    if type(version) ~= "table" or version.binding_version ~= book.binding_version
            or version.progress_version ~= remote.progress_version then return nil end
    local verified = copy(remote)
    verified.binding_version = book.binding_version
    return verified
end
local function local_progress_for(book, snapshot)
    local local_progress = snapshot and snapshot.positions and snapshot.positions[book.book_id]
    if type(local_progress) ~= "table" then return nil end
    if type(local_progress.binding_version) == "string" then
        return local_progress.binding_version == book.binding_version and local_progress or nil
    end
    local version = snapshot and snapshot.versions and snapshot.versions[book.book_id]
    if type(version) ~= "table" or version.binding_version ~= book.binding_version
            or version.device_seq ~= local_progress.device_seq then return nil end
    local verified = copy(local_progress)
    verified.binding_version = book.binding_version
    return verified
end
local function same_nullable(store, left, right)
    if store:is_null(left) and store:is_null(right) then return true end
    return left == right
end
local function observed_progress_version(book, snapshot, store, device_id)
    local remote = remote_progress_for(book, snapshot)
    local remote_version = remote and type(remote.progress_version) == "string"
        and remote.progress_version or nil
    local version = snapshot and snapshot.versions and snapshot.versions[book.book_id]
    local version_matches = type(version) == "table" and type(version.progress_version) == "string"
        and (version.binding_version == nil or version.binding_version == book.binding_version)
    local pending = snapshot and snapshot.pending and snapshot.pending[book.book_id]
    if type(pending) == "table" and pending.binding_version == book.binding_version then
        local pending_anchor = type(pending.wire) == "table"
            and pending.wire.original_base_progress_version or pending.base_progress_version
        local chained_to_version = version_matches
            and same_nullable(store, version.base_progress_version, pending_anchor)
        local foreign_remote = remote_version ~= nil
            and not same_nullable(store, remote_version, pending_anchor)
            and (not version_matches or remote_version ~= version.progress_version)
            and (type(device_id) ~= "string" or device_id == "" or remote.device_id ~= device_id)
        local pending_matches_observed
        if remote_version ~= nil then
            pending_matches_observed = same_nullable(store, remote_version, pending_anchor)
                or (chained_to_version and not foreign_remote)
        elseif version_matches then
            pending_matches_observed = chained_to_version
                or same_nullable(store, version.progress_version, pending_anchor)
        else
            pending_matches_observed = true
        end
        if pending_matches_observed then
            return not store:is_null(pending_anchor) and pending_anchor or nil
        end
    end
    if remote_version then return remote_version end
    if version_matches then return version.progress_version end
    return nil
end
local function xpointer_fragment(value)
    return type(value) == "string" and tonumber(value:match("/DocFragment%[(%d+)%]")) or nil
end
local function normalize_title(value)
    if type(value) ~= "string" then return "" end
    return value:gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", ""):lower()
end
local function chapter_snapshot(book)
    local chapters = {}
    for position, chapter in ipairs(book.chapters or {}) do
        chapters[position] = {
            chapter_id = chapter.chapter_id,
            chapter_index = chapter.chapter_index,
            title = chapter.title,
        }
    end
    return chapters
end

function Reader.new(options)
    return setmetatable({
        store = assert(options.store), ui = assert(options.ui), device_id = options.device_id,
        scheduler = options.scheduler or require("ui/uimanager"),
        docsettings = options.docsettings or require("docsettings"),
        event = options.event or require("ui/event"),
        now = options.now or time.now,
        on_toc = options.on_toc, on_error = options.on_error,
        on_progress = options.on_progress,
    }, Reader)
end

function Reader:_file()
    local document = self.ui and self.ui.document
    return document and (document.file or document.filename)
end

function Reader:session()
    local path = self:_file()
    if type(path) ~= "string" then return nil end
    if self.active and self.active.path == path then return self.active end
    if self.unmanaged_path == path then return nil end
    local state, err = self.store:reader_state(path)
    if state and state.path == path and state.book_id and state.chapter_id then
        self.active = state
        return state
    end
    if not err then self.unmanaged_path = path end
end

function Reader:_is_epub_session(session)
    return type(session) == "table" and type(session.artifact_sha256) == "string"
end

function Reader:_epub_toc_entries()
    local document, reader_toc = self.ui.document, self.ui.toc
    if not document or not reader_toc then return nil end
    if reader_toc.fillToc then pcall(reader_toc.fillToc, reader_toc) end
    local entries = reader_toc.toc
    if type(entries) ~= "table" or #entries == 0 then
        local called, value = pcall(document.getToc, document)
        if called then entries = value end
    end
    if type(entries) ~= "table" or #entries == 0 then return nil end
    return entries, document, reader_toc
end

-- KOReader can map an arbitrary EPUB XPointer back to its native TOC entry.
-- Prefer that mapping because an EPUB spine item may contain several logical
-- chapters; DocFragment alone only identifies the containing package file.
function Reader:_epub_toc_index(anchor, entries)
    local reader_toc = self.ui.toc
    if not entries then return nil end
    if reader_toc and type(reader_toc.getTocIndexByPage) == "function" then
        local called, index = pcall(reader_toc.getTocIndexByPage, reader_toc, anchor)
        if called and type(index) == "number" and index >= 1 and index <= #entries then
            return index
        end
    end
    local fragment = xpointer_fragment(anchor)
    return fragment and fragment >= 1 and fragment <= #entries and fragment or nil
end

function Reader:_epub_chapter_range(entries, position)
    local document = self.ui.document
    local entry = entries[position]
    if type(entry) ~= "table" then return nil end
    local function entry_page(candidate)
        if type(candidate) ~= "table" then return nil end
        local page = candidate.page
        if type(page) == "number" then return page end
        if type(candidate.xpointer) == "string"
                and type(document.getPageFromXPointer) == "function" then
            local called, value = pcall(document.getPageFromXPointer, document, candidate.xpointer)
            if called and type(value) == "number" then return value end
        end
    end
    local start_page = entry_page(entry)
    if type(start_page) ~= "number" then return nil end
    local end_page = entry_page(entries[position + 1])
    if type(end_page) ~= "number" then
        local called, page_count = pcall(document.getPageCount, document)
        if not called or type(page_count) ~= "number" then return nil end
        end_page = page_count + 1
    end
    return { start_page = start_page, end_page = end_page }
end

local function valid_finite_number(value)
    return type(value) == "number" and value == value and value ~= math.huge and value ~= -math.huge
end

local function valid_integer_number(value)
    return valid_finite_number(value) and math.floor(value) == value
end

local function valid_page_number(value, page_count)
    if not valid_integer_number(value) then return nil end
    if not valid_integer_number(page_count) or page_count < 1 then return nil end
    if value < 1 or value > page_count then return nil end
    return value
end

function Reader:_current_page_and_count()
    local document = self.ui and self.ui.document
    if not document then return nil, nil end
    local count_ok, raw_page_count = pcall(document.getPageCount, document)
    if not count_ok or not valid_integer_number(raw_page_count) or raw_page_count < 1 then
        return nil, nil
    end
    local page_count = raw_page_count
    local raw_page
    if self.ui.view and type(self.ui.view.state) == "table" and type(self.ui.view.state.page) == "number" then
        raw_page = self.ui.view.state.page
    elseif self.ui.paging and type(self.ui.paging.current_page) == "number" then
        raw_page = self.ui.paging.current_page
    elseif type(document.getCurrentPage) == "function" then
        local got, value = pcall(document.getCurrentPage, document)
        if got and type(value) == "number" then raw_page = value end
    end
    local page = valid_page_number(raw_page, page_count)
    if not page then return nil, page_count end
    return page, page_count
end

local function title_positions(items)
    local positions = {}
    for position, item in ipairs(items) do
        local title = type(item) == "table" and normalize_title(item.title)
        if title and title ~= "" then
            -- Keep duplicates ambiguous even after a third occurrence.
            positions[title] = positions[title] == nil and position or false
        end
    end
    return positions
end

-- Built only for the fallback path. Keep the index on the reader, outside
-- the persisted session, and resolve page ranges from the live TOC.
function Reader:_match_titles(chapters, entries, title)
    local key = normalize_title(title)
    if key == "" then return nil end
    local index = self.title_index
    if not index or index.chapters ~= chapters or index.entries ~= entries
            or index.chapter_count ~= #chapters or index.entry_count ~= #entries then
        index = {
            chapters = chapters, entries = entries,
            chapter_count = #chapters, entry_count = #entries,
            chapter_positions = title_positions(chapters),
            toc_positions = title_positions(entries),
        }
        self.title_index = index
    end
    return index.chapter_positions[key], index.toc_positions[key]
end

function Reader:_fixed_or_page_measure(session, anchor)
    local chapters = session.chapters
    if type(chapters) ~= "table" or #chapters == 0 then return nil end
    local page, page_count = self:_current_page_and_count()
    if not page or not page_count then return nil end
    local doc_ratio = page_count > 1 and fraction((page - 1) / (page_count - 1)) or 0
    local chapter_pos = 1
    local chapter_ratio = doc_ratio
    if #chapters > 1 then
        local scaled = doc_ratio * #chapters
        chapter_pos = math.max(1, math.min(#chapters, math.floor(scaled) + 1))
        chapter_ratio = fraction(scaled - (chapter_pos - 1)) or 0
    end
    local chapter = chapters[chapter_pos]
    if not chapter then return nil end
    session.chapter_id = chapter.chapter_id
    session.chapter_index = chapter.chapter_index
    return {
        session = session,
        ratio = chapter_ratio,
        local_position = {
            artifact_sha256 = session.artifact_sha256,
            xpointer = type(anchor) == "string" and anchor or nil,
            page = page,
            page_count = page_count,
        },
    }
end

function Reader:_epub_measure(session)
    local document = self.ui.document
    if not document then return nil end
    local chapters = session.chapters
    if type(chapters) ~= "table" or #chapters == 0 then return nil end
    if session.fixed_layout == true or type(document.getXPointer) ~= "function" then
        return self:_fixed_or_page_measure(session, nil)
    end
    local called, anchor = pcall(document.getXPointer, document)
    if not called or type(anchor) ~= "string" then
        return self:_fixed_or_page_measure(session, nil)
    end
    local entries = self:_epub_toc_entries()
    local toc_position = self:_epub_toc_index(anchor, entries)
    local mapped_chapter_pos = nil
    if entries and toc_position then
        local toc_entry = entries[toc_position]
        local same_length_trusted = #entries == #chapters and chapters[toc_position] ~= nil
            and (session.delivery_mode ~= "raw_file"
                or (type(toc_entry) == "table" and normalize_title(toc_entry.title) == normalize_title(chapters[toc_position].title)))
        if same_length_trusted then
            mapped_chapter_pos = toc_position
        elseif type(toc_entry) == "table" then
            local chapter_pos, toc_pos = self:_match_titles(chapters, entries, toc_entry.title)
            if toc_pos == toc_position then mapped_chapter_pos = chapter_pos end
        end
    end
    if mapped_chapter_pos and chapters[mapped_chapter_pos] then
        local chapter = chapters[mapped_chapter_pos]
        local range = self:_epub_chapter_range(entries, toc_position)
        local page_called, page = false, nil
        if type(document.getPageFromXPointer) == "function" then
            page_called, page = pcall(document.getPageFromXPointer, document, anchor)
        end
        local current_page, page_count = self:_current_page_and_count()
        local valid_range = page_count ~= nil and range
            and valid_integer_number(range.start_page) and valid_integer_number(range.end_page)
            and range.start_page >= 1 and range.end_page > range.start_page
            and range.end_page <= page_count + 1
        local normalized_page = page_called and valid_page_number(page, page_count) or nil
        local valid_page = normalized_page ~= nil and valid_range
            and normalized_page >= range.start_page and normalized_page < range.end_page
        if not valid_page then
            -- Never submit a synthetic or out-of-range ratio when page measurement is invalid;
            -- preserve the last valid saved position instead.
            return nil
        end
        local ratio = fraction((normalized_page - range.start_page) / (range.end_page - range.start_page))
        if ratio == nil then return nil end
        session.chapter_id = chapter.chapter_id
        session.chapter_index = chapter.chapter_index
        return {
            session = session,
            ratio = ratio,
            local_position = {
                artifact_sha256 = session.artifact_sha256,
                xpointer = anchor,
                page = normalized_page,
                page_count = page_count,
            },
        }
    end
    return self:_fixed_or_page_measure(session, anchor)
end

function Reader:_restore_epub(session, restore)
    local local_position = type(restore.local_position) == "table" and restore.local_position or nil
    local document = self.ui.document
    if local_position and local_position.artifact_sha256 == session.artifact_sha256 and document then
        if type(local_position.xpointer) == "string" and session.fixed_layout ~= true then
            local valid = true
            if type(document.isXPointerInDocument) == "function" then
                local called, result = pcall(document.isXPointerInDocument, document, local_position.xpointer)
                valid = called and result == true
            end
            if valid then
                -- The artifact hash identifies the immutable document, and progress
                -- is only stored together with the chapter it belongs to. Trust
                -- that pair and avoid building the full TOC merely to revalidate
                -- our own bookmark.
                self.ui:handleEvent(self.event:new("GotoXPointer", local_position.xpointer))
                return true
            end
        end
        if type(local_position.page) == "number" then
            local current_page, page_count = self:_current_page_and_count()
            -- Always require a known valid page_count before trusting an absolute page number;
            -- for reflowable documents, also require total pagination to remain unchanged.
            local page_safe = page_count ~= nil and (
                session.fixed_layout == true or local_position.page_count == page_count
            )
            local target = page_safe and valid_page_number(local_position.page, page_count) or nil
            if target then
                self.ui:handleEvent(self.event:new("GotoPage", target))
                return true
            end
        end
    end
    local chapters = session.chapters or {}
    local position
    for lua_position, chapter in ipairs(chapters) do
        if chapter.chapter_id == restore.chapter_id then
            position = lua_position
            break
        end
    end
    if not position then
        local requested = tonumber(restore.chapter_index)
        position = requested and math.max(1, math.min(#chapters, requested + 1)) or 1
    end
    local ratio = fraction(restore.chapter_progress) or 0
    if session.fixed_layout ~= true then
        local entries = self:_epub_toc_entries()
        local toc_pos
        if entries then
            local same_length_trusted = #entries == #chapters
                and (session.delivery_mode ~= "raw_file"
                    or (chapters[position] and type(entries[position]) == "table"
                        and normalize_title(entries[position].title) == normalize_title(chapters[position].title)))
            if same_length_trusted then
                toc_pos = position
            elseif chapters[position] then
                local chapter_pos, matched = self:_match_titles(chapters, entries, chapters[position].title)
                if chapter_pos == position then toc_pos = matched end
            end
        end
        local range = toc_pos and self:_epub_chapter_range(entries, toc_pos) or nil
        local current_page, page_count = self:_current_page_and_count()
        if page_count ~= nil and range
                and valid_integer_number(range.start_page) and valid_integer_number(range.end_page)
                and range.start_page >= 1 and range.end_page > range.start_page
                and range.end_page <= page_count + 1 then
            local span = range.end_page - range.start_page
            local upper_bound = math.min(page_count, range.end_page - 1)
            local target = range.start_page + math.floor(ratio * span + 0.5)
            target = math.max(range.start_page, math.min(upper_bound, target))
            self.ui:handleEvent(self.event:new("GotoPage", target))
            return true
        end
    end
    local current_page, page_count = self:_current_page_and_count()
    if not page_count then return nil, _("Cannot map the saved position to this document.") end
    local total = math.max(1, #chapters)
    local overall = total == 1 and ratio or fraction(((position - 1) + ratio) / total) or 0
    local target = math.max(1, math.min(page_count, math.floor(overall * math.max(0, page_count - 1) + 0.5) + 1))
    self.ui:handleEvent(self.event:new("GotoPage", target))
    return true
end

-- Lua positions are one-based only at this adapter boundary. Protocol
-- chapter_index stays zero-based everywhere in stored books and events.
function Reader:chapter_position(book, chapter_id)
    for lua_position, chapter in ipairs(book.chapters or {}) do
        if chapter.chapter_id == chapter_id then return lua_position end
    end
end

function Reader:reading_progress(book, session, progress_snapshot)
    if type(book) ~= "table" then
        return nil
    end
    local full_book = type(book.chapters) == "table"
    local total = full_book and #book.chapters or tonumber(book.chapter_count)
    if not total or total < 1 or total ~= math.floor(total) then return nil end
    local function progress_position(value)
        if type(value) ~= "table" then return nil end
        local position = self:chapter_position(book, value.chapter_id)
        if not position and not full_book and type(value.chapter_index) == "number"
                and value.chapter_index == math.floor(value.chapter_index)
                and value.chapter_index >= 0 and value.chapter_index < total then
            position = value.chapter_index + 1
        end
        return position
    end
    local position, ratio
    if session == false then
        session = nil
    elseif session == nil then
        session = self:session()
    end
    -- Compact shelf rows intentionally do not retain all chapters. Their
    -- progress comes from the durable pending/synced snapshots instead of
    -- forcing the full book graph back into memory.
    if full_book and session and session.book_id == book.book_id
            and session.binding_version == book.binding_version then
        local measured = self:_measure_book(book, session)
        local measured_session = measured and measured.session
        if type(measured_session) == "table" and measured_session.book_id == book.book_id then
            position = self:chapter_position(book, measured_session.chapter_id)
            ratio = fraction(measured.ratio)
        end
        if not position then position = self:chapter_position(book, session.chapter_id) end
    end
    if not position and progress_snapshot == nil then
        progress_snapshot = self.store:progress_snapshot()
    end
    if not position then
        local pending = progress_snapshot and progress_snapshot.pending[book.book_id]
        if pending and pending.binding_version == book.binding_version then
            position = progress_position(pending)
            ratio = pending.chapter_progress
        end
    end
    if not position then
        local local_progress = local_progress_for(book, progress_snapshot)
        local remote_progress = remote_progress_for(book, progress_snapshot)
        local local_position = local_progress
            and progress_position(local_progress) or nil
        local remote_position = remote_progress
            and progress_position(remote_progress) or nil
        local version = progress_snapshot and progress_snapshot.versions[book.book_id]
        if local_position and remote_position and matches_remote(version, local_progress, remote_progress) then
            position, ratio = local_position, local_progress.chapter_progress
        elseif remote_position then
            position, ratio = remote_position, remote_progress.chapter_progress
        elseif local_position then
            position, ratio = local_position, local_progress.chapter_progress
        end
    end
    position = position or 1
    ratio = fraction(ratio) or 0
    local chapter = full_book and book.chapters[position] or nil
    return {
        lua_position = position,
        chapter_index = chapter and chapter.chapter_index or position - 1,
        chapter_progress = ratio,
        total_chapters = total,
        percent = math.max(0, math.min(1, (position - 1 + ratio) / total)),
    }
end

function Reader:current_position(book)
    local progress = self:reading_progress(book)
    return progress and progress.lua_position
end

function Reader:preserve_settings(path, book_id)
    local session, ui = self:session(), self.ui
    if not session or session.book_id ~= book_id or not ui.doc_settings then return false end
    if self:_file() == path then return false end
    if ui.handleEvent then
        local previous = self.suppress_capture
        self.suppress_capture = true
        pcall(ui.handleEvent, ui, self.event:new("SaveSettings"))
        self.suppress_capture = previous
    end
    local source = ui.doc_settings.data
    if type(source) ~= "table" then return false end
    local target = self.docsettings:open(path)
    if type(target.data) ~= "table" then return false end
    local keys = {}
    for key in pairs(source) do if presentation(key) then keys[key] = true end end
    for key in pairs(target.data) do if presentation(key) then keys[key] = true end end
    for key in pairs(keys) do target.data[key] = copy(source[key]) end
    target.data.txt_preformatted = nil
    target:flush()
    return true
end

function Reader:_open_epub(book, chapter, options, progress)
    local active_session = options.stay_in_active_file and self:session() or nil
    local active_chapter
    if type(active_session) == "table" and self:_is_epub_session(active_session)
            and active_session.book_id == book.book_id
            and active_session.binding_version == book.binding_version
            and type(active_session.chapters) == "table"
            and self:_file() == active_session.path then
        for pos, candidate in ipairs(active_session.chapters) do
            if type(candidate) == "table" and candidate.chapter_id == chapter.chapter_id then
                active_chapter = candidate
                break
            end
        end
    end
    if options.stay_in_active_file and not active_chapter then
        return nil, _("The current chapter is no longer in the published table of contents.")
    end
    local path = active_chapter and active_session.path or self.store:epub_path(book.book_id, book.epub)
    local supported, provider = Formats.for_path(path)
    if not supported then return nil, _("KOReader cannot open this document.") end
    if not active_chapter and not self.store:book_epub_valid(book, true) then
        return nil, _("The book file is not available locally. Sync with the server first.")
    end
    local captured = false
    if options.prefer_remote or options.skip_capture then
        self:cancel_capture()
    else
        local capture_err
        captured, capture_err = self:capture()
        if captured == nil then return nil, capture_err end
    end
    local target_chapter = active_chapter or chapter
    local restore = {
        chapter_id = target_chapter.chapter_id,
        chapter_index = target_chapter.chapter_index,
        chapter_progress = 0,
    }
    if captured then progress = self.store:progress_snapshot() end
    local remote_progress = remote_progress_for(book, progress)
    if options.prefer_remote and options.expected_progress_version then
        if not remote_progress or remote_progress.progress_version ~= options.expected_progress_version then
            return nil, _("Reading progress has changed since this prompt appeared.")
        end
    end
    local base_progress_version
    if type(options.keep_position) == "table" then
        base_progress_version = type(options.keep_position.base_progress_version) == "string"
            and options.keep_position.base_progress_version or nil
        restore.chapter_progress = fraction(options.keep_position.chapter_progress) or 0
    elseif options.prefer_remote then
        base_progress_version = remote_progress and type(remote_progress.progress_version) == "string"
            and remote_progress.progress_version or nil
        if remote_progress and remote_progress.chapter_id == chapter.chapter_id then
            restore.chapter_progress = fraction(remote_progress.chapter_progress) or 0
        end
    else
        base_progress_version = observed_progress_version(book, progress, self.store, self.device_id)
        if not options.from_start then
            local pending = progress and progress.pending[book.book_id]
            local local_progress = local_progress_for(book, progress)
            local version = progress and progress.versions[book.book_id]
            if pending and pending.binding_version == book.binding_version and pending.chapter_id == chapter.chapter_id then
                restore.chapter_progress = pending.chapter_progress
                if type(local_progress) == "table" and local_progress.chapter_id == chapter.chapter_id then
                    restore.local_position = local_progress.local_position
                end
            elseif options.resume and local_progress and local_progress.chapter_id == chapter.chapter_id
                    and remote_progress and remote_progress.chapter_id == chapter.chapter_id
                    and matches_remote(version, local_progress, remote_progress) then
                restore.chapter_progress = local_progress.chapter_progress
                restore.local_position = local_progress.local_position
            elseif options.resume and remote_progress and remote_progress.chapter_id == chapter.chapter_id then
                restore.chapter_progress = fraction(remote_progress.chapter_progress) or 0
            elseif options.resume and local_progress and local_progress.chapter_id == chapter.chapter_id then
                restore.chapter_progress = local_progress.chapter_progress
                restore.local_position = local_progress.local_position
            end
        end
    end
    local already_open = self:_file() == path
    local session
    if active_chapter then
        session = {
            book_id = active_session.book_id,
            artifact_sha256 = active_session.artifact_sha256,
            media_type = active_session.media_type,
            file_ext = active_session.file_ext,
            delivery_mode = active_session.delivery_mode,
            fixed_layout = active_session.fixed_layout == true,
            binding_version = active_session.binding_version,
            toc_version = active_session.toc_version,
            chapter_id = active_chapter.chapter_id,
            chapter_index = active_chapter.chapter_index,
            chapters = copy(active_session.chapters),
            base_progress_version = base_progress_version,
            path = path,
        }
    else
        session = {
            book_id = book.book_id,
            artifact_sha256 = book.epub.sha256,
            media_type = book.epub.media_type,
            file_ext = book.epub.file_ext,
            delivery_mode = book.epub.delivery_mode,
            fixed_layout = book.epub.fixed_layout == true,
            binding_version = book.binding_version,
            toc_version = book.toc_version,
            chapter_id = chapter.chapter_id,
            chapter_index = chapter.chapter_index,
            chapters = chapter_snapshot(book),
            base_progress_version = base_progress_version,
            path = path,
        }
    end
    local saved, save_err = self.store:save_artifact_session(session)
    if not saved then
        pending_restore = nil
        return nil, save_err
    end
    if already_open then
        pending_restore = nil
    else
        pending_restore = {
            path = path,
            book_id = book.book_id,
            artifact_sha256 = book.epub.sha256,
            binding_version = book.binding_version,
            restore = restore,
            prefer_remote = options.prefer_remote == true,
        }
    end
    self.title_index = nil
    self.active = session
    self.last_saved = nil
    if already_open then
        self.restore_in_progress = path
        self.scheduler:nextTick(function()
            if self.active ~= session or self:_file() ~= path then
                if self.restore_in_progress == path then self.restore_in_progress = nil end
                return
            end
            local restored, restore_err = self:_restore_epub(session, restore)
            if restored == nil and self.on_error then self.on_error(restore_err) end
            if self.restore_in_progress == path then self.restore_in_progress = nil end
            if options.prefer_remote and restored then
                self.last_saved = self:measure()
            end
            self:page_changed()
        end)
    else
        self:preserve_settings(path, book.book_id)
        if self.ui.document and type(self.ui.switchDocument) == "function" then
            self.ui:switchDocument(path, true, nil, provider)
        elseif type(self.ui.showReader) == "function" then
            self.ui:showReader(path, provider, true)
        elseif type(self.ui.openFile) == "function" then
            self.ui:openFile(path, provider)
        else
            pending_restore = nil
            return nil, _("KOReader cannot open this document.")
        end
    end
    return true, path
end

function Reader:open(book_id, lua_position, options)
    local book, err = self.store:book(book_id)
    if not book then return nil, err end
    -- A sync can reorder or replace the TOC while the menu is open.
    if options and options.chapter_id then
        lua_position = self:chapter_position(book, options.chapter_id)
        if not lua_position or options.binding_version ~= book.binding_version then
            return nil, _("The current chapter is no longer in the published table of contents.")
        end
    end
    return self:_open_book(book, lua_position, options or {})
end

function Reader:_open_book(book, lua_position, options)
    local book_id = book.book_id
    local progress = self.store:progress_snapshot() or false
    if lua_position == nil and options.resume then
        local resume = self:reading_progress(book, nil, progress)
        if not resume then return nil, _("No chapters have been published yet.") end
        lua_position = resume.lua_position
    end
    if type(lua_position) ~= "number" or lua_position ~= math.floor(lua_position)
            or lua_position < 1 or lua_position > #book.chapters then
        return nil, _("Chapter selection is outside the local table of contents.")
    end
    local chapter = book.chapters[lua_position]
    if chapter.chapter_index ~= lua_position - 1 then return nil, _("Invalid chapter index in the local table of contents.") end
    if book.epub and not self.store:is_null(book.epub) then
        return self:_open_epub(book, chapter, options, progress)
    end
    local path, path_err = self.store:reading_path(book_id, chapter)
    if not path then return nil, path_err end
    local captured = false
    if options.prefer_remote or options.skip_capture then
        self:cancel_capture()
    else
        local capture_err
        captured, capture_err = self:capture()
        if captured == nil then return nil, capture_err end
    end
    self:preserve_settings(path, book_id)
    if captured then progress = self.store:progress_snapshot() end
    local restore
    local remote_progress = remote_progress_for(book, progress)
    if options.prefer_remote and options.expected_progress_version then
        if not remote_progress or remote_progress.progress_version ~= options.expected_progress_version then
            return nil, _("Reading progress has changed since this prompt appeared.")
        end
    end
    local base_progress_version = options.prefer_remote
        and (remote_progress and type(remote_progress.progress_version) == "string"
            and remote_progress.progress_version or nil)
        or observed_progress_version(book, progress, self.store, self.device_id)
    if options.prefer_remote then
        if remote_progress and remote_progress.chapter_id == chapter.chapter_id then
            restore = { chapter_progress = fraction(remote_progress.chapter_progress) or 0 }
        end
    elseif options.from_start then
        restore = { chapter_progress = 0 }
    else
        local pending = progress and progress.pending[book_id]
        local local_progress = local_progress_for(book, progress)
        local version = progress and progress.versions[book_id]
        if pending and pending.binding_version == book.binding_version and pending.chapter_id == chapter.chapter_id then
            restore = { chapter_progress = pending.chapter_progress }
        elseif local_progress and local_progress.chapter_id == chapter.chapter_id
                and remote_progress and remote_progress.chapter_id == chapter.chapter_id
                and matches_remote(version, local_progress, remote_progress) then
            restore = { chapter_progress = local_progress.chapter_progress, local_position = local_progress.local_position }
        elseif options.resume and remote_progress and remote_progress.chapter_id == chapter.chapter_id then
            restore = { chapter_progress = fraction(remote_progress.chapter_progress) }
        elseif options.resume and not remote_progress and local_progress
                and local_progress.chapter_id == chapter.chapter_id then
            restore = { chapter_progress = local_progress.chapter_progress, local_position = local_progress.local_position }
        end
    end
    local saved, save_err = self.store:save_reader_state{
        book_id = book_id, chapter_id = chapter.chapter_id, chapter_index = chapter.chapter_index,
        binding_version = book.binding_version, base_progress_version = base_progress_version,
        content_hash = chapter.content_hash, path = path,
    }
    if not saved then
        pending_restore = nil
        return nil, save_err
    end
    self.active = nil
    self.last_saved = nil
    pending_restore = restore and {
        path = path,
        book_id = book_id,
        chapter_id = chapter.chapter_id,
        binding_version = book.binding_version,
        content_hash = chapter.content_hash,
        restore = restore,
        prefer_remote = options.prefer_remote == true,
    } or nil
    if self.ui.document and type(self.ui.switchDocument) == "function" then
        self.ui:switchDocument(path, true)
    elseif type(self.ui.showReader) == "function" then
        self.ui:showReader(path, nil, true)
    elseif type(self.ui.openFile) == "function" then
        self.ui:openFile(path)
    else
        pending_restore = nil
        return nil, _("KOReader cannot open this document.")
    end
    return true, path
end

function Reader:_measure_rolling(session)
    if not self.ui.rolling then return nil end
    local ok, ratio = pcall(self.ui.rolling.getLastPercent, self.ui.rolling)
    ratio = ok and fraction(ratio)
    if not ratio then return nil end
    local anchor = self.ui.rolling.xpointer
    if type(anchor) ~= "string" and self.ui.document.getXPointer then
        local got, value = pcall(self.ui.document.getXPointer, self.ui.document)
        if got then anchor = value end
    end
    return {
        session = copy(session), ratio = ratio,
        local_position = { content_hash = session.content_hash, xpointer = type(anchor) == "string" and anchor or nil },
    }
end

function Reader:_measure_book(book, session)
    if not session then return nil end
    if self:_is_epub_session(session) then
        return self:_epub_measure(session)
    end
    return self:_measure_rolling(session)
end

function Reader:measure()
    local session = self:session()
    if not session then return nil end
    if self:_is_epub_session(session) then
        return self:_epub_measure(session)
    end
    return self:_measure_book(nil, session)
end

function Reader:capture()
    if not self.device_id or self.suppress_capture then return false end
    local session = self:session()
    if not session or has_pending_restore(session) or self.restore_in_progress == session.path then
        return false
    end
    local measured = self:measure()
    if not measured then return false end
    local previous = self.last_saved
    if previous and previous.session.path == measured.session.path and previous.ratio == measured.ratio
            and previous.local_position.xpointer == measured.local_position.xpointer
            and previous.local_position.page == measured.local_position.page then
        self:cancel_capture()
        return false
    end
    local measured_session = measured.session
    local event, err = self.store:queue_progress(self.device_id, {
        book_id = measured_session.book_id, chapter_id = measured_session.chapter_id, chapter_index = measured_session.chapter_index,
        chapter_progress = measured.ratio, binding_version = measured_session.binding_version,
        base_progress_version = measured_session.base_progress_version,
    }, measured.local_position)
    if not event then return nil, err end
    self.last_saved = measured
    self:cancel_capture()
    if self.on_progress then self.on_progress(measured) end
    return true
end

function Reader:cancel_capture()
    if self.capture_job then self.scheduler:unschedule(self.capture_job); self.capture_job = nil end
    self.capture_since = nil
end

function Reader:page_changed()
    if not self:session() then return end
    local now = self.now()
    if not self.capture_since then self.capture_since = now end
    local elapsed = math.max(0, time.to_s(now - self.capture_since))
    local delay = math.max(0, math.min(CAPTURE_DEBOUNCE_SECONDS, CAPTURE_MAX_DELAY_SECONDS - elapsed))
    if self.capture_job then self.scheduler:unschedule(self.capture_job) end
    self.capture_job = function()
        self.capture_job = nil
        self.capture_since = nil
        local saved, err = self:capture()
        if saved == nil and self.on_error then self.on_error(err) end
    end
    self.scheduler:scheduleIn(delay, self.capture_job)
end

function Reader:close(silent)
    self:cancel_capture()
    local saved, err = self:capture()
    if saved == nil and not silent and self.on_error then self.on_error(err) end
    return saved, err
end

function Reader:advance(offset)
    local session = self:session()
    if not session then return false end
    if self:_is_epub_session(session) then return false end
    local book, err = self.store:book(session.book_id)
    if not book then return nil, err end
    local current = self:chapter_position(book, session.chapter_id)
    if not current then return nil, _("The current chapter is no longer in the published table of contents.") end
    local next_position = current + offset
    if next_position < 1 or next_position > #book.chapters then return false end
    return self:_open_book(book, next_position, { from_start = true })
end

function Reader:install_hooks()
    local controller, status, toc = self, self.ui.status, self.ui.toc
    if status and type(status.onEndOfBook) == "function" and not status._legado_server_end then
        local original = status.onEndOfBook
        status._legado_server_end = true
        status.onEndOfBook = function(instance, ...)
            local session = controller:session()
            if session and controller:_is_epub_session(session) then
                return original(instance, ...)
            end
            local book = session and controller.store:book(session.book_id)
            local position = book and controller:chapter_position(book, session.chapter_id)
            if position and position < #book.chapters then
                if not controller.transition_pending then
                    controller.transition_pending = true
                    controller.scheduler:nextTick(function()
                        controller.transition_pending = false
                        local opened, err = controller:advance(1)
                        if opened == nil and controller.on_error then controller.on_error(err) end
                    end)
                end
                return true
            end
            return original(instance, ...)
        end
    end
    if toc and type(toc.onShowToc) == "function" and not toc._legado_server_toc then
        local original = toc.onShowToc
        toc._legado_server_toc = true
        toc.onShowToc = function(instance, ...)
            local session = controller:session()
            if session and controller:_is_epub_session(session) then
                return original(instance, ...)
            end
            if session and controller.on_toc then controller.on_toc(session.book_id); return true end
            return original(instance, ...)
        end
    end
end

function Reader:ready()
    self:install_hooks()
    local session = self:session()
    if not session then return end
    if self:_is_epub_session(session) then
        if type(session.chapters) ~= "table" then
            local book, book_err = self.store:book(session.book_id)
            if not book then if self.on_error then self.on_error(book_err) end; return end
            if not book.epub or self.store:is_null(book.epub)
                    or session.artifact_sha256 ~= book.epub.sha256
                    or session.binding_version ~= book.binding_version
                    or (session.toc_version and session.toc_version ~= book.toc_version) then
                if self.on_error then self.on_error(_("Cannot map the saved position to this document.")) end
                return
            end
            session.chapters = chapter_snapshot(book)
            local saved, save_err = self.store:save_reader_state(session)
            if not saved then if self.on_error then self.on_error(save_err) end; return end
        end
        local disk_restore = type(session.restore) == "table" and session.restore or nil
        if disk_restore then
            self.restore_in_progress = session.path
            session.restore = nil
            local saved, save_err = self.store:save_reader_state(session)
            if not saved then if self.on_error then self.on_error(save_err) end; return end
        end
        local restore, prefer_remote = take_pending_restore(session)
        restore = restore or disk_restore
        if restore then self.restore_in_progress = session.path end
        self.scheduler:nextTick(function()
            if self:_file() ~= session.path then
                if self.restore_in_progress == session.path then self.restore_in_progress = nil end
                return
            end
            local restored
            if restore then
                local restore_err
                restored, restore_err = self:_restore_epub(session, restore)
                if restored == nil and self.on_error then self.on_error(restore_err) end
            end
            if self.restore_in_progress == session.path then self.restore_in_progress = nil end
            if prefer_remote and restored then
                self.last_saved = self:measure()
            end
            self:page_changed()
        end)
        return
    end
    local disk_restore = type(session.restore) == "table" and session.restore or nil
    if disk_restore then
        self.restore_in_progress = session.path
        session.restore = nil
        local saved, err = self.store:save_reader_state(session)
        if not saved then if self.on_error then self.on_error(err) end; return end
    end
    local restore, prefer_remote = take_pending_restore(session)
    restore = restore or disk_restore
    if type(restore) == "table" then
        self.restore_in_progress = session.path
        self.scheduler:nextTick(function()
            if self:_file() ~= session.path then
                if self.restore_in_progress == session.path then self.restore_in_progress = nil end
                return
            end
            local local_position = restore.local_position
            if type(local_position) == "table" and local_position.content_hash == session.content_hash
                    and type(local_position.xpointer) == "string" then
                self.ui:handleEvent(self.event:new("GotoXPointer", local_position.xpointer))
            elseif fraction(restore.chapter_progress) then
                self.ui:handleEvent(self.event:new("GotoPercent", fraction(restore.chapter_progress) * 100))
            end
            if self.restore_in_progress == session.path then self.restore_in_progress = nil end
            if prefer_remote then
                self.last_saved = self:measure()
            end
            self:page_changed()
        end)
    else
        self:page_changed()
    end
end

return Reader
