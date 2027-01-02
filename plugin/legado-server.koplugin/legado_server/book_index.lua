-- Byte ranges into the compact state.json emitted by RapidJSON. The index
-- is disposable. Only RapidJSON decodes keys and book contents.
local Hashoir = require("ffi/hashoir")
local BookIndex = {}

function BookIndex.digest(data)
    local hash = Hashoir:new()
    local value = hash:update(data, #data):hexdigest()
    hash:free()
    return value
end

local QUOTE, ESCAPE, OPEN, CLOSE = string.byte('"\\{}', 1, 4)

function BookIndex.build(data, json, revision)
    local ranges = {}
    local depth, pos = 0, 1
    local quoted, books_start, key_start, book_start
    -- Count objects, ignoring escaped quotes and braces inside strings.
    -- Only direct members of the top-level "books" object are book records.
    while pos <= #data do
        local byte = data:byte(pos)
        if quoted then
            if byte == ESCAPE then
                pos = pos + 1
            elseif byte == QUOTE then
                quoted = nil
            end
        elseif byte == QUOTE then
            quoted = true
            if depth == 1 and data:sub(pos, pos + 8) == '"books":{' then
                books_start = pos + 8
            elseif books_start and depth == 2 then
                key_start = pos
            end
        elseif byte == OPEN then
            depth = depth + 1
            if books_start and depth == 3 then book_start = pos end
        elseif byte == CLOSE then
            if books_start and depth == 2 then
                -- Verify the enclosing snapshot without decoding its chapter graph.
                local header = json.decode(data:sub(1, books_start) .. data:sub(pos))
                if header.protocol_version == 1 and header.state_revision == revision then return ranges end
                return nil
            end
            if books_start and depth == 3 then
                if not key_start or data:sub(book_start - 2, book_start - 1) ~= '":' then return nil end
                local id = json.decode(data:sub(key_start, book_start - 2))
                local bytes = data:sub(book_start, pos)
                ranges[id] = { offset = book_start - 1, length = #bytes, hash = BookIndex.digest(bytes) }
                key_start = nil
            end
            depth = depth - 1
        end
        pos = pos + 1
    end
end

function BookIndex.matches(data, hash)
    return data and BookIndex.digest(data) == hash
end

return BookIndex
