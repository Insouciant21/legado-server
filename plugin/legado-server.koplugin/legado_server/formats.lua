-- Keep wire and on-disk extensions independent of KOReader's MIME aliases.
local Formats = { media_extensions = {} }
local MOBI8 = "application/vnd.amazon.mobi8-ebook"
local extensions = {}

local function register(extension, media_type)
    extensions[#extensions + 1] = extension
    Formats.media_extensions[media_type] = extension
end

register("epub", "application/epub+zip")
register("mobi", "application/x-mobipocket-ebook")
register("azw", "application/vnd.amazon.ebook")
register("azw3", MOBI8)
register("pdf", "application/pdf")
register("cbz", "application/vnd.comicbook+zip")
register("cbr", "application/vnd.comicbook-rar")

-- getProvider() falls back to the text reader for unknown suffixes.
-- Only advertise actual document handlers. Let KOReader choose among
-- native handlers, including the user's preferred provider, at open time.
function Formats.for_path(path)
    local registry = require("document/documentregistry")
    if registry:getProviders(path) then return true end
    if path:sub(-5):lower() == ".azw3" then
        for index, entry in ipairs(registry:getProviders("book.azw") or {}) do
            if entry.mimetype == MOBI8 then return true, entry.provider end
        end
    end
    return false
end

function Formats.supported()
    local supported = {}
    for index, extension in ipairs(extensions) do
        if Formats.for_path("book." .. extension) then
            supported[#supported + 1] = extension
        end
    end
    return table.concat(supported, ",")
end

return Formats
