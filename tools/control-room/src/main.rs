//! Control Room - a floating dock on the laptop screen that shows every
//! external monitor live. Click a thumbnail to focus that monitor full-screen
//! on the laptop; click the picture to send your mouse there and work on it.
//!
//!   Dock        left-click thumbnail = focus / unfocus     right-click = Exit
//!               drag the empty area to move the dock
//!   Focus view  click picture = take control    Esc / right-click = close
//!               1-9 = switch monitor
//!   Control     hold Ctrl+Alt+Shift = bring the mouse back to the laptop
//!
//! Pure Win32, no runtime dependencies. Build: `cargo build --release`.

#![windows_subsystem = "windows"] // no console window

use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

use windows_sys::w;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Dwm::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::MARGINS;
use windows_sys::Win32::UI::HiDpi::*;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

// ---------------------------------------------------------------- settings

/// false = Acrylic (frosted glass), true = Mica Alt (tinted wallpaper).
const USE_MICA_ALT: bool = false;
/// Focus view refresh interval in milliseconds (33 = about 30 per second).
const FRAME_MS: u32 = 33;
/// Dock thumbnails refresh once every this many frames (15 = twice a second).
const THUMB_EVERY: u32 = 15;
/// true  = the pointer stays on the laptop; clicks are sent to the monitor for you.
/// false = the pointer itself moves onto the monitor (older, simpler mode).
const FORWARD: bool = true;

// Pixel colours are 0xAARRGGBB.
const CLEAR: u32 = 0x0000_0000; // fully transparent: the glass shows through
const BLACK: u32 = 0xFF00_0000;
const BLUE: u32 = 0xFF4D_A3FF; // hover
const WHITE: u32 = 0xFFFF_FFFF; // focused
const GREEN: u32 = 0xFF3D_DC84; // controlling

const WM_MOUSELEAVE: u32 = 0x02A3;

// ------------------------------------------------------------------ canvas

/// An off-screen picture we draw into, then copy to a window in one go.
/// We own the raw pixels so we can set their alpha (transparency) ourselves.
struct Canvas {
    dc: HDC,
    bmp: HBITMAP,
    bits: *mut u32,
    w: i32,
    h: i32,
}

impl Canvas {
    unsafe fn new(w: i32, h: i32, font: HFONT) -> Canvas {
        let mut info: BITMAPINFO = zeroed();
        info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h; // negative = row 0 is the top
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let mut bits = null_mut();
        let dc = CreateCompatibleDC(null_mut());
        let bmp = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        SelectObject(dc, bmp);
        SelectObject(dc, font);
        SetStretchBltMode(dc, HALFTONE); // smooth down-scaling
        SetBrushOrgEx(dc, 0, 0, null_mut());
        Canvas { dc, bmp, bits: bits as *mut u32, w, h }
    }

    /// Set every pixel in `r` using `f(old) -> new`.
    unsafe fn each(&self, r: &RECT, f: impl Fn(u32) -> u32) {
        if self.bits.is_null() {
            return;
        }
        for y in r.top.max(0)..r.bottom.min(self.h) {
            for x in r.left.max(0)..r.right.min(self.w) {
                let p = self.bits.add((y * self.w + x) as usize);
                *p = f(*p);
            }
        }
    }

    unsafe fn fill(&self, r: &RECT, colour: u32) {
        self.each(r, |_| colour);
    }

    /// Windows' drawing functions leave alpha at 0 (invisible on glass).
    unsafe fn make_opaque(&self, r: &RECT) {
        self.each(r, |p| p | 0xFF00_0000);
    }

    /// A border `t` pixels thick just outside `r`.
    unsafe fn ring(&self, r: &RECT, t: i32, colour: u32) {
        self.fill(&rect(r.left - t, r.top - t, r.right + t, r.top), colour);
        self.fill(&rect(r.left - t, r.bottom, r.right + t, r.bottom + t), colour);
        self.fill(&rect(r.left - t, r.top, r.left, r.bottom), colour);
        self.fill(&rect(r.right, r.top, r.right + t, r.bottom), colour);
    }

    /// Copy a live piece of the desktop (`src`, in screen coordinates) into `dst`.
    unsafe fn capture(&self, dst: &RECT, src: &RECT) {
        let screen = GetDC(null_mut());
        StretchBlt(
            self.dc, dst.left, dst.top, dst.right - dst.left, dst.bottom - dst.top,
            screen, src.left, src.top, src.right - src.left, src.bottom - src.top,
            SRCCOPY | CAPTUREBLT,
        );
        ReleaseDC(null_mut(), screen);
    }

    /// Like `capture`, but turned `rot` quarter-turns clockwise. `scratch` must be
    /// exactly the size of the picture *before* turning.
    unsafe fn capture_turned(&self, scratch: &Canvas, dst: &RECT, src: &RECT, rot: u8) {
        if rot == 0 {
            return self.capture(dst, src);
        }
        scratch.capture(&rect(0, 0, scratch.w, scratch.h), src);
        if self.bits.is_null() || scratch.bits.is_null() {
            return;
        }
        let (sw, sh) = (scratch.w, scratch.h);
        for y in 0..dst.bottom - dst.top {
            for x in 0..dst.right - dst.left {
                let (sx, sy) = match rot {
                    1 => (y, sh - 1 - x),
                    2 => (sw - 1 - x, sh - 1 - y),
                    _ => (sw - 1 - y, x),
                };
                if sx < 0 || sy < 0 || sx >= sw || sy >= sh {
                    continue;
                }
                let (px, py) = (dst.left + x, dst.top + y);
                if px < 0 || py < 0 || px >= self.w || py >= self.h {
                    continue;
                }
                *self.bits.add((py * self.w + px) as usize) = *scratch.bits.add((sy * sw + sx) as usize);
            }
        }
    }

    unsafe fn text(&self, r: &RECT, s: &str, flags: u32) {
        let wide: Vec<u16> = s.encode_utf16().collect();
        let mut r = *r;
        SetTextColor(self.dc, 0x00E0_E0E0);
        SetBkColor(self.dc, 0);
        DrawTextW(self.dc, wide.as_ptr(), wide.len() as i32, &mut r, flags);
    }

    unsafe fn show(&self, hwnd: HWND) {
        let dc = GetDC(hwnd);
        BitBlt(dc, 0, 0, self.w, self.h, self.dc, 0, 0, SRCCOPY);
        ReleaseDC(hwnd, dc);
    }

    unsafe fn free(&self) {
        DeleteDC(self.dc);
        DeleteObject(self.bmp);
    }
}

fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
    RECT { left, top, right, bottom }
}

fn contains(r: &RECT, x: i32, y: i32) -> bool {
    x >= r.left && x < r.right && y >= r.top && y < r.bottom
}

/// Largest rectangle with the same shape as `src`, centred inside `outer`.
fn fit(outer: &RECT, src: &RECT) -> RECT {
    let (ow, oh) = ((outer.right - outer.left) as f64, (outer.bottom - outer.top) as f64);
    let (sw, sh) = ((src.right - src.left) as f64, (src.bottom - src.top) as f64);
    let k = (ow / sw).min(oh / sh);
    let (w, h) = ((sw * k) as i32, (sh * k) as i32);
    let x = outer.left + (ow as i32 - w) / 2;
    let y = outer.top + (oh as i32 - h) / 2;
    rect(x, y, x + w, y + h)
}

// --------------------------------------------------------------- app state

struct App {
    dock: HWND,         // the floating bar
    view: HWND,         // the full-screen focus view (hidden until needed)
    font: HFONT,
    scale: f64,         // 1.0 at 100% display scaling, 1.5 at 150%, ...
    primary: RECT,      // the laptop screen
    work: RECT,         // the laptop screen minus the taskbar
    mons: Vec<RECT>,    // external monitors, left to right
    tiles: Vec<RECT>,   // where each thumbnail sits inside the dock
    dock_cv: Canvas,
    view_cv: Canvas,
    scratch: Canvas,    // work area for turned pictures
    rot: Vec<u8>,       // per monitor: quarter-turns clockwise (R key)
    last_move: u32,
    last_fwd: (i32, i32),
    pic: RECT,          // where the picture sits inside the focus view
    focused: Option<usize>,
    hover: Option<usize>,
    controlling: bool,  // true while the mouse is living on the focused monitor
    tracking: bool,
    tick: u32,
}

static mut APP: *mut App = null_mut();

/// The one-and-only App. Everything runs on a single thread, so this is safe.
unsafe fn app() -> &'static mut App {
    &mut *APP
}

// ---------------------------------------------------------------- monitors

unsafe extern "system" fn on_monitor(m: HMONITOR, _: HDC, _: *mut RECT, _: LPARAM) -> BOOL {
    let mut info: MONITORINFO = zeroed();
    info.cbSize = size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(m, &mut info) != 0 {
        if info.dwFlags & MONITORINFOF_PRIMARY != 0 {
            app().primary = info.rcMonitor;
            app().work = info.rcWork;
        } else {
            app().mons.push(info.rcMonitor);
        }
    }
    1 // keep going
}

/// Find the monitors, then size and place the dock and the focus view.
unsafe fn layout(recentre: bool) {
    let a = app();
    a.mons.clear();
    EnumDisplayMonitors(null_mut(), null(), Some(on_monitor), 0);
    a.mons.sort_by_key(|m| (m.left, m.top));
    a.rot.resize(a.mons.len(), 0);
    if a.focused.map_or(false, |i| i >= a.mons.len()) {
        unfocus();
    }

    // Thumbnails side by side, all the same height.
    let px = |v: f64| (v * a.scale) as i32;
    let (pad, gap, th) = (px(12.0), px(10.0), px(84.0));
    a.tiles.clear();
    let mut x = pad;
    for m in &a.mons {
        let tw = th * (m.right - m.left) / (m.bottom - m.top).max(1);
        a.tiles.push(rect(x, pad, x + tw, pad + th));
        x += tw + gap;
    }
    let w = if a.mons.is_empty() { px(260.0) } else { x - gap + pad };
    let h = th + 2 * pad;

    a.dock_cv.free();
    a.dock_cv = Canvas::new(w, h, a.font);
    let mut flags = SWP_NOACTIVATE;
    if !recentre {
        flags |= SWP_NOMOVE; // keep it where the user dragged it
    }
    SetWindowPos(
        a.dock, HWND_TOPMOST,
        (a.work.left + a.work.right - w) / 2, a.work.bottom - h - px(14.0), w, h, flags,
    );

    let (vw, vh) = (a.primary.right - a.primary.left, a.primary.bottom - a.primary.top);
    a.view_cv.free();
    a.view_cv = Canvas::new(vw, vh, a.font);
    SetWindowPos(a.view, null_mut(), a.primary.left, a.primary.top, vw, vh,
                 SWP_NOZORDER | SWP_NOACTIVATE);
    paint_dock(true);
}

// ----------------------------------------------------------------- drawing

/// `capture` = also refresh the live thumbnails (the slow part).
unsafe fn paint_dock(capture: bool) {
    let a = app();
    let cv = &a.dock_cv;
    let border = (3.0 * a.scale) as i32;
    if a.mons.is_empty() {
        let all = rect(0, 0, cv.w, cv.h);
        cv.fill(&all, 0xFF20_2020);
        cv.text(&all, "No external displays", DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        cv.make_opaque(&all);
    }
    for (i, tile) in a.tiles.iter().enumerate() {
        if capture {
            cv.capture(tile, &a.mons[i]);
            let label = rect(tile.left, tile.top, tile.left + 100, tile.top + 100);
            cv.text(&label, &format!(" {} ", i + 1), DT_SINGLELINE);
            cv.make_opaque(tile);
        }
        let colour = if a.focused == Some(i) {
            if a.controlling { GREEN } else { WHITE }
        } else if a.hover == Some(i) {
            BLUE
        } else {
            CLEAR
        };
        cv.ring(tile, border, colour);
    }
    cv.show(a.dock);
}

unsafe fn paint_view() {
    let a = app();
    let Some(i) = a.focused else { return };
    let (mon, rot) = (a.mons[i], a.rot[i]);
    let (mw, mh) = (mon.right - mon.left, mon.bottom - mon.top);
    let turned = rot % 2 == 1;
    let all = rect(0, 0, a.view_cv.w, a.view_cv.h);
    // A monitor turned a quarter-turn has its width and height swapped.
    a.pic = fit(&all, &rect(0, 0, if turned { mh } else { mw }, if turned { mw } else { mh }));
    let (pw, ph) = (a.pic.right - a.pic.left, a.pic.bottom - a.pic.top);
    if turned && (a.scratch.w != ph || a.scratch.h != pw) {
        a.scratch.free();
        a.scratch = Canvas::new(ph.max(1), pw.max(1), a.font);
    }
    let cv = &a.view_cv;
    cv.fill(&all, BLACK);
    cv.capture_turned(&a.scratch, &a.pic, &mon, rot);

    let hint = if a.controlling {
        // In the older mode the real pointer is on the monitor, and screen
        // captures leave pointers out, so draw one (only for an unturned picture).
        if !FORWARD && rot == 0 {
            let mut ci: CURSORINFO = zeroed();
            ci.cbSize = size_of::<CURSORINFO>() as u32;
            if GetCursorInfo(&mut ci) != 0 && ci.flags & CURSOR_SHOWING != 0 {
                let mut x = a.pic.left + (ci.ptScreenPos.x - mon.left) * pw / mw;
                let mut y = a.pic.top + (ci.ptScreenPos.y - mon.top) * ph / mh;
                let mut ii: ICONINFO = zeroed();
                if GetIconInfo(ci.hCursor, &mut ii) != 0 {
                    x -= ii.xHotspot as i32; // the pointer's "tip" inside its image
                    y -= ii.yHotspot as i32;
                    DeleteObject(ii.hbmMask);
                    DeleteObject(ii.hbmColor);
                }
                DrawIconEx(cv.dc, x, y, ci.hCursor, 0, 0, 0, null_mut(), DI_NORMAL);
            }
        }
        let t = (3.0 * a.scale) as i32;
        cv.ring(&rect(a.pic.left + t, a.pic.top + t, a.pic.right - t, a.pic.bottom - t), t, GREEN);
        "  CONTROLLING  -  hold Ctrl+Alt+Shift to return to the laptop  "
    } else {
        "  Click the picture to take control  -  R turns it  -  Esc closes  -  1-9 switch  "
    };
    let strip = rect(0, (6.0 * a.scale) as i32, cv.w, cv.h);
    cv.text(&strip, hint, DT_CENTER | DT_SINGLELINE);
    cv.show(a.view);
}

// ----------------------------------------------------------------- actions

unsafe fn focus(i: usize) {
    let a = app();
    if i >= a.mons.len() {
        return;
    }
    release_control();
    a.focused = Some(i);
    ShowWindow(a.view, SW_SHOW);
    SetWindowPos(a.view, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
    // Keep the dock above the focus view.
    SetWindowPos(a.dock, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    SetForegroundWindow(a.view);
    paint_view();
    paint_dock(false);
}

unsafe fn unfocus() {
    let a = app();
    release_control();
    a.focused = None;
    ShowWindow(a.view, SW_HIDE);
    paint_dock(false);
}

/// A spot in the focus view -> the matching spot on the real monitor,
/// undoing any turn of the picture. None if it is outside the picture.
fn to_monitor(a: &App, x: i32, y: i32) -> Option<(i32, i32)> {
    let i = a.focused?;
    if !contains(&a.pic, x, y) {
        return None;
    }
    let u = (x - a.pic.left) as f64 / (a.pic.right - a.pic.left) as f64;
    let v = (y - a.pic.top) as f64 / (a.pic.bottom - a.pic.top) as f64;
    let (fx, fy) = match a.rot[i] {
        0 => (u, v),
        1 => (v, 1.0 - u),
        2 => (1.0 - u, 1.0 - v),
        _ => (1.0 - v, u),
    };
    let m = a.mons[i];
    let (w, h) = (m.right - m.left, m.bottom - m.top);
    Some((m.left + ((fx * w as f64) as i32).clamp(0, w - 1), m.top + ((fy * h as f64) as i32).clamp(0, h - 1)))
}

/// While controlling in FORWARD mode the focus view must not grab keyboard focus,
/// otherwise your typing would land in Control Room instead of the monitor's window.
unsafe fn no_activate(on: bool) {
    let a = app();
    let ex = GetWindowLongPtrW(a.view, GWL_EXSTYLE);
    let flag = WS_EX_NOACTIVATE as isize;
    SetWindowLongPtrW(a.view, GWL_EXSTYLE, if on { ex | flag } else { ex & !flag });
}

unsafe fn take_control(x: i32, y: i32) {
    let a = app();
    let Some((mx, my)) = to_monitor(a, x, y) else { return };
    let Some(i) = a.focused else { return };
    a.controlling = true;
    if FORWARD {
        no_activate(true);
    } else {
        ClipCursor(&a.mons[i]); // confine the pointer to that monitor
        SetCursorPos(mx, my);
    }
    paint_dock(false);
}

/// Send one mouse event to the monitor. The real pointer hops there for an
/// instant and straight back, so on the laptop it never seems to move.
unsafe fn forward(msg: u32, wp: WPARAM, x: i32, y: i32) {
    let a = app();
    let (mut x, mut y) = (x, y);
    if msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL {
        let mut p = POINT { x, y }; // wheel messages carry screen coordinates
        ScreenToClient(a.view, &mut p);
        (x, y) = (p.x, p.y);
    }
    let Some((mx, my)) = to_monitor(a, x, y) else { return };
    let (flags, data) = match msg {
        WM_LBUTTONDOWN => (MOUSEEVENTF_LEFTDOWN, 0),
        WM_LBUTTONUP => (MOUSEEVENTF_LEFTUP, 0),
        WM_RBUTTONDOWN => (MOUSEEVENTF_RIGHTDOWN, 0),
        WM_RBUTTONUP => (MOUSEEVENTF_RIGHTUP, 0),
        WM_MBUTTONDOWN => (MOUSEEVENTF_MIDDLEDOWN, 0),
        WM_MBUTTONUP => (MOUSEEVENTF_MIDDLEUP, 0),
        WM_MOUSEWHEEL => (MOUSEEVENTF_WHEEL, ((wp >> 16) & 0xFFFF) as u16 as i16 as i32 as u32),
        WM_MOUSEHWHEEL => (MOUSEEVENTF_HWHEEL, ((wp >> 16) & 0xFFFF) as u16 as i16 as i32 as u32),
        _ => (0, 0),
    };
    if flags == 0 {
        // Plain movement. Putting the pointer back makes Windows report a move
        // at the same spot, so skip repeats or this would loop for ever.
        let held = wp & 0x13 != 0; // a mouse button is down (a drag)
        if a.last_fwd == (mx, my) {
            return;
        }
        let now = GetMessageTime() as u32;
        if !held && now.wrapping_sub(a.last_move) < 30 {
            return; // hovering does not need more than ~30 updates a second
        }
        a.last_move = now;
        a.last_fwd = (mx, my);
    }
    let (vx, vy) = (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN));
    let (vw, vh) = (GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
    let mut input: INPUT = zeroed();
    input.r#type = INPUT_MOUSE;
    input.Anonymous.mi = MOUSEINPUT {
        dx: ((mx - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32, // 0..65535 across all monitors
        dy: ((my - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32,
        mouseData: data,
        dwFlags: flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        time: 0,
        dwExtraInfo: 0,
    };
    let mut back: POINT = zeroed();
    GetCursorPos(&mut back);
    SendInput(1, &input, size_of::<INPUT>() as i32);
    SetCursorPos(back.x, back.y);
}

unsafe fn release_control() {
    let a = app();
    if !a.controlling {
        return;
    }
    a.controlling = false;
    if FORWARD {
        ReleaseCapture();
        no_activate(false);
    } else {
        ClipCursor(null());
        SetCursorPos((a.primary.left + a.primary.right) / 2, (a.primary.top + a.primary.bottom) / 2);
    }
    SetForegroundWindow(a.view);
    paint_dock(false);
}

unsafe fn key_down(key: VIRTUAL_KEY) -> bool {
    GetAsyncKeyState(key as i32) < 0
}

/// Runs about 30 times a second.
unsafe fn on_timer() {
    let a = app();
    a.tick += 1;
    if a.controlling {
        if key_down(VK_CONTROL) && key_down(VK_MENU) && key_down(VK_SHIFT) {
            release_control();
        } else if let (false, Some(i)) = (FORWARD, a.focused) {
            ClipCursor(&a.mons[i]); // Windows drops the confinement now and then
        }
    }
    if a.focused.is_some() {
        paint_view();
    }
    if a.tick % THUMB_EVERY == 0 {
        paint_dock(true);
    }
}

// --------------------------------------------------------- window messages

fn tile_at(a: &App, x: i32, y: i32) -> Option<usize> {
    a.tiles.iter().position(|t| contains(t, x, y))
}

/// Mouse position packed into a message's lparam.
fn point(lp: LPARAM) -> (i32, i32) {
    ((lp & 0xFFFF) as i16 as i32, ((lp >> 16) & 0xFFFF) as i16 as i32)
}

unsafe fn repaint(hwnd: HWND, cv: &Canvas) {
    let mut ps: PAINTSTRUCT = zeroed();
    let dc = BeginPaint(hwnd, &mut ps);
    BitBlt(dc, 0, 0, cv.w, cv.h, cv.dc, 0, 0, SRCCOPY);
    EndPaint(hwnd, &ps);
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if APP.is_null() || app().dock.is_null() || app().view.is_null() {
        return DefWindowProcW(hwnd, msg, wp, lp); // still starting up
    }
    let a = app();
    let (x, y) = point(lp);

    if hwnd == a.view {
        let mouse = matches!(msg, WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP
            | WM_MBUTTONDOWN | WM_MBUTTONUP | WM_MOUSEWHEEL | WM_MOUSEHWHEEL);
        match msg {
            _ if mouse && FORWARD && a.controlling => {
                // Keep receiving the mouse during a drag, even outside the picture.
                if matches!(msg, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN) {
                    SetCapture(hwnd);
                }
                forward(msg, wp, x, y);
                if matches!(msg, WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP) && wp & 0x13 == 0 {
                    ReleaseCapture();
                }
            }
            WM_KEYDOWN if wp == 0x52 => {
                if let Some(i) = a.focused {
                    a.rot[i] = (a.rot[i] + 1) % 4; // R: turn the picture a quarter-turn
                }
            }
            WM_LBUTTONUP => take_control(x, y),
            WM_RBUTTONDOWN => unfocus(),
            WM_KEYDOWN if wp == VK_ESCAPE as usize => unfocus(),
            WM_KEYDOWN if (0x31..=0x39).contains(&wp) => focus(wp - 0x31),
            WM_ERASEBKGND => return 1,
            WM_PAINT => repaint(hwnd, &a.view_cv),
            _ => return DefWindowProcW(hwnd, msg, wp, lp),
        }
        return 0;
    }

    match msg {
        WM_TIMER => on_timer(),
        // Thumbnails are clickable; anywhere else drags the dock.
        WM_NCHITTEST => {
            let mut p = POINT { x, y };
            ScreenToClient(hwnd, &mut p);
            return if tile_at(a, p.x, p.y).is_some() { HTCLIENT } else { HTCAPTION } as LRESULT;
        }
        WM_MOUSEMOVE | WM_MOUSELEAVE | WM_NCMOUSEMOVE => {
            let now = if msg == WM_MOUSEMOVE { tile_at(a, x, y) } else { None };
            if msg == WM_MOUSELEAVE {
                a.tracking = false;
            } else if msg == WM_MOUSEMOVE && !a.tracking {
                let mut t = TRACKMOUSEEVENT {
                    cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                a.tracking = TrackMouseEvent(&mut t) != 0;
            }
            if now != a.hover {
                a.hover = now;
                paint_dock(false);
            }
        }
        WM_LBUTTONUP => match tile_at(a, x, y) {
            Some(i) if a.focused == Some(i) => unfocus(),
            Some(i) => focus(i),
            None => {}
        },
        WM_RBUTTONUP | WM_NCRBUTTONUP => {
            let menu = CreatePopupMenu();
            AppendMenuW(menu, MF_STRING, 1, w!("Exit Control Room"));
            let mut p: POINT = zeroed();
            GetCursorPos(&mut p);
            SetForegroundWindow(hwnd);
            let picked = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_BOTTOMALIGN, p.x, p.y, 0, hwnd, null());
            DestroyMenu(menu);
            if picked == 1 {
                DestroyWindow(hwnd);
            }
        }
        // Always look "active", otherwise Windows turns the glass effect off.
        WM_NCACTIVATE => return DefWindowProcW(hwnd, msg, 1, lp),
        WM_DISPLAYCHANGE => layout(true), // a monitor was plugged in or removed
        WM_ERASEBKGND => return 1,
        WM_PAINT => repaint(hwnd, &a.dock_cv),
        WM_DESTROY => {
            ClipCursor(null());
            PostQuitMessage(0);
        }
        _ => return DefWindowProcW(hwnd, msg, wp, lp),
    }
    0
}

// -------------------------------------------------------------------- main

unsafe fn set_dwm(hwnd: HWND, attribute: i32, value: i32) {
    DwmSetWindowAttribute(hwnd, attribute as u32, &value as *const i32 as _, 4);
}

fn main() {
    unsafe {
        // Work in real pixels on every monitor, whatever its scaling setting.
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let scale = GetDpiForSystem() as f64 / 96.0;
        let instance = GetModuleHandleW(null());

        let mut class: WNDCLASSW = zeroed();
        class.lpfnWndProc = Some(wndproc);
        class.hInstance = instance;
        class.hCursor = LoadCursorW(null_mut(), IDC_ARROW);
        class.lpszClassName = w!("ControlRoom");
        RegisterClassW(&class);

        let font = CreateFontW(
            -(13.0 * scale) as i32, 0, 0, 0, 600, 0, 0, 0, 0, 0, 0, 0, 0, w!("Segoe UI"),
        );
        APP = Box::into_raw(Box::new(App {
            dock: null_mut(),
            view: null_mut(),
            font,
            scale,
            primary: zeroed(),
            work: zeroed(),
            mons: Vec::new(),
            tiles: Vec::new(),
            dock_cv: Canvas::new(1, 1, font),
            view_cv: Canvas::new(1, 1, font),
            scratch: Canvas::new(1, 1, font),
            rot: Vec::new(),
            last_move: 0,
            last_fwd: (-1, -1),
            pic: zeroed(),
            focused: None,
            hover: None,
            controlling: false,
            tracking: false,
            tick: 0,
        }));

        // Borderless, always on top, and kept out of the taskbar / Alt+Tab.
        let style = WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
        let make = || {
            CreateWindowExW(style, w!("ControlRoom"), w!("Control Room"), WS_POPUP,
                            0, 0, 100, 100, null_mut(), null_mut(), instance, null())
        };
        let (view, dock) = (make(), make());
        app().view = view;
        app().dock = dock;

        // The Windows 11 look: dark, rounded, glass all the way through.
        set_dwm(dock, DWMWA_USE_IMMERSIVE_DARK_MODE, 1);
        set_dwm(dock, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND);
        set_dwm(dock, DWMWA_SYSTEMBACKDROP_TYPE,
                if USE_MICA_ALT { DWMSBT_TABBEDWINDOW } else { DWMSBT_TRANSIENTWINDOW });
        let whole_window = MARGINS {
            cxLeftWidth: -1, cxRightWidth: -1, cyTopHeight: -1, cyBottomHeight: -1,
        };
        DwmExtendFrameIntoClientArea(dock, &whole_window);

        layout(true);
        ShowWindow(dock, SW_SHOW);
        SetTimer(dock, 1, FRAME_MS, None);

        // The message loop: Windows hands us events until the dock is closed.
        let mut msg: MSG = zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
