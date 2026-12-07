<#
.SYNOPSIS
    Every app in the Start menu, with its icon, as JSON for MINO's globe.

.DESCRIPTION
    Get-StartApps covers classic programs, Store apps (WhatsApp, Spotify),
    Chrome web apps and system tools alike, and every one of them opens the
    same way: explorer.exe "shell:AppsFolder\<AppID>". Icons come from the same
    place, through IShellItemImageFactory, which hands back the real icon with
    its transparency for any kind of app — no per-type special cases.

    Output: [{ "name", "id", "icon" (base64 PNG or null) }, ...] on stdout.
#>
param([int]$Size = 64)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class MinoIcons {
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx; public int cy; public SIZE(int x, int y) { cx = x; cy = y; } }
  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public short bmPlanes, bmBitsPixel; public IntPtr bmBits; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory item);
  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int size, out BITMAP bmp);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  public static string Png(string appId, int size) {
    IShellItemImageFactory f;
    try { SHCreateItemFromParsingName("shell:AppsFolder\\" + appId, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out f); }
    catch { return null; }
    IntPtr hbm;
    // SIIGBF_BIGGERSIZEOK | SIIGBF_ICONONLY
    if (f.GetImage(new SIZE(size, size), 0x1 | 0x4, out hbm) != 0 || hbm == IntPtr.Zero) return null;
    try {
      BITMAP b;
      GetObject(hbm, Marshal.SizeOf(typeof(BITMAP)), out b);
      if (b.bmBits == IntPtr.Zero || b.bmBitsPixel != 32) {
        using (var plain = Image.FromHbitmap(hbm)) return Encode(plain);
      }
      // A 32-bit DIB section, bottom-up: copy the rows out with their alpha.
      using (var bmp = new Bitmap(b.bmWidth, b.bmHeight, PixelFormat.Format32bppArgb)) {
        var data = bmp.LockBits(new Rectangle(0, 0, b.bmWidth, b.bmHeight), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        var row = new byte[b.bmWidthBytes];
        for (int y = 0; y < b.bmHeight; y++) {
          Marshal.Copy(b.bmBits + (b.bmHeight - 1 - y) * b.bmWidthBytes, row, 0, row.Length);
          Marshal.Copy(row, 0, data.Scan0 + y * data.Stride, Math.Min(row.Length, data.Stride));
        }
        bmp.UnlockBits(data);
        return Encode(bmp);
      }
    } finally { DeleteObject(hbm); }
  }

  static string Encode(Image img) {
    using (var ms = new MemoryStream()) { img.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
  }
}
'@

$skip = '^(Uninstall|Readme|Documentation|Release Notes|Help|License|Website|com\.mino\.desktop)'
$apps = Get-StartApps | Where-Object { $_.Name -notmatch $skip -and $_.AppID -ne 'com.mino.desktop' } | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; id = $_.AppID; icon = [MinoIcons]::Png($_.AppID, $Size) }
}
[Console]::OutputEncoding = [Text.Encoding]::UTF8
@($apps) | ConvertTo-Json -Compress -Depth 3
