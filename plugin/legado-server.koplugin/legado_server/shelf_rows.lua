local BD = require("ui/bidi")
local Blitbuffer = require("ffi/blitbuffer")
local GestureRange = require("ui/gesturerange")
local InputContainer = require("ui/widget/container/inputcontainer")
local Size = require("ui/size")
local TextWidget = require("ui/widget/textwidget")

local ShelfRows = InputContainer:extend{}

function ShelfRows:init()
    self.rows = {}
    self.ges_events = {
        TapBook = { GestureRange:new{ ges = "tap", range = self.viewport } },
        HoldBook = { GestureRange:new{ ges = "hold", range = self.viewport } },
        SwipePage = { GestureRange:new{ ges = "swipe", range = self.viewport } },
    }
end

function ShelfRows:makeRow(item)
    local width = self.dimen.w - 2 * Size.padding.fullscreen
    local progress = TextWidget:new{
        text = item.mandatory or "",
        face = self.progress_face,
        bold = item.bold,
        fgcolor = item.bold and Blitbuffer.COLOR_BLACK or Blitbuffer.COLOR_DARK_GRAY,
        max_width = math.floor(width * 0.42),
    }
    local title_width = math.max(1, width - progress:getSize().w - Size.span.horizontal_default)
    local title = TextWidget:new{
        text = item.title_text or item.sort_title or (item.text or ""):gsub("\n", " · "),
        face = self.title_face,
        bold = item.bold,
        fgcolor = Blitbuffer.COLOR_BLACK,
        max_width = title_width,
    }
    local subtitle_text = type(item.subtitle_text) == "string" and item.subtitle_text or ""
    local subtitle = subtitle_text ~= "" and TextWidget:new{
        text = subtitle_text,
        face = self.meta_face or self.progress_face,
        fgcolor = Blitbuffer.COLOR_DARK_GRAY,
        max_width = width,
    } or nil
    local percent = tonumber(item.progress_percent) or 0
    if percent < 0 then percent = 0 elseif percent > 1 then percent = 1 end
    return {
        title = title,
        subtitle = subtitle,
        progress = progress,
        percent = percent,
    }
end

local function freeRow(row)
    row.title:free()
    if row.subtitle then row.subtitle:free() end
    row.progress:free()
end

function ShelfRows:free()
    for row_index, row in pairs(self.rows) do freeRow(row) end
    self.rows = {}
end

function ShelfRows:paintTo(bb, x, y)
    self.painted_top = y
    local left = x + Size.padding.fullscreen
    local right = x + self.dimen.w - Size.padding.fullscreen
    local width = math.max(1, right - left)
    local mirrored = BD.mirroredUILayout()
    local bar_h = math.max(2, Size.line.thick)
    local divider_h = Size.line.thin
    local pad_v = Size.span.vertical_default

    for row_index = 1, #self.items do
        local row = self.rows[row_index] or self:makeRow(self.items[row_index])
        self.rows[row_index] = row
        local top = y + (row_index - 1) * self.row_height
        local title_size = row.title:getSize()
        local progress_size = row.progress:getSize()
        local title_x = mirrored and right - title_size.w or left
        local progress_x = mirrored and left or right - progress_size.w

        local title_y = top + pad_v
        local progress_y = title_y + math.max(0, math.floor((title_size.h - progress_size.h) / 2))
        row.title:paintTo(bb, title_x, title_y)
        row.progress:paintTo(bb, progress_x, progress_y)

        if row.subtitle then
            local sub_size = row.subtitle:getSize()
            local sub_x = mirrored and right - sub_size.w or left
            local sub_y = title_y + title_size.h + math.max(2, math.floor(pad_v / 2))
            row.subtitle:paintTo(bb, sub_x, sub_y)
        end

        -- Thin high-contrast reading progress bar above the row divider.
        local bar_y = top + self.row_height - divider_h - bar_h - math.max(2, math.floor(pad_v / 2))
        bb:paintRect(left, bar_y, width, bar_h, Blitbuffer.COLOR_GRAY_D)
        if row.percent > 0 then
            local fill_w = math.max(bar_h, math.floor(width * row.percent + 0.5))
            if fill_w > width then fill_w = width end
            local fill_x = mirrored and (right - fill_w) or left
            bb:paintRect(fill_x, bar_y, fill_w, bar_h, Blitbuffer.COLOR_BLACK)
        end

        bb:paintRect(left, top + self.row_height - divider_h, width, divider_h, Blitbuffer.COLOR_GRAY)
    end
end

function ShelfRows:bookAt(position)
    if not self.painted_top or not position then return nil end
    local offset = position.y - self.painted_top
    if offset < 0 then return nil end
    local index = math.floor(offset / self.row_height) + 1
    if index >= 1 and index <= #self.items then
        return self.items[index]
    end
end

function ShelfRows:onTapBook(args, gesture)
    local item = self:bookAt(gesture.pos)
    if item then self.on_select(item) end
    return item ~= nil
end

function ShelfRows:onHoldBook(args, gesture)
    local item = self:bookAt(gesture.pos)
    if item then self.on_hold(item) end
    return item ~= nil
end

function ShelfRows:onSwipePage(args, gesture)
    if type(self.on_page_delta) ~= "function" then return false end
    local direction = gesture and gesture.direction
    if type(direction) == "string" and type(BD.flipDirectionIfMirroredUILayout) == "function" then
        direction = BD.flipDirectionIfMirroredUILayout(direction)
    end
    if direction == "west" or direction == "north" then
        return self.on_page_delta(1)
    elseif direction == "east" or direction == "south" then
        return self.on_page_delta(-1)
    end
    return false
end

return ShelfRows
