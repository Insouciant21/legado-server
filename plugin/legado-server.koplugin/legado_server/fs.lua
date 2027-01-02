-- Local, plugin-owned files. No archive member or remote URL is a local path.
local bit = require("bit")
local ffi = require("ffi")
local ffi_util = require("ffi/util")
local C = ffi.C
local FS = {}
FS.__index = FS

-- ffi/util loads KOReader's POSIX declarations. Add missing file operations.
ffi.cdef[[
    int chmod(const char *path, unsigned int mode);
    int flock(int fd, int operation);
    int truncate64(const char *path, int64_t length);
]]
local FILE_MODE = bit.bor(C.S_IRUSR, C.S_IWUSR)
local DIR_MODE = bit.bor(FILE_MODE, C.S_IXUSR)
local LOCK_EX, LOCK_UN = 2, 8

function FS.new()
    return setmetatable({
        lfs = require("libs/libkoreader-lfs"),
        util = require("util"),
    }, FS)
end

function FS:with_lock(path, callback)
    local fd = C.open(path, bit.bor(C.O_RDWR, C.O_CREAT, C.O_CLOEXEC), ffi.cast("unsigned int", FILE_MODE))
    if fd < 0 then error("cannot open local transaction lock", 0) end
    if C.flock(fd, LOCK_EX) ~= 0 then
        C.close(fd)
        error("cannot lock local transaction", 0)
    end
    local called, value, other = pcall(callback)
    C.flock(fd, LOCK_UN)
    C.close(fd)
    if not called then error(value, 0) end
    return value, other
end

function FS:mkdir(path)
    if self.lfs.attributes(path, "mode") == "directory" then return true end
    self.util.makePath(path)
    if self.lfs.attributes(path, "mode") ~= "directory" then return nil, "cannot create local directory" end
    C.chmod(path, DIR_MODE)
    return true
end

function FS:exists(path)
    return self.lfs.attributes(path, "mode") == "file"
end

function FS:list(path)
    if self.lfs.attributes(path, "mode") ~= "directory" then return {} end
    local names = {}
    local ok = pcall(function()
        for entry in self.lfs.dir(path) do
            if entry ~= "." and entry ~= ".." then
                names[#names + 1] = entry
            end
        end
    end)
    if not ok then return nil end
    return names
end

function FS:size(path)
    return self.lfs.attributes(path, "size")
end

function FS:stat(path)
    local attributes = self.lfs.attributes(path)
    if not attributes or attributes.mode ~= "file" then return nil end
    return {
        size = attributes.size,
        modification = attributes.modification,
        inode = attributes.ino,
    }
end

function FS:read(path, limit)
    local file, err = io.open(path, "rb")
    if not file then return nil, err end
    local value, read_err = file:read(limit and limit + 1 or "*a")
    file:close()
    if read_err then return nil, read_err end
    if limit and value and #value > limit then return nil, "local file exceeds size limit" end
    return value or ""
end

function FS:read_range(path, offset, length)
    local file = io.open(path, "rb")
    if not file then return nil end
    local data
    if file:seek("set", offset) == offset then data = file:read(length) end
    file:close()
    if data and #data == length then return data end
end

function FS:_open_output(path, offset)
    local ok, err = self:mkdir(ffi_util.dirname(path))
    if not ok then return nil, err end
    if offset > 0 then
        local existing = self:size(path)
        if not existing then return nil, "download resume file is missing" end
        if existing ~= offset then return nil, "download resume file changed" end
    end
    local file, open_err = io.open(path, offset > 0 and "ab" or "wb")
    if not file then return nil, open_err end
    C.chmod(path, FILE_MODE)
    return file
end

local function close_output(file, written)
    if not written then return file:close() end
    -- Check stdio errors explicitly. KOReader's helper only reports fsync errors.
    local flushed, err = file:flush()
    if flushed then
        flushed, err = ffi_util.fsyncOpenedFile(C.fileno(file), true)
    end
    local closed, close_err = file:close()
    if not flushed then return nil, err or "cannot flush local file" end
    return closed, close_err
end

function FS:write(path, value)
    local file, err = self:_open_output(path, 0)
    if not file then return nil, err end
    local ok, write_err = file:write(value)
    local closed, close_err = close_output(file, ok)
    if not ok or not closed then return nil, write_err or close_err or "cannot save local file" end
    return true
end

function FS:rename(from, to)
    local ok, err = os.rename(from, to)
    if not ok then return nil, err end
    local synced, sync_err = ffi_util.fsyncDirectory(ffi_util.dirname(to))
    if not synced then return nil, sync_err or "cannot flush local directory" end
    return true
end

function FS:remove(path)
    if not self:exists(path) then return true end
    return os.remove(path)
end

function FS:rmdir(path)
    if self.lfs.attributes(path, "mode") ~= "directory" then return true end
    return self.lfs.rmdir(path)
end

function FS:atomic_write(path, value, should_write)
    return self:with_lock(path .. ".lock", function()
        if should_write and not should_write() then return false end
        local pending = path .. ".part"
        local ok, err = self:write(pending, value)
        if not ok then return nil, err end
        return self:rename(pending, path)
    end)
end

function FS:truncate(path, length)
    if length == 0 then return self:remove(path) end
    if C.truncate64(path, length) ~= 0 then return nil, "cannot restore download prefix" end
    return true
end

function FS:writer(path, limit, offset)
    offset = offset or 0
    if offset < 0 or (limit and offset > limit) then return nil, "invalid download resume offset" end
    local file, err = self:_open_output(path, offset)
    if not file then return nil, err end
    local length, failed, closed, overflow = offset, false, false, false
    local writer = {}
    function writer:write(chunk)
        if closed or failed then return nil, "download file is closed" end
        if type(chunk) ~= "string" then return nil, "invalid download chunk" end
        length = length + #chunk
        if limit and length > limit then failed = true; overflow = true; return nil, "download exceeds declared size" end
        local ok, write_err = file:write(chunk)
        if not ok then failed = true; return nil, write_err end
        return true
    end
    function writer:close()
        if closed then return not failed end
        closed = true
        local ok, close_err = close_output(file, not failed)
        if not ok then failed = true end
        return not failed, close_err
    end
    function writer:size() return length end
    function writer:overflow() return overflow end
    return writer
end

return FS
