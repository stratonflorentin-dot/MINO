<#
.SYNOPSIS
    Reports mouse activity over the bare desktop, so the wallpaper globe can be
    clicked even though it sits beneath the icon layer.

.DESCRIPTION
    A low-level mouse hook sees every move and click system-wide; this passes
    on only those whose target is the desktop itself (the icon list, its
    container, Progman/WorkerW, or the wallpaper window), as lines on stdout:

        move <x> <y>      (throttled to ~30 per second)
        down <x> <y>
        up <x> <y>

    in physical pixels. Nothing is blocked or altered: Explorer still gets the
    click too. It exits when stdin closes, i.e. when MINO does.

    -Icons show|hide instead toggles the desktop icons once and exits.
#>
param([long]$Wallpaper = 0, [string]$Icons = '')

Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class MinoPointer {
  delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT { public POINT pt; public int mouseData, flags, time; public IntPtr extra; }
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, int thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string c, string n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string n);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  delegate bool EnumProc(IntPtr h, IntPtr l);

  static HookProc proc = Hook;
  static IntPtr wallpaper;
  static int lastMove;

  static bool OverDesktop(POINT p) {
    IntPtr h = WindowFromPoint(p);
    if (h == wallpaper) return true;
    var sb = new StringBuilder(64);
    GetClassName(h, sb, 64);
    string c = sb.ToString();
    return c == "SysListView32" || c == "SHELLDLL_DefView" || c == "Progman" || c == "WorkerW";
  }

  static IntPtr Hook(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      var m = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(MSLLHOOKSTRUCT));
      int msg = w.ToInt32();
      string kind = msg == 0x0200 ? "move" : msg == 0x0201 ? "down" : msg == 0x0202 ? "up" : null;
      if (kind != null && (kind != "move" || Environment.TickCount - lastMove > 33) && OverDesktop(m.pt)) {
        if (kind == "move") lastMove = Environment.TickCount;
        Console.Out.WriteLine(kind + " " + m.pt.x + " " + m.pt.y);
        Console.Out.Flush();
      }
    }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }

  [StructLayout(LayoutKind.Sequential)] struct RECT { public int l, t, r, b; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  static int covered = -1;

  /**
   * "cover 1" while the foreground window fills the primary screen (maximised
   * or full screen), "cover 0" when it no longer does: nobody can see the
   * wallpaper then, so MINO stops drawing it.
   */
  static void CheckCover() {
    IntPtr fg = GetForegroundWindow();
    int now = 0;
    if (fg != IntPtr.Zero && fg != wallpaper) {
      var sb = new StringBuilder(64);
      GetClassName(fg, sb, 64);
      string c = sb.ToString();
      if (c != "Progman" && c != "WorkerW" && c != "Shell_TrayWnd") {
        RECT r;
        GetWindowRect(fg, out r);
        int w = GetSystemMetrics(0), h = GetSystemMetrics(1);
        bool fills = r.l <= 0 && r.t <= 0 && r.r >= w && r.b >= h - 60;
        if (IsZoomed(fg) || fills) now = 1;
      }
    }
    if (now != covered) {
      covered = now;
      Console.Out.WriteLine("cover " + now + " 0");
      Console.Out.Flush();
    }
  }

  public static void Run(long wp) {
    SetProcessDPIAware();
    wallpaper = new IntPtr(wp);
    SetWindowsHookEx(14, proc, GetModuleHandle(null), 0);
    var timer = new Timer();
    timer.Interval = 1000;
    timer.Tick += (s, e) => CheckCover();
    timer.Start();
    // Stop when MINO goes away: its end of our stdin closes.
    var t = new System.Threading.Thread(() => { while (Console.In.ReadLine() != null) { } Application.Exit(); });
    t.IsBackground = true;
    t.Start();
    Application.Run();
  }

  public static string Icons(bool show) {
    IntPtr list = IntPtr.Zero;
    EnumWindows((top, l) => {
      IntPtr view = FindWindowEx(top, IntPtr.Zero, "SHELLDLL_DefView", null);
      if (view != IntPtr.Zero) list = FindWindowEx(view, IntPtr.Zero, "SysListView32", null);
      return list == IntPtr.Zero;
    }, IntPtr.Zero);
    if (list == IntPtr.Zero) return "fail";
    ShowWindow(list, show ? 5 : 0);
    return show ? "shown" : "hidden";
  }
}
'@

if ($Icons) { [MinoPointer]::Icons($Icons -eq 'show'); exit }
[MinoPointer]::Run($Wallpaper)
