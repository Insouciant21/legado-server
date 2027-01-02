-- The foreground reader owns one chapter snapshot. Publish its new bytes
-- before switching reader.json, so an interrupted open leaves the old pair.
local Digest = require("legado_server/digest")
local Snapshot = {}
local LIMIT = 16 * 1024 * 1024

local function key(state)
    if type(state.artifact_sha256) ~= "string" then return end
    return Digest.hex(table.concat({ state.book_id, state.artifact_sha256,
        state.binding_version or "", state.toc_version or "" }, "\0"))
end

local function path(store, id)
    return store.root .. "/reader-toc-" .. id
end

local function compress(data)
    local zstd = require("ffi/zstd")
    local ffi = require("ffi")
    local ptr, size = zstd.zstd_compress(data, #data, 1)
    local result = ffi.string(ptr, size)
    ffi.C.free(ptr)
    return result
end

local function decompress(data)
    local zstd = require("ffi/zstd")
    local ffi = require("ffi")
    local lib = ffi.loadlib("zstd", "1")
    -- KOReader allocates the advertised frame size before decoding.
    local bytes = tonumber(lib.ZSTD_getFrameContentSize(data, #data))
    assert(bytes > 0 and bytes <= LIMIT, "invalid chapter frame size")
    local ptr, size = zstd.zstd_uncompress(data, #data)
    local result = ffi.string(ptr, size)
    ffi.C.free(ptr)
    return result
end

local function verified_bytes(store, state)
    local ref = state.chapter_snapshot
    assert(type(ref) == "table" and ref.id and ref.id == key(state))
    local bytes = assert(store.fs:read(path(store, ref.id), LIMIT))
    assert(require("legado_server/book_index").matches(bytes, ref.hash))
    return bytes
end

local function load_chapters(store, state)
    local ref = state.chapter_snapshot
    local bytes = verified_bytes(store, state)
    local chapters = store.json.decode(ref.compressed and decompress(bytes) or bytes)
    assert(type(chapters) == "table" and #chapters == ref.count)
    return chapters
end

function Snapshot.load(store, document_path)
    local state = store:_load("reader", {})
    if state.chapter_snapshot and (not document_path or document_path == state.path) then
        local ok, chapters = pcall(load_chapters, store, state)
        if ok then
            state.chapters = chapters
        else
            -- Reader:ready can repair from a matching published version.
            state.chapter_snapshot = false
        end
    end
    return state
end

-- The foreground is the only writer. Reconcile only after the session
-- commit, including orphan files from an interrupted document switch.
local function collect(store, current)
    for index, name in ipairs(store.fs:list(store.root) or {}) do
        local id, suffix = name:match("^reader%-toc%-([0-9a-f]+)(.*)$")
        if id and #id == 64 and id ~= current
                and (suffix == "" or suffix == ".part" or suffix == ".lock") then
            store.fs:remove(store.root .. "/" .. name)
        end
    end
end

function Snapshot.save(store, state)
    local id = key(state)
    if not state.chapters or not id then
        assert(store:_save("reader", state))
        pcall(collect, store)
        return true
    end
    local loaded, old = pcall(store._load, store, "reader", {})
    local ref = loaded and old.chapter_snapshot
    -- A failed decode invalidates reuse even if the stored digest matches.
    if state.chapter_snapshot == false or type(ref) ~= "table" or ref.id ~= id or ref.count ~= #state.chapters
            or not store.fs:exists(path(store, id))
            or (not state.chapter_snapshot and not pcall(verified_bytes, store, old)) then
        local data = store.json.encode(state.chapters)
        assert(#data <= LIMIT, "chapter snapshot exceeds size limit")
        local compressed, bytes = pcall(compress, data)
        if not compressed or #bytes >= #data then bytes, compressed = data, false end
        ref = { id = id, compressed = compressed, count = #state.chapters,
            hash = require("legado_server/book_index").digest(bytes) }
        assert(store.fs:atomic_write(path(store, id), bytes))
    end
    local small = { chapter_snapshot = ref }
    for name, value in pairs(state) do
        if name ~= "chapters" and name ~= "chapter_snapshot" then small[name] = value end
    end
    assert(store:_save("reader", small))
    state.chapter_snapshot = ref
    pcall(collect, store, id)
    return true
end

return Snapshot
