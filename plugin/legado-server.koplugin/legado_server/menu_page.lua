local Menu = require("ui/widget/menu")

local MenuPage = Menu:extend{
    covers_fullscreen = true,
    is_popout = false,
    is_borderless = true,
}

-- LuaJIT 5.1 only honours __len on userdata. KOReader indexes visible
-- rows directly and uses #item_table for page numbers and keyboard jumps.
function MenuPage.chapterItems(chapters, current)
    local _ = require("gettext")
    local T = require("ffi/util").template
    local items = newproxy(true)
    local mt = getmetatable(items)
    local visible = setmetatable({}, { __mode = "v" })
    mt.__len = function() return #chapters end
    mt.__index = function(self, index)
        if index == "current" then return current end
        if type(index) ~= "number" then return end
        if visible[index] then return visible[index] end
        local chapter = chapters[index]
        if not chapter then return end
        local availability = chapter.status == "ready" and _("Offline") or _("Pending download")
        local item = {
            text = chapter.title,
            mandatory = current == index and T(_("Current · %1"), availability) or availability,
            chapter_id = chapter.chapter_id,
            bold = current == index,
        }
        visible[index] = item
        return item
    end
    return items
end

return MenuPage
