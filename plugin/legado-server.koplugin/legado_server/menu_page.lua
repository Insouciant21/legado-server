local Menu = require("ui/widget/menu")

local MenuPage = Menu:extend{
    covers_fullscreen = true,
    is_popout = false,
    is_borderless = true,
}

function MenuPage.filterChapterIndices(chapters, query, reverse)
    local trimmed = type(query) == "string" and query:match("^%s*(.-)%s*$") or ""
    if trimmed == "" then return nil end
    local needle = trimmed:lower()
    local exact_num = trimmed:match("^%d+$") and tonumber(trimmed) or nil
    local indices = {}
    local seen = {}
    if exact_num and exact_num >= 1 and exact_num <= #chapters then
        indices[#indices + 1] = exact_num
        seen[exact_num] = true
    end
    local start_idx = reverse and #chapters or 1
    local end_idx = reverse and 1 or #chapters
    local step = reverse and -1 or 1
    for chapter_index = start_idx, end_idx, step do
        if not seen[chapter_index] then
            local chapter = chapters[chapter_index]
            local title = type(chapter) == "table" and type(chapter.title) == "string"
                and chapter.title:lower() or ""
            if title:find(needle, 1, true) then
                indices[#indices + 1] = chapter_index
                seen[chapter_index] = true
            end
        end
    end
    return indices
end

-- LuaJIT 5.1 only honours __len on userdata. KOReader indexes visible
-- rows directly and uses #item_table for page numbers and keyboard jumps.
function MenuPage.chapterItems(chapters, current, options)
    local _ = require("gettext")
    local T = require("ffi/util").template
    options = type(options) == "table" and options or {}
    local reverse = options.reverse == true
    local whole_book = options.whole_book == true
    local indices = type(options.indices) == "table" and options.indices or nil
    local count = indices and #indices or #chapters
    local visible_current
    if type(current) == "number" and current >= 1 and current <= #chapters then
        if indices then
            for pos, src_idx in ipairs(indices) do
                if src_idx == current then
                    visible_current = pos
                    break
                end
            end
        elseif reverse then
            visible_current = #chapters - current + 1
        else
            visible_current = current
        end
    end

    local items = newproxy(true)
    local mt = getmetatable(items)
    local visible = setmetatable({}, { __mode = "v" })
    mt.__len = function() return count end
    mt.__index = function(self, index)
        if index == "current" then return visible_current end
        if type(index) ~= "number" then return end
        if visible[index] then return visible[index] end
        local src_index
        if indices then
            src_index = indices[index]
        elseif reverse then
            src_index = #chapters - index + 1
        else
            src_index = index
        end
        local chapter = src_index and chapters[src_index]
        if not chapter then return end
        local is_current = current == src_index
        local mandatory
        if whole_book and chapter.status == "ready" then
            mandatory = is_current and _("Current") or ""
        else
            local availability = chapter.status == "ready" and _("Offline") or _("Pending download")
            mandatory = is_current and T(_("Current · %1"), availability) or availability
        end
        local item = {
            text = chapter.title,
            mandatory = mandatory,
            chapter_id = chapter.chapter_id,
            chapter_position = src_index,
            bold = is_current,
        }
        visible[index] = item
        return item
    end
    return items, visible_current
end

return MenuPage
