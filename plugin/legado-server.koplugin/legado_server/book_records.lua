-- Only the sync worker publishes records. state.json is the commit point:
-- it contains either legacy inline books or small references to immutable files.
local BookIndex = require("legado_server/book_index")
local Records = {}

local function directory(store)
    return store.root .. "/book-records"
end

local function filename(hash)
    assert(type(hash) == "string" and #hash == 16 and hash:match("^[0-9a-f]+$"),
        "invalid book record identity")
    return hash .. ".json"
end

local function put(store, book, limit)
    local bytes = store.json.encode(book)
    assert(#bytes <= limit, "book record exceeds size limit")
    local hash = BookIndex.digest(bytes)
    local path = directory(store) .. "/" .. filename(hash)
    if store.fs:exists(path) then
        local existing = store.fs:read(path, limit)
        if existing == bytes then return hash end
        assert(not BookIndex.matches(existing, hash), "book record collision")
    end
    assert(store.fs:atomic_write(path, bytes))
    return hash
end

function Records.prepare(store, state, limit)
    assert(store.fs:mkdir(directory(store)))
    state.staged_records = store:array()
    for id, book in pairs(state.books) do
        if type(book.chapters) == "table" then
            assert(id == book.book_id, "invalid book identity")
            table.insert(state.staged_records, id)
            state.books[id] = {
                book_id = id, title = book.title, author = book.author,
                binding_version = book.binding_version, toc_version = book.toc_version,
                epub = book.epub, chapter_count = #book.chapters,
                record_hash = put(store, book, limit),
            }
        else
            assert(book.book_id == id and store.fs:exists(directory(store) .. "/" .. filename(book.record_hash)),
                "missing published book record")
        end
    end
end

local function verified_bytes(store, entry, limit)
    local path = directory(store) .. "/" .. filename(entry.record_hash)
    local bytes = assert(store.fs:read(path, limit))
    assert(BookIndex.matches(bytes, entry.record_hash), "damaged book record")
    return bytes
end

function Records.resolve(store, entry, limit)
    if entry.chapters then return entry end
    local bytes = verified_bytes(store, entry, limit)
    local book = store.json.decode(bytes)
    assert(book.book_id == entry.book_id and book.binding_version == entry.binding_version
        and book.toc_version == entry.toc_version and #book.chapters == entry.chapter_count,
        "mismatched book record")
    return book, bytes
end

-- After publication, remove only unreferenced records and their own companions.
-- A foreground lookup racing retirement retries against the current manifest.
function Records.collect(store, state)
    local keep = {}
    for id, entry in pairs(state.books) do keep[filename(entry.record_hash)] = true end
    local dir = directory(store)
    for index, name in ipairs(store.fs:list(dir) or {}) do
        local hash, suffix = name:match("^([0-9a-f]+)%.json(.*)$")
        if hash and #hash == 16 and not keep[filename(hash)]
                and (suffix == "" or suffix == ".part" or suffix == ".lock") then
            store.fs:remove(dir .. "/" .. name)
        end
    end
end

-- Never acknowledge an interrupted publication with missing or torn data.
-- Recheck just the records introduced by this commit, including migration.
function Records.before_ack(store, revision, limit)
    local state = assert(store:_manifest())
    assert(state.state_revision == revision, "library changed before acknowledgement")
    for index, id in ipairs(state.staged_records or {}) do
        verified_bytes(store, state.books[id], limit)
    end
    pcall(Records.collect, store, state)
end

return Records
