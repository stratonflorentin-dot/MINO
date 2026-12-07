<#
.SYNOPSIS
    Puts a window behind the desktop icons, as a live wallpaper.

.DESCRIPTION
    Windows has no API for this. The established technique (Lively Wallpaper
    and others): send Progman the undocumented 0x052C message, which makes
    Explorer split the desktop into an icon layer (SHELLDLL_DefView) and a
    wallpaper layer (WorkerW), then re-parent our window between the two.

    Windows 11 24H2 moved the WorkerW inside Progman. There the window becomes
    a child of Progman placed directly beneath the icon layer; on older builds
    it becomes a child of the separate top-level WorkerW.

    Prints the mode used ("24h2" or "legacy") or "fail".
#>
param([Parameter(Mandatory)][long]$Hwnd)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MinoWallpaper {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string c, string n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr after, string c, string n);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);

  public static string Attach(IntPtr wnd) {
    SetProcessDPIAware();
    IntPtr progman = FindWindow("Progman", null);
    if (progman == IntPtr.Zero) return "fail";
    IntPtr r;
    SendMessageTimeout(progman, 0x052C, new IntPtr(0xD), new IntPtr(1), 0, 1000, out r);
    SendMessageTimeout(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, 0, 1000, out r);

    // Primary monitor, placed relative to the virtual desktop Progman spans.
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int w = GetSystemMetrics(0), h = GetSystemMetrics(1);
    int x = -vx, y = -vy;

    // A child window, not a popup, once it lives inside the desktop.
    const int GWL_STYLE = -16;
    int style = GetWindowLong(wnd, GWL_STYLE);
    // Drop every frame bit too (caption, sizing border, borders). Left in,
    // Windows keeps an invisible 8px resize border on the left, right and
    // bottom, and the old wallpaper shows through it.
    const int FRAME = 0x00C00000 | 0x00040000 | 0x00800000 | 0x00400000 | 0x00020000 | 0x00010000;
    style = (style & ~unchecked((int)0x80000000) & ~FRAME) | 0x40000000;
    SetWindowLong(wnd, GWL_STYLE, style);
    const int GWL_EXSTYLE = -20;
    int ex = GetWindowLong(wnd, GWL_EXSTYLE);
    ex &= ~(0x00000001 | 0x00000200 | 0x00020000 | 0x00000100);
    SetWindowLong(wnd, GWL_EXSTYLE, ex);

    const uint SWP_NOACTIVATE = 0x0010, SWP_SHOWWINDOW = 0x0040, SWP_NOZORDER = 0x0004, SWP_FRAMECHANGED = 0x0020;
    IntPtr defView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
    IntPtr innerWorker = FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
    if (defView != IntPtr.Zero && innerWorker != IntPtr.Zero) {
      SetParent(wnd, progman);
      // Inserted after the icon layer = directly beneath it, above WorkerW.
      SetWindowPos(wnd, defView, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
      return "24h2";
    }

    IntPtr worker = IntPtr.Zero;
    EnumWindows((top, l) => {
      if (FindWindowEx(top, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero) {
        worker = FindWindowEx(IntPtr.Zero, top, "WorkerW", null);
      }
      return true;
    }, IntPtr.Zero);
    if (worker == IntPtr.Zero) return "fail";
    SetParent(wnd, worker);
    SetWindowPos(wnd, IntPtr.Zero, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOZORDER | SWP_FRAMECHANGED);
    return "legacy";
  }
}
'@

[MinoWallpaper]::Attach([IntPtr]$Hwnd)
