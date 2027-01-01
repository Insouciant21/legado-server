-- SHA-256 for sync artifacts and stable local identifiers.
local sha256 = require("ffi/sha2").sha256

local Digest = {}

function Digest.hex(value)
    assert(type(value) == "string", "SHA-256 input must be bytes")
    return sha256(value)
end

function Digest.file(path)
    local quoted = "'" .. path:gsub("'", "'\\''") .. "'"
    local pipe = io.popen("sha256sum " .. quoted .. " 2>/dev/null", "r")
    if pipe then
        local line = pipe:read("*l")
        local ok = pipe:close()
        local digest = line and line:match("^([0-9a-fA-F]+)%s")
        if ok and digest and #digest == 64 then return digest:lower() end
    end
    local file, err = io.open(path, "rb")
    if not file then return nil, err end
    local update = sha256()
    local value, read_err = file:read(64 * 1024)
    while value do
        update(value)
        value, read_err = file:read(64 * 1024)
    end
    file:close()
    if read_err then return nil, read_err end
    return update()
end

return Digest
