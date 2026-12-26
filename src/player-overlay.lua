-- 小竹播放器 HUD：在视频渲染层绘制整条控制栏。
-- 为什么画在这里：mpv 以 --wid 嵌入为原生子窗口，DOM 浮层压不到画面上。
-- 本脚本只负责绘制；鼠标命中由宿主完成，显隐与悬停状态经 script-message 传入。
-- 默认隐藏，等宿主在媒体打开后推送首个状态，避免文件刚加载时闪一帧控制栏。
-- mpv 0.41 起全局 mp.utils 兼容层被移除，JSON 解析必须走 require 'mp.utils'，
-- 否则 script-message 解析失败会被整条丢弃，控制栏永远不出现。
local utils = (function()
    local ok, mod = pcall(require, 'mp.utils')
    if ok and type(mod) == 'table' and mod.parse_json then return mod end
    return mp.utils
end)()
-- 独立增益只影响当前小注 mpv 实例，用户音量和暂停状态始终由播放器管理。
local appdata = os.getenv('LOCALAPPDATA')
if appdata then
    local lease = appdata .. '/Xiaozhu/speaker-duck.until'
    local base, offset, until_time = nil, 0, 0
    mp.add_periodic_timer(0.1, function()
        local file = io.open(lease, 'r')
        if file then
            until_time = tonumber(file:read(16)) or 0
            file:close()
        end
        local now = os.time()
        local active = until_time > now and until_time <= now + 12
        if not active and not base then return end
        base = base or mp.get_property_number('volume-gain')
        if not base then return end
        local target = active and -15 or math.min(0, offset + 5)
        if target ~= offset then
            mp.set_property_number('volume-gain', base + target)
            offset = target
        end
        if offset == 0 then base = nil end
    end)
end
local overlay = mp.create_osd_overlay('ass-events')

-- 超采样倍率：HUD 先画到 G 倍大的 ASS 画布，再由合成器缩回窗口尺寸。
-- 直接按窗口像素光栅化时，细描边和 1px 笔画只有一次抗锯齿机会，边界会留下
-- 阶梯状杂色（深底上的浅色图标尤其明显）。放大后再降采样，等于给 libass
-- 一次 2x 的抗锯齿机会，边缘只剩平滑过渡。
-- 画布上限 2160 行：再大 libass 每帧重绘会开始拖慢 10Hz 的状态刷新。
-- 实测 3x 相比 2x 提升已经很有限，2x 是画质和开销的平衡点。
local G = 1
local function supersample(h)
    return h <= 1100 and 2 or 1
end

local S = {
    visible = false,
    hover = nil,      -- play / prev / next / vol / speed / full / seek
    hover_x = nil,    -- 进度条悬停时的横坐标，用于显示目标时间
    dragging = false,
    preview = nil,    -- 拖动中的目标时间，优先于 time-pos 绘制
    parts = 0,        -- 本课视频总数
    index = 0,        -- 当前第几个（0 基）
    volume_open = false,
}

local COL = {
    ink = 'FFFFFF',
    soft = 'E4E4E4',
    dim = '9A9A9A',
    green = '28EF28',
    bright = '7CFF7C',   -- 悬停时图标提亮，对应参考界面里变亮的强调色
    track = 'C8C8C8',
    bg = '111111',
}

local demo = mp.get_opt('hud-demo')
if demo and demo ~= '' then
    S.visible = true
    if demo == 'vol' then S.hover = 'vol'; S.volume_open = true end
    if demo == 'parts' then S.parts = 5; S.index = 1 end
    if demo == 'drag' then S.dragging = true; S.hover = 'seek'; S.preview = 33 end
    if demo == 'speed' then S.hover = 'speed' end
    if demo == 'play' then S.hover = 'play' end
    if demo == 'full' then S.hover = 'full' end
end

local function clamp(v, lo, hi)
    if v < lo then return lo end
    if v > hi then return hi end
    return v
end

local function fmt(t)
    t = math.max(0, math.floor(tonumber(t) or 0))
    local hh = math.floor(t / 3600)
    local mm = math.floor((t % 3600) / 60)
    local ss = t % 60
    if hh > 0 then return string.format('%d:%02d:%02d', hh, mm, ss) end
    return string.format('%02d:%02d', mm, ss)
end

-- 形状与文字都锚在左上角，所有坐标由调用方算好。
local function rect(out, x, y, w, h, color, alpha)
    x, y, w, h = x * G, y * G, w * G, h * G
    out[#out + 1] = string.format(
        '{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H%s&\\p1}m %.1f %.1f l %.1f %.1f %.1f %.1f %.1f %.1f{\\p0}',
        color, alpha, x, y, x + w, y, x + w, y + h, x, y + h)
end

-- 圆角矩形。浮出的小面板用直角会和圆弧控件冲突，看起来像贴上去的纸片。
local K = 0.5523 -- 四分之一圆的贝塞尔控制点比例
local function round_rect(out, x, y, w, h, r, color, alpha)
    x, y, w, h, r = x * G, y * G, w * G, h * G, r * G
    r = math.max(0, math.min(r, w / 2, h / 2))
    local k = r * K
    local fmt = '{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H%s&\\p1}m %.1f %.1f l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f{\\p0}'
    out[#out + 1] = string.format(fmt, color, alpha,
        x + r, y, x + w - r, y,                        -- 上边
        x + w - r + k, y, x + w, y + r - k, x + w, y + r,
        x + w, y + h - r,                              -- 右边
        x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h,
        x + r, y + h,                                  -- 下边
        x + r - k, y + h, x, y + h - r + k, x, y + h - r,
        x, y + r,                                      -- 左边
        x, y + r - k, x + r - k, y, x + r, y)
end

local last_margin = 0

local function text(out, x, y, size, color, alpha, body)
    x, y, size = x * G, y * G, size * G
    -- 位置与字号都取整：11px 字号落在 11.4 这种值上，字形笔画会被拉成长短不一。
    out[#out + 1] = string.format(
        '{\\an7\\pos(%d,%d)\\bord0\\shad0\\fs%d\\1c&H%s&\\1a&H%s&}%s',
        math.floor(x + 0.5), math.floor(y + 0.5), math.floor(size + 0.5), color, alpha, body)
end

local function circle(out, cx, cy, radius, color, alpha)
    cx, cy, radius = cx * G, cy * G, radius * G
    local k = radius * 0.55228475
    out[#out + 1] = string.format(
        '{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H%s&\\p1}m %.1f %.1f ' ..
        'b %.1f %.1f %.1f %.1f %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f ' ..
        'b %.1f %.1f %.1f %.1f %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f{\\p0}',
        color, alpha,
        cx + radius, cy,
        cx + radius, cy + k, cx + k, cy + radius, cx, cy + radius,
        cx - k, cy + radius, cx - radius, cy + k, cx - radius, cy,
        cx - radius, cy - k, cx - k, cy - radius, cx, cy - radius,
        cx + k, cy - radius, cx + radius, cy - k, cx + radius, cy)
end

-- ---------------------------------------------------------------- 图标
-- 图标几何直接取自 droplet/window-assets/*.svg 的原始 path（归一化到 viewBox 0..1），
-- 形状、比例、颜色都与既有界面一致，只把渲染层从浏览器换成 ASS。
-- 圆环不能照抄原 SVG 的"外圆减内圆"：libass 的 drawing 不做 even-odd 挖空，
-- 两个同心子路径会填成实心盘，必须改用 \bord 描边得到同样的环。
local GLYPH = {
    play = {
        ring = { 0.52110, 0.51406, 0.47179, 0.05241 },   -- cx, cy, 中径, 线宽
        box = { 0.02311, 0.01606, 1.01910, 1.01206 },
        paths = {
            'm 0.66241 0.47339 b 0.68444 0.48869 0.68444 0.52127 0.66241 0.53657 b 0.66241 0.53657 0.47146 0.66920 0.47146 0.66920 b 0.44596 0.68691 0.41106 0.66866 0.41106 0.63761 b 0.41106 0.63761 0.41106 0.37235 0.41106 0.37235 b 0.41106 0.34129 0.44596 0.32304 0.47146 0.34075 b 0.47146 0.34075 0.66241 0.47339 0.66241 0.47339',
        },
    },
    pause = {
        ring = { 0.50000, 0.50000, 0.46154, 0.05769 },
        box = { 0.02400, 0.02400, 0.97600, 0.97600 },
        paths = {
            'm 0.34615 0.30769 l 0.46154 0.30769 l 0.46154 0.69231 l 0.34615 0.69231',
            'm 0.53846 0.30769 l 0.65385 0.30769 l 0.65385 0.69231 l 0.53846 0.69231',
        },
    },
    previous = {
        box = { 0.10741, 0.11213, 1.06726, 1.09844 },
        paths = {
            'm 0.10741 0.11213 b 0.10741 0.11213 0.26738 0.11213 0.26738 0.11213 b 0.26738 0.11213 0.26738 1.01199 0.26738 1.01199 b 0.26738 1.01199 0.10741 1.01199 0.10741 1.01199 b 0.10741 1.01199 0.10741 0.11213 0.10741 0.11213',
            'm 0.49631 0.67579 b 0.44158 0.62576 0.44158 0.53179 0.49631 0.48176 b 0.49631 0.48176 0.88609 0.12549 0.88609 0.12549 b 0.95870 0.05911 1.06726 0.11725 1.06726 0.22250 b 1.06726 0.22250 1.06726 0.93505 1.06726 0.93505 b 1.06726 1.04030 0.95870 1.09844 0.88609 1.03206 b 0.88609 1.03206 0.49631 0.67579 0.49631 0.67579',
        },
    },
    next = {
        box = { 0.05724, 0.11213, 1.01709, 1.09844 },
        paths = {
            'm 1.01709 0.11213 b 1.01709 0.11213 0.85711 0.11213 0.85711 0.11213 b 0.85711 0.11213 0.85711 1.01199 0.85711 1.01199 b 0.85711 1.01199 1.01709 1.01199 1.01709 1.01199 b 1.01709 1.01199 1.01709 0.11213 1.01709 0.11213',
            'm 0.62818 0.48176 b 0.68291 0.53179 0.68291 0.62576 0.62818 0.67579 b 0.62818 0.67579 0.23842 1.03206 0.23842 1.03206 b 0.16581 1.09844 0.05724 1.04030 0.05724 0.93505 b 0.05724 0.93505 0.05724 0.22250 0.05724 0.22250 b 0.05724 0.11725 0.16581 0.05911 0.23842 0.12549 b 0.23842 0.12549 0.62818 0.48176 0.62818 0.48176',
        },
    },
    volume = {
        box = { 0.03867, 0.00703, 1.01727, 0.99219 },
        paths = {
            'm 0.89226 0.84017 b 0.89226 0.84017 0.88679 0.83350 0.88679 0.83350 b 0.87728 0.83992 0.86691 0.84454 0.85527 0.84454 b 0.81857 0.84454 0.78882 0.80819 0.78882 0.76333 b 0.78882 0.72591 0.80997 0.69576 0.83815 0.68636 b 0.87054 0.63753 0.88999 0.57547 0.88999 0.50780 b 0.88999 0.41961 0.85671 0.34130 0.80505 0.28908 b 0.78989 0.27469 0.77951 0.25322 0.77951 0.22796 b 0.77951 0.18453 0.80832 0.14932 0.84385 0.14932 b 0.86302 0.14932 0.87975 0.16006 0.89153 0.17632 b 0.89153 0.17632 0.89226 0.17543 0.89226 0.17543 b 0.96871 0.25609 1.01727 0.37492 1.01727 0.50780 b 1.01727 0.64068 0.96871 0.75951 0.89226 0.84017',
            'm 0.59244 0.97194 b 0.55259 0.99219 0.51534 0.96866 0.48396 0.93979 b 0.37070 0.83537 0.26774 0.80944 0.30570 0.82837 b 0.28898 0.82013 0.26878 0.81661 0.23352 0.81661 b 0.23352 0.81661 0.23174 0.81661 0.23174 0.81661 b 0.20118 0.81661 0.17565 0.81661 0.15504 0.81406 b 0.13332 0.81134 0.11318 0.80542 0.09504 0.79061 b 0.06059 0.76232 0.04736 0.72094 0.04230 0.68286 b 0.03867 0.65440 0.03908 0.54316 0.03943 0.51816 b 0.03959 0.50576 0.03959 0.49337 0.03943 0.48098 b 0.03901 0.45597 0.03867 0.34472 0.04236 0.31634 b 0.04736 0.27834 0.06059 0.23689 0.09510 0.20860 b 0.11318 0.19380 0.13332 0.18787 0.15496 0.18523 b 0.18047 0.18289 0.20607 0.18201 0.23166 0.18261 b 0.23166 0.18261 0.23352 0.18261 0.23352 0.18261 b 0.26878 0.18261 0.28898 0.17914 0.30562 0.17083 b 0.32605 0.16070 0.41272 0.12519 0.48396 0.05950 b 0.51534 0.03056 0.55259 0.00703 0.59237 0.02726 b 0.63183 0.04724 0.64442 0.09552 0.64990 0.14291 b 0.65552 0.19151 0.65552 0.25848 0.65552 0.34171 b 0.65552 0.34171 0.65552 0.65749 0.65552 0.65749 b 0.65552 0.74073 0.65552 0.80769 0.64997 0.85630 b 0.64449 0.90377 0.63183 0.95196 0.59244 0.97194',
        },
    },
    stop = {
        box = { 0.11011, 0.11213, 1.13853, 1.01199 },
        paths = {
            'm 0.25299 0.11213 b 0.25299 0.11213 0.99566 0.11213 0.99566 0.11213 b 1.07457 0.11213 1.13853 0.16810 1.13853 0.23713 b 1.13853 0.23713 1.13853 0.88699 1.13853 0.88699 b 1.13853 0.95603 1.07457 1.01199 0.99566 1.01199 b 0.99566 1.01199 0.25299 1.01199 0.25299 1.01199 b 0.17407 1.01199 0.11011 0.95603 0.11011 0.88699 b 0.11011 0.88699 0.11011 0.23713 0.11011 0.23713 b 0.11011 0.16810 0.17407 0.11213 0.25299 0.11213',
        },
    },
}

local function emit_path(out, str, ox, oy, size, color, alpha, width_scale)
    local sx = (width_scale or size) * G
    ox, oy, size = ox * G, oy * G, size * G
    local toks = {}
    for t in str:gmatch('%S+') do toks[#toks + 1] = t end
    local buf = { string.format('{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H%s&\\p1}', color, alpha) }
    local i = 1
    while i <= #toks do
        local c = toks[i]; i = i + 1
        if c == 'm' or c == 'l' then
            buf[#buf + 1] = string.format('%s%.1f %.1f', c,
                ox + tonumber(toks[i]) * sx, oy + tonumber(toks[i + 1]) * size)
            i = i + 2
        elseif c == 'b' then
            local a1, a2, a3, a4, a5, a6 = tonumber(toks[i]), tonumber(toks[i + 1]), tonumber(toks[i + 2]),
                tonumber(toks[i + 3]), tonumber(toks[i + 4]), tonumber(toks[i + 5])
            i = i + 6
            buf[#buf + 1] = string.format('b%.1f %.1f %.1f %.1f %.1f %.1f',
                ox + a1 * sx, oy + a2 * size, ox + a3 * sx, oy + a4 * size, ox + a5 * sx, oy + a6 * size)
        end
    end
    buf[#buf + 1] = '{\\p0}'
    out[#out + 1] = table.concat(buf)
end

local function emit_ring(out, cx, cy, r, w, color, alpha)
    cx, cy, r, w = cx * G, cy * G, r * G, w * G
    local k = r * 0.55228475
    out[#out + 1] = string.format(
        '{\\an7\\pos(0,0)\\bord%.2f\\3c&H%s&\\3a&H%s&\\1a&HFF&\\shad0\\p1}' ..
        'm%.2f %.2f b%.2f %.2f %.2f %.2f %.2f %.2f b%.2f %.2f %.2f %.2f %.2f %.2f ' ..
        'b%.2f %.2f %.2f %.2f %.2f %.2f b%.2f %.2f %.2f %.2f %.2f %.2f{\\p0}',
        w, color, alpha,
        cx + r, cy,
        cx + r, cy + k, cx + k, cy + r, cx, cy + r,
        cx - k, cy + r, cx - r, cy + k, cx - r, cy,
        cx - r, cy - k, cx - k, cy - r, cx, cy - r,
        cx + k, cy - r, cx + r, cy - k, cx + r, cy)
end

-- 以 (cx, cy) 为视觉中心绘制，size 是图标高度（viewBox 归一化后再乘）。
-- stroke 显式给出圆环线宽：参考界面的播放按钮是 3px 环，按 viewBox 比例算出来只有 1.9px。
local function glyph(out, name, cx, cy, size, color, alpha, stroke, height)
    local g = GLYPH[name]
    if not g then return end
    local box = g.box
    local sx = height and size / (box[3] - box[1]) or size
    local sy = height and height / (box[4] - box[2]) or size
    local gw, gh = (box[3] - box[1]) * sx, (box[4] - box[2]) * sy
    -- 外框吸附到整数像素：半像素定位会让每条边都被抗锯齿摊成两像素宽的灰边。
    local x0 = math.floor(cx - gw / 2 + 0.5)
    local y0 = math.floor(cy - gh / 2 + 0.5)
    local ox, oy = x0 - box[1] * sx, y0 - box[2] * sy
    if g.ring then
        local r = g.ring[3] * size
        local rw = stroke or math.max(2, math.floor(g.ring[4] * size + 0.5))
        emit_ring(out, ox + g.ring[1] * size, oy + g.ring[2] * size, r - rw / 2, rw, color, alpha)
    end
    for _, p in ipairs(g.paths) do emit_path(out, p, ox, oy, sy, color, alpha, sx) end
end

-- 全屏在既有界面里没有对应图标，用四角表示，颜色与其余图标一致。
local function icon_full(out, x, y, s, color, alpha)
    -- 用 8 个矩形拼四个 L 形角。这条路线比自绘 \p1 路径更稳：转角处的两个矩形
    -- 完全重合，在 alpha '00' 下叠画没有痕迹；而单条 6 点多边形路径在 libass
    -- 里会被判定成退化图形，整块图标直接不渲染。
    x, y, s = math.floor(x + 0.5), math.floor(y + 0.5), math.floor(s + 0.5)
    local t = math.max(2, math.floor(s * 0.17 + 0.5))
    local len = math.max(t + 1, math.floor(s * 0.40 + 0.5))
    rect(out, x, y, len, t, color, alpha)
    rect(out, x, y, t, len, color, alpha)
    rect(out, x + s - len, y, len, t, color, alpha)
    rect(out, x + s - t, y, t, len, color, alpha)
    rect(out, x, y + s - t, len, t, color, alpha)
    rect(out, x, y + s - len, t, len, color, alpha)
    rect(out, x + s - len, y + s - t, len, t, color, alpha)
    rect(out, x + s - t, y + s - len, t, len, color, alpha)
end

-- ---------------------------------------------------------------- 布局
-- 尺寸基准是 QQ 影音在同一窗口下的实测像素（参考窗口 798×538），
-- 不按窗口高度取比例：控制栏高度、播放按钮直径、图标与字号都要和参考一样大，
-- 窗口放大只增加组间留白，极矮窗格才缩小。
local REF = {
    w = 798,        -- 参考窗口宽度
    bar = 53,       -- 控制栏高度（含顶部 3px 进度条）
    play = 36,      -- 播放按钮外径
    stroke = 2,     -- 播放按钮圆环线宽（原按参考取 3px，实测偏重，收到 2px）
    side = 12,      -- 上一集 / 下一集宽度
    vol = 14,       -- 音量宽度
    small_h = 10,   -- 切集、音量高度
    full = 14,
    fs = 12,
    gap = 25,
    pad = 19,       -- 左右两侧留白
    pitch = 36,     -- 右侧控件中心间距
}

local function scale_for(w, h)
    local s = 1
    -- 极矮的窗格（面板里的窄条）兜底：控制栏最多占画面 20%，否则只剩工具栏。
    if REF.bar * s > h * 0.20 then s = h * 0.20 / REF.bar end
    return s
end

local function layout(w, h)
    local s = scale_for(w, h)
    -- 全部取整：小数尺寸会让 libass 把 1px 笔画摊到 2~3 像素上，看起来发毛。
    local bar = math.floor(REF.bar * s + 0.5)
    local top = h - bar
    -- 参考窗口里控制栏 53px、图标中心在栏顶下方 28px。
    local cy = top + math.floor(bar * 0.53 + 0.5)
    return {
        w = w, h = h, s = s, bar = bar, top = top, cy = cy,
        play = math.floor(REF.play * s + 0.5),
        stroke = math.max(2, math.floor(REF.stroke * s + 0.5)),
        icon = math.floor(REF.side * s + 0.5),
        small_h = math.floor(REF.small_h * s + 0.5),
        vol = math.floor(REF.vol * s + 0.5),
        full = math.floor(REF.full * s + 0.5),
        fs = math.floor(REF.fs * s + 0.5),
        gap = math.floor(REF.gap * s + 0.5),
        pad = math.floor(REF.pad * s + 0.5),
        pitch = math.floor(REF.pitch * s + 0.5),
    }
end

-- 右侧控件按固定中心距从右往左排，返回各中心 x。宿主前端用同一套公式算命中区。
local function right_slots(L)
    local slots = {}
    local cx = L.w - L.pad - L.full / 2
    slots.full = cx
    cx = cx - L.pitch
    slots.vol = cx
    cx = cx - L.pitch
    slots.speed = cx
    cx = cx - L.pitch
    slots.script = cx
    return slots
end

local last_second, last_pixel, last_duration
local function render()
    local w, h = mp.get_osd_size()
    if w <= 0 or h <= 0 then return end
    G = supersample(h)
    overlay.res_x = w * G
    overlay.res_y = h * G

    local L = layout(w, h)
    -- 固定栏独占底部空间；全屏和临时浮层不改变视频区域。
    local margin = S.docked and not S.fullscreen and L.bar / h or 0
    if margin ~= last_margin then
        mp.set_property_number('video-margin-ratio-bottom', margin)
        last_margin = margin
    end
    if not S.visible and not S.confirm_edition then
        if overlay.data == '' then return end
        overlay.data = ''
        overlay:update()
        return
    end

    local out = {}
    if demo == 'hover' and not S.hover_x then S.hover = 'seek'; S.hover_x = w * 0.62 end
    -- 窄窗断点：先丢分段徽章，再丢上下集，最后只留播放与右侧。
    local compact = w < 560
    local tiny = w < 400

    rect(out, 0, L.top, w, L.bar, (S.overlay_bar or S.fullscreen) and '000000' or COL.bg,
        S.overlay_bar and '66' or (S.fullscreen and '59' or '00'))

    -- 进度：参考界面是贴在控制栏顶边的 3px 细线，滑块常显、直径约 16px。
    local ph = math.max(2, math.floor(3 * L.s + 0.5))
    local knob_r = 9 * L.s
    local duration = mp.get_property_number('duration', 0) or 0
    local position = S.preview or mp.get_property_number('time-pos', 0) or 0
    local progress = duration > 0 and clamp(position / duration, 0, 1) or 0
    last_second, last_pixel, last_duration = math.floor(position), math.floor(w * G * progress), duration
    rect(out, 0, L.top, w, ph, COL.track, '8C')
    if progress > 0 then
        rect(out, 0, L.top, w * progress, ph, COL.green, '00')
    end
    -- 滑块贴边时向内收一点，0%/100% 都不会被窗口边缘切掉半个圆。
    local kx = clamp(w * progress, knob_r, math.max(knob_r, w - knob_r))
    circle(out, kx, L.top + ph / 2, knob_r, COL.green, 'A6')
    circle(out, kx, L.top + ph / 2, 5 * L.s, COL.green, '00')

    -- 悬停时间气泡：贴着光标显示会跳到哪，接近画面边缘时向内收。
    if S.hover == 'seek' and S.hover_x and duration > 0 then
        local hx = clamp(S.hover_x, 0, w)
        local label = fmt(duration * clamp(hx / w, 0, 1))
        local bw = #label * L.fs * 0.58 + L.fs * 0.8
        local bh = L.fs * 1.55
        local bx = clamp(hx - bw / 2, 4, w - bw - 4)
        local by = math.max(4, L.top - bh - 8)
        round_rect(out, bx, by, bw, bh, bh * 0.34, '000000', '18')
        text(out, bx + L.fs * 0.4, by + L.fs * 0.3, L.fs * 0.9, COL.ink, '00', label)
    end

    -- 左：时间 + 分段序号
    local clock = tiny and fmt(position) or (fmt(position) .. ' / ' .. fmt(duration))
    text(out, L.pad, L.cy - L.fs * 0.55, L.fs, COL.soft, '00', clock)

    -- 中：上一集 / 播放暂停 / 下一集
    local play_s = L.play
    local show_prev = not tiny
    local show_next = not tiny
    local group = play_s
    if show_prev then group = group + L.icon + L.gap end
    if show_next then group = group + L.icon + L.gap end
    local gx = math.floor((w - group) / 2 + 0.5)
    local paused = mp.get_property_bool('pause', true)

    local prev_x = gx
    local play_x = show_prev and (gx + L.icon + L.gap) or gx
    local next_x = play_x + play_s + L.gap

    if show_prev then glyph(out, 'previous', prev_x + L.icon / 2, L.cy, L.icon,
        S.hover == 'prev' and COL.bright or COL.green, '00', nil, L.small_h) end
    glyph(out, paused and 'play' or 'pause', play_x + play_s / 2, L.cy, play_s,
        S.hover == 'play' and COL.bright or COL.green, '00', L.stroke)
    if show_next then glyph(out, 'next', next_x + L.icon / 2, L.cy, L.icon,
        S.hover == 'next' and COL.bright or COL.green, '00', nil, L.small_h) end

    -- 右：倍速 / 音量 / 全屏（中心距固定，与参考界面的右三角块间距一致）
    local R = right_slots(L)
    local speed = mp.get_property_number('speed', 1) or 1
    local speed_text = string.format('%.1fx', speed)
    local speed_w = L.fs * 0.55 * #speed_text
    text(out, R.speed - speed_w / 2, L.cy - L.fs * 0.55, L.fs * 0.95,
        S.hover == 'speed' and COL.bright or COL.soft, '10', speed_text)

    local script_color = S.hover == 'script' and COL.bright or COL.soft
    local line_w = L.fs * 1.15
    local line_h = math.max(1, math.floor(L.fs * 0.12 + 0.5))
    for i = -1, 1 do
        rect(out, R.script - line_w / 2, L.cy + i * L.fs * 0.38 - line_h / 2, line_w, line_h, script_color, '00')
    end

    local volume = mp.get_property_number('volume', 100) or 100
    local muted = mp.get_property_bool('mute', false) or volume <= 0
    glyph(out, 'volume', R.vol, L.cy, L.vol,
        S.hover == 'vol' and COL.bright or (muted and COL.dim or COL.green), muted and S.hover ~= 'vol' and '70' or '00', nil, L.small_h)

    icon_full(out, R.full - L.full / 2, L.cy - L.full / 2, L.full,
        S.hover == 'full' and COL.bright or COL.green, '00')

    -- 音量滑杆：竖向展开在图标上方，浮出控制栏时补一块底衬托。
    if S.hover == 'vol' or S.volume_open then
        local track_h = math.min(L.bar * 1.15, L.cy - L.vol / 2 - 12)
        local sw = math.max(6, math.floor(L.bar * 0.10 + 0.5))
        local sx = R.vol - sw / 2
        local sy = L.cy - L.vol * 0.5 - 10 - track_h
        round_rect(out, sx - sw * 1.2, sy - L.bar * 0.16, sw * 3.4, track_h + L.bar * 0.32,
            sw * 1.2, '000000', '48')
        round_rect(out, sx, sy, sw, track_h, sw / 2, COL.track, 'A8')
        local level = clamp(volume / 100, 0, 1)
        local fill = track_h * level
        if fill > 0 then
            round_rect(out, sx, sy + track_h - fill, sw, fill, sw / 2, COL.green, '00')
        end
        circle(out, sx + sw / 2, sy + track_h - fill, math.max(4.5, L.bar * 0.085), COL.green, '00')
    end

    local menu = S.series
    if menu and not S.confirm_edition then
        local x, width, row = menu.x, menu.width, menu.row
        local pad = math.floor(row * 0.35)
        for i, name in ipairs(menu.rows) do
            local y, index = (i-1)*row, menu.first+i-1
            local current = index == S.index
            rect(out, x, y, width, row, index == menu.selected and '484848' or '303030', '00')
            if current then rect(out, x, y+row*0.22, 3, row*0.56, '91DF65', '00') end
            local clip = string.format('{\\clip(%d,0,%d,%d)}', math.floor(x*G),
                math.floor((x+width-pad)*G), math.floor(h*G))
            local label = name:gsub('[{}\\%c]', ' ')
            text(out, x+pad, y+row*0.23, row*0.52, current and '91DF65' or 'FAFAFA', '00', clip..label)
        end
        if S.parts > #menu.rows then
            local track = #menu.rows*row
            rect(out, x+width-4, track*menu.first/S.parts, 3, track*#menu.rows/S.parts, '888888', '00')
        end
    end
    if S.confirm_edition then
        local x,y = w/2,h/2
        local s = math.min(1,w/340,h/164)
        rect(out,0,0,w,h,'000000','82')
        round_rect(out,x-158*s,y-72*s,316*s,144*s,12*s,'FFFFFF','00')
        local function centered(cx,cy,size,color,label)
            out[#out+1] = string.format('{\\an5\\pos(%.1f,%.1f)\\bord0\\shad0\\fs%.1f\\1c&H%s&\\1a&H00&}%s',
                cx*G,cy*G,size*s*G,color,label)
        end
        centered(x,y-40*s,20,'222222','是否将本视频整理成文稿？')
        centered(x,y-10*s,15,'555555','云端识别和校对可能产生费用')
        for i,label in ipairs({'取消','确定'}) do
            local cx = x+(i==1 and -59 or 59)*s
            round_rect(out,cx-51*s,y+15*s,102*s,38*s,7*s,i==1 and 'EEEEEE' or '614623','00')
            centered(cx,y+34*s,17,i==1 and '222222' or 'FFFFFF',label)
        end
    end
    overlay.data = table.concat(out, '\n')
    overlay:update()
end

-- 宿主通过该消息更新绘制状态；未知字段忽略，保持向前兼容。
mp.register_script_message('xiaozhu-hud', function(payload)
    local ok, data = pcall(function() return utils.parse_json(payload) end)
    if not ok or type(data) ~= 'table' then return end
    -- 每条消息都是完整状态，JSON null 在 Lua 里会变成缺失字段。
    S.hover, S.hover_x, S.preview = data.hover, data.hover_x, data.preview
    S.confirm_edition = data.confirm_edition == true
    S.series = data.series
    for _, key in ipairs({ 'visible', 'fullscreen', 'docked', 'overlay_bar', 'dragging', 'parts', 'index', 'volume_open' }) do
        if data[key] ~= nil then S[key] = data[key] end
    end
    render()
end)

-- 鼠标和属性变化直接绘制，定时器只补时间文字和进度条的变化。
mp.add_periodic_timer(0.1, function()
    if not S.visible or S.preview ~= nil then return end
    local duration = mp.get_property_number('duration', 0) or 0
    local position = mp.get_property_number('time-pos', 0) or 0
    local progress = duration > 0 and clamp(position / duration, 0, 1) or 0
    if math.floor(position) ~= last_second or duration ~= last_duration
        or math.floor(overlay.res_x * progress) ~= last_pixel then render() end
end)
mp.observe_property('osd-dimensions', 'native', render)
for _, name in ipairs({'speed', 'volume', 'mute'}) do
    mp.observe_property(name, 'native', render)
end
mp.register_event('file-loaded', render)
mp.observe_property('pause', 'bool', render)
mp.observe_property('fullscreen', 'bool', render)

-- 验收用的状态注入：只在显式传入 hud-demo 时生效，正常播放不触发。
-- 定义在绘制函数之前，方便按画面尺寸补全依赖尺寸的字段。

-- 仅在显式要求时截图，供视觉验收使用。
local shot = mp.get_opt('hud-shot')
if shot and shot ~= '' then
    mp.register_event('file-loaded', function()
        mp.add_timeout(1.2, function()
            mp.commandv('screenshot-to-file', shot, 'window')
            mp.command('quit')
        end)
    end)
end
