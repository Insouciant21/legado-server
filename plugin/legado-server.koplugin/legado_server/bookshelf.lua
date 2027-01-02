local Blitbuffer = require("ffi/blitbuffer")
local Button = require("ui/widget/button")
local ButtonDialog = require("ui/widget/buttondialog")
local CenterContainer = require("ui/widget/container/centercontainer")
local Device = require("device")
local Font = require("ui/font")
local FrameContainer = require("ui/widget/container/framecontainer")
local Geom = require("ui/geometry")
local HorizontalGroup = require("ui/widget/horizontalgroup")
local InputContainer = require("ui/widget/container/inputcontainer")
local InputDialog = require("ui/widget/inputdialog")
local MenuPage = require("legado_server/menu_page")
local ShelfRows = require("legado_server/shelf_rows")
local Size = require("ui/size")
local TextWidget = require("ui/widget/textwidget")
local TitleBar = require("ui/widget/titlebar")
local UIManager = require("ui/uimanager")
local VerticalGroup = require("ui/widget/verticalgroup")
local T = require("ffi/util").template
local _ = require("gettext")
local C_ = _.pgettext
local Screen = Device.screen

local VALID_GROUPS = { all = true, read = true, unread = true, reading = true }
local VALID_SORTS = { recent = true, title = true }

local function normalizeGroup(value)
    return VALID_GROUPS[value] and value or "reading"
end

local function normalizeSort(value)
    return VALID_SORTS[value] and value or "recent"
end

local function newerDecimal(left, right)
    if left == right then return false end
    if type(left) ~= "string" or left == "" then return false end
    if type(right) ~= "string" or right == "" then return true end
    return #left > #right or (#left == #right and left > right)
end

local function compareByTitle(left, right)
    local left_title = tostring(left.sort_title or left.text or "")
    local right_title = tostring(right.sort_title or right.text or "")
    if left_title == right_title then
        return tostring(left.book_id or "") < tostring(right.book_id or "")
    end
    return left_title < right_title
end

local function normalizeUtcTimestamp(value)
    if type(value) ~= "string" or value == "" then return nil end
    local base, frac = value:match("^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d)%.?(%d*)Z$")
    if not base then return value end
    return base .. "." .. (frac .. "000000000"):sub(1, 9) .. "Z"
end

local function compareByRecent(left, right)
    if (left.is_active == true) ~= (right.is_active == true) then
        return left.is_active == true
    end
    local left_time = left._sort_time
    local right_time = right._sort_time
    if left_time == nil then left_time = normalizeUtcTimestamp(left.last_read_at) or false end
    if right_time == nil then right_time = normalizeUtcTimestamp(right.last_read_at) or false end
    if left_time ~= right_time then
        if left_time and right_time then return left_time > right_time end
        return left_time ~= false
    end
    local left_seq = type(left.local_seq) == "string" and left.local_seq ~= "" and left.local_seq or nil
    local right_seq = type(right.local_seq) == "string" and right.local_seq ~= "" and right.local_seq or nil
    if left_seq ~= right_seq then
        return newerDecimal(left_seq, right_seq)
    end
    return compareByTitle(left, right)
end

local function prepareGroups(source_groups, sort_mode, search_query)
    local sort = normalizeSort(sort_mode)
    local query = type(search_query) == "string" and search_query:match("^%s*(.-)%s*$"):lower() or ""
    local comparator = sort == "title" and compareByTitle or compareByRecent
    if sort == "recent" then
        for item_index, item in ipairs(source_groups and source_groups.all or {}) do
            if item._sort_time == nil then
                item._sort_time = normalizeUtcTimestamp(item.last_read_at) or false
            end
        end
    end
    local result = {}
    for group_index, name in ipairs({ "all", "read", "unread", "reading" }) do
        local filtered = {}
        for item_index, item in ipairs(source_groups and source_groups[name] or {}) do
            if query == "" then
                filtered[#filtered + 1] = item
            else
                local haystack = item.search_text or tostring(item.text or ""):lower()
                if haystack:find(query, 1, true) then
                    filtered[#filtered + 1] = item
                end
            end
        end
        table.sort(filtered, comparator)
        result[name] = filtered
    end
    return result
end

local Tab = Button:extend{ bordersize = 0, radius = 0 }

function Tab:paintTo(bb, x, y)
    Button.paintTo(self, bb, x, y)
    local line = self.tab_active and Size.line.thick or Size.line.thin
    local color = self.tab_active and Blitbuffer.COLOR_BLACK or Blitbuffer.COLOR_GRAY
    bb:paintRect(x, y + self.dimen.h - line, self.dimen.w, line, color)
end

local Header = VerticalGroup:extend{}

function Header:getHeight()
    return self:getSize().h
end

function Header:generateVerticalLayout()
    local layout = self[1]:generateVerticalLayout()
    for tab_index, tab in ipairs(self[2]) do
        layout[#layout + 1] = { tab }
    end
    return layout
end

local function headerSubtitle(shelf)
    if type(shelf.search_query) == "string" and shelf.search_query ~= "" then
        return T(_("Filter: %1 · Tap to resume"), shelf.search_query)
    end
    if shelf.sort_mode == "title" then
        return _("Title order · Tap to resume · Hold for options")
    end
    return _("Recently read · Tap to resume · Hold for options")
end

local function makeHeader(shelf, width)
    local groups = {
        { "all", C_("Bookshelf tab", "All") },
        { "read", C_("Bookshelf tab", "Read") },
        { "unread", C_("Bookshelf tab", "Unread") },
        { "reading", C_("Bookshelf tab", "Reading") },
    }
    local row = HorizontalGroup:new{}
    shelf.tab_buttons = {}
    for tab_index, group in ipairs(groups) do
        local name, label = group[1], group[2]
        local tab = Tab:new{
            text = T("%1 (%2)", label, #shelf.items_by_group[name]),
            width = math.floor(width * tab_index / #groups) - math.floor(width * (tab_index - 1) / #groups),
            height = Size.item.height_default,
            tab_active = shelf.selected_group == name,
            show_parent = shelf,
            callback = function() shelf:selectGroup(name) end,
        }
        row[#row + 1] = tab
        shelf.tab_buttons[name] = tab
    end
    return Header:new{
        TitleBar:new{
            width = width,
            title = _("My Books"),
            subtitle = headerSubtitle(shelf),
            align = "center",
            fullscreen = true,
            left_icon = "appbar.menu",
            left_icon_tap_callback = function() shelf:showOptions() end,
            left_icon_hold_callback = function() shelf:promptSearch() end,
            close_callback = function() shelf:onClose() end,
            show_parent = shelf,
        },
        row,
    }
end

local function selectTab(shelf, name)
    if name == shelf.selected_group then return false end
    shelf.tab_buttons[shelf.selected_group].tab_active = false
    shelf.tab_buttons[name].tab_active = true
    shelf.selected_group = name
    return true
end

local function showShelfOptions(shelf)
    local dialog
    local search_row = {
        {
            text = _("Search books"),
            callback = function()
                UIManager:close(dialog)
                shelf:promptSearch()
            end,
        },
    }
    if type(shelf.search_query) == "string" and shelf.search_query ~= "" then
        search_row[#search_row + 1] = {
            text = _("Clear search"),
            callback = function()
                UIManager:close(dialog)
                shelf:setSearchQuery("")
            end,
        }
    end
    local buttons = {
        search_row,
        {
            {
                text = shelf.sort_mode == "recent"
                    and _("Sort: Recently read ✓") or _("Sort: Recently read"),
                callback = function()
                    UIManager:close(dialog)
                    shelf:setSortMode("recent")
                end,
            },
        },
        {
            {
                text = shelf.sort_mode == "title"
                    and _("Sort: Title ✓") or _("Sort: Title"),
                callback = function()
                    UIManager:close(dialog)
                    shelf:setSortMode("title")
                end,
            },
        },
    }
    if type(shelf.on_sync) == "function" then
        buttons[#buttons + 1] = {
            {
                text = _("Sync Now"),
                callback = function()
                    UIManager:close(dialog)
                    shelf.on_sync()
                end,
            },
        }
    end
    dialog = ButtonDialog:new{ buttons = buttons }
    UIManager:show(dialog)
end

local function promptShelfSearch(shelf)
    local dialog
    local row = {
        { text = _("Cancel"), callback = function() UIManager:close(dialog) end },
    }
    if type(shelf.search_query) == "string" and shelf.search_query ~= "" then
        row[#row + 1] = {
            text = _("Clear"),
            callback = function()
                UIManager:close(dialog)
                shelf:setSearchQuery("")
            end,
        }
    end
    row[#row + 1] = {
        text = _("Search"),
        is_enter_default = true,
        callback = function()
            local query = dialog:getInputText() or ""
            UIManager:close(dialog)
            shelf:setSearchQuery(query)
        end,
    }
    dialog = InputDialog:new{
        title = _("Search books"),
        input = shelf.search_query or "",
        input_hint = _("Title or author"),
        buttons = { row },
    }
    UIManager:show(dialog)
    dialog:onShowKeyboard()
end

local function effectiveDefaultGroup(shelf, groups)
    local preferred = normalizeGroup(shelf.preferred_group)
    if not shelf.has_explicit_group
            and #(groups and groups[preferred] or {}) == 0
            and #(groups and groups.all or {}) > 0 then
        return "all"
    end
    return preferred
end

local function initShelfState(shelf)
    if not shelf.all_items_by_group then
        shelf.all_items_by_group = shelf.items_by_group
    end
    shelf.selected_group = normalizeGroup(shelf.selected_group)
    if not shelf.preferred_group then
        shelf.preferred_group = shelf.selected_group
    end
    if shelf.has_explicit_group == nil then
        shelf.has_explicit_group = not shelf.using_default_group
    end
    shelf.sort_mode = normalizeSort(shelf.sort_mode)
    shelf.search_query = type(shelf.search_query) == "string" and shelf.search_query:match("^%s*(.-)%s*$") or ""
    if shelf._prepared_groups then
        shelf.items_by_group = shelf._prepared_groups
        shelf._prepared_groups = nil
    else
        shelf.items_by_group = prepareGroups(shelf.all_items_by_group, shelf.sort_mode, shelf.search_query)
    end
    if not shelf._fallback_applied and shelf.search_query == "" then
        shelf.selected_group = effectiveDefaultGroup(shelf, shelf.items_by_group)
    end
    shelf._fallback_applied = true
end

local function flushPreferences(shelf)
    if shelf._prefs_flushed or shelf._resizing then return end
    shelf._prefs_flushed = true
    if type(shelf.on_preferences_changed) == "function" then
        shelf.on_preferences_changed(shelf.has_explicit_group and shelf.preferred_group or nil, shelf.sort_mode)
    end
end

if not Device:isTouchDevice() then
    local Bookshelf = MenuPage:extend{
        items_per_page = 12,
        items_max_lines = 3,
        selected_group = "reading",
        sort_mode = "recent",
        search_query = "",
    }
    Bookshelf.prepareGroups = prepareGroups

    function Bookshelf:init()
        initShelfState(self)
        if self.custom_title_bar then self.custom_title_bar:free() end
        self.custom_title_bar = makeHeader(self, Screen:getWidth())
        self.item_table = self.items_by_group[self.selected_group]
        MenuPage.init(self)
    end

    function Bookshelf:refreshView(prepared)
        self._prepared_groups = prepared or prepareGroups(self.all_items_by_group, self.sort_mode, self.search_query)
        self:free()
        self.custom_title_bar = nil
        self:init()
        UIManager:setDirty(self, "ui", self.dimen)
    end

    function Bookshelf:updateData(new_groups)
        if type(new_groups) ~= "table" then return end
        self.all_items_by_group = new_groups
        self:refreshView()
    end

    function Bookshelf:selectGroup(name)
        if selectTab(self, name) then
            self.preferred_group = name
            self.has_explicit_group = true
            self:switchItemTable(nil, self.items_by_group[name])
        end
    end

    function Bookshelf:setSortMode(mode)
        mode = normalizeSort(mode)
        if mode == self.sort_mode then return end
        self.sort_mode = mode
        self:refreshView()
    end

    function Bookshelf:setSearchQuery(query)
        query = type(query) == "string" and query:match("^%s*(.-)%s*$") or ""
        if query == self.search_query then return end
        self.search_query = query
        local prepared = prepareGroups(self.all_items_by_group, self.sort_mode, query)
        if query == "" then
            self.selected_group = effectiveDefaultGroup(self, prepared)
        elseif #prepared[self.selected_group] == 0 then
            self.selected_group = "all"
        end
        self:refreshView(prepared)
    end

    function Bookshelf:showOptions() showShelfOptions(self) end
    function Bookshelf:promptSearch() promptShelfSearch(self) end

    function Bookshelf:onLeftButtonTap()
        self:showOptions()
        return true
    end

    function Bookshelf:onCloseWidget()
        flushPreferences(self)
        if type(self.on_closed) == "function" then self.on_closed(self) end
        MenuPage.onCloseWidget(self)
    end

    return Bookshelf
end

local Bookshelf = InputContainer:extend{
    covers_fullscreen = true,
    selected_group = "reading",
    sort_mode = "recent",
    search_query = "",
    page = 1,
}
Bookshelf.prepareGroups = prepareGroups

local function makeFooter(shelf, width)
    local total = shelf:totalPages()
    local page = shelf.page
    local nav_w = math.floor(width * 0.14)
    local info_w = width - 4 * nav_w
    local height = Size.item.height_default
    local row = HorizontalGroup:new{
        Button:new{
            text = "«",
            width = nav_w,
            height = height,
            padding_v = 0,
            margin = 0,
            bordersize = 0,
            radius = 0,
            enabled = page > 1,
            show_parent = shelf,
            callback = function() shelf:goToPage(1) end,
        },
        Button:new{
            text = "‹",
            width = nav_w,
            height = height,
            padding_v = 0,
            margin = 0,
            bordersize = 0,
            radius = 0,
            enabled = page > 1,
            show_parent = shelf,
            callback = function() shelf:goToPage(page - 1) end,
        },
        Button:new{
            text = T(_("Page %1 of %2"), page, total),
            width = info_w,
            height = height,
            padding_v = 0,
            margin = 0,
            bordersize = 0,
            radius = 0,
            enabled = total > 1,
            show_parent = shelf,
            callback = function() shelf:promptPage() end,
        },
        Button:new{
            text = "›",
            width = nav_w,
            height = height,
            padding_v = 0,
            margin = 0,
            bordersize = 0,
            radius = 0,
            enabled = page < total,
            show_parent = shelf,
            callback = function() shelf:goToPage(page + 1) end,
        },
        Button:new{
            text = "»",
            width = nav_w,
            height = height,
            padding_v = 0,
            margin = 0,
            bordersize = 0,
            radius = 0,
            enabled = page < total,
            show_parent = shelf,
            callback = function() shelf:goToPage(total) end,
        },
    }
    return FrameContainer:new{
        background = Blitbuffer.COLOR_WHITE,
        bordersize = 0,
        margin = 0,
        padding = 0,
        row,
    }
end

function Bookshelf:init()
    initShelfState(self)
    self.dimen = Geom:new{ w = Screen:getWidth(), h = Screen:getHeight() }
    local header = makeHeader(self, self.dimen.w)
    local size = G_reader_settings:readSetting("items_font_size") or MenuPage.getItemFontSize(12)
    self.title_face = Font:getFace("smallinfofont", size)
    self.meta_face = Font:getFace("infont", math.max(8, size - 4))
    self.progress_face = self.meta_face

    local title_sample = TextWidget:new{ text = "Ag", face = self.title_face }
    local meta_sample = TextWidget:new{ text = "Ag", face = self.meta_face }
    local pad_v = Size.span.vertical_default
    local bar_h = math.max(2, Size.line.thick)
    self.row_height = title_sample:getSize().h + meta_sample:getSize().h
        + 2 * pad_v + math.max(2, math.floor(pad_v / 2)) * 2 + bar_h + Size.line.thin
    title_sample:free()
    meta_sample:free()

    self.header_height = header:getSize().h
    local sample_footer = makeFooter(self, self.dimen.w)
    self.footer_height = math.max(Size.item.height_default, sample_footer:getSize().h)
    sample_footer:free()
    self.viewport_height = math.max(self.row_height, self.dimen.h - self.header_height - self.footer_height)
    self.items_per_page = math.max(1, math.floor(self.viewport_height / self.row_height))
    self.page = math.max(1, math.min(self.page or 1, self:totalPages()))

    self.content = VerticalGroup:new{ header }
    self:populateList()
    self[1] = FrameContainer:new{
        background = Blitbuffer.COLOR_WHITE,
        padding = 0,
        margin = 0,
        bordersize = 0,
        self.content,
    }
    if Device:hasKeys() then
        self.key_events.Close = { { Device.input.group.Back } }
        self.key_events.NextPage = { { Device.input.group.PgFwd } }
        self.key_events.PrevPage = { { Device.input.group.PgBack } }
    end
end

function Bookshelf:totalPages()
    local items = self.items_by_group[self.selected_group] or {}
    local per_page = math.max(1, self.items_per_page or 1)
    return math.max(1, math.ceil(#items / per_page))
end

function Bookshelf:refreshView(prepared)
    self.items_by_group = prepared or prepareGroups(self.all_items_by_group, self.sort_mode, self.search_query)
    local previous_header = self.content[1]
    local header = makeHeader(self, self.dimen.w)
    self.content[1] = header
    if previous_header then previous_header:free() end
    self.header_height = header:getSize().h
    self.viewport_height = math.max(self.row_height, self.dimen.h - self.header_height - self.footer_height)
    self.items_per_page = math.max(1, math.floor(self.viewport_height / self.row_height))
    self.page = math.max(1, math.min(self.page or 1, self:totalPages()))
    self:populateList()
    UIManager:setDirty(self, "ui", self.dimen)
end

function Bookshelf:updateData(new_groups)
    if type(new_groups) ~= "table" then return end
    self.all_items_by_group = new_groups
    self:refreshView()
end

function Bookshelf:populateList()
    local previous_list = self.content[2]
    local previous_footer = self.content[3]
    if previous_list then previous_list:free() end
    if previous_footer then previous_footer:free() end
    local list_dimen = Geom:new{ w = self.dimen.w, h = self.viewport_height }
    local viewport = Geom:new{ x = 0, y = self.header_height or 0, w = self.dimen.w, h = self.viewport_height }
    local all_items = self.items_by_group[self.selected_group] or {}
    self.page = math.max(1, math.min(self.page or 1, self:totalPages()))
    if #all_items == 0 then
        self.content[2] = CenterContainer:new{
            dimen = list_dimen,
            TextWidget:new{ text = _("No items"), face = self.title_face },
        }
    else
        local first = (self.page - 1) * self.items_per_page + 1
        local last = math.min(#all_items, first + self.items_per_page - 1)
        local slice = {}
        for index = first, last do
            slice[#slice + 1] = all_items[index]
        end
        self.content[2] = ShelfRows:new{
            dimen = list_dimen,
            viewport = viewport,
            items = slice,
            row_height = self.row_height,
            title_face = self.title_face,
            meta_face = self.meta_face,
            progress_face = self.progress_face,
            on_select = function(item) self:onMenuSelect(item) end,
            on_hold = function(item) self:onMenuHold(item) end,
            on_page_delta = function(delta) return self:goToPage(self.page + delta) end,
        }
    end
    self.content[3] = makeFooter(self, self.dimen.w)
    self.content:resetLayout()
end

function Bookshelf:goToPage(target)
    local total = self:totalPages()
    target = math.max(1, math.min(total, math.floor(tonumber(target) or 1)))
    if target == self.page then return false end
    self.page = target
    self:populateList()
    UIManager:setDirty(self, "ui", self.dimen)
    return true
end

function Bookshelf:onNextPage()
    self:goToPage(self.page + 1)
    return true
end

function Bookshelf:onPrevPage()
    self:goToPage(self.page - 1)
    return true
end

function Bookshelf:promptPage()
    local total = self:totalPages()
    if total <= 1 then return end
    local dialog
    dialog = InputDialog:new{
        title = T(_("Go to page (1–%1)"), total),
        input = tostring(self.page),
        input_type = "number",
        buttons = { {
            { text = _("Cancel"), callback = function() UIManager:close(dialog) end },
            {
                text = _("Go"),
                is_enter_default = true,
                callback = function()
                    local value = tonumber(dialog:getInputText())
                    UIManager:close(dialog)
                    if value then self:goToPage(value) end
                end,
            },
        } },
    }
    UIManager:show(dialog)
    dialog:onShowKeyboard()
end

function Bookshelf:selectGroup(name)
    if not selectTab(self, name) then return end
    self.preferred_group = name
    self.has_explicit_group = true
    self.page = 1
    self:populateList()
    UIManager:setDirty(self, "ui", self.dimen)
end

function Bookshelf:setSortMode(mode)
    mode = normalizeSort(mode)
    if mode == self.sort_mode then return end
    self.sort_mode = mode
    self.page = 1
    self:refreshView()
end

function Bookshelf:setSearchQuery(query)
    query = type(query) == "string" and query:match("^%s*(.-)%s*$") or ""
    if query == self.search_query then return end
    self.search_query = query
    self.page = 1
    local prepared = prepareGroups(self.all_items_by_group, self.sort_mode, query)
    if query == "" then
        self.selected_group = effectiveDefaultGroup(self, prepared)
    elseif #prepared[self.selected_group] == 0 then
        self.selected_group = "all"
    end
    self:refreshView(prepared)
end

function Bookshelf:showOptions() showShelfOptions(self) end
function Bookshelf:promptSearch() promptShelfSearch(self) end

function Bookshelf:onScreenResize()
    self._resizing = true
    self:onCloseWidget()
    self._resizing = nil
    self:init()
    UIManager:setDirty(self, "ui", self.dimen)
end

function Bookshelf:onCloseWidget()
    flushPreferences(self)
    if not self._resizing and type(self.on_closed) == "function" then
        self.on_closed(self)
    end
    self:free()
end

function Bookshelf:onClose()
    UIManager:close(self, "ui", self.dimen)
    return true
end

return Bookshelf
