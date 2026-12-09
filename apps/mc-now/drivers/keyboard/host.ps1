# host.ps1 —— 常驻的键鼠注入器（P1）。
#
# 为什么是"常驻"：`Add-Type` 编一次 C# 要 1~2 秒；每次动作都起一个 PowerShell 就是 600ms/次，
# 游戏里根本没法用。所以进程常驻，Node 那边一行一个 JSON 地喂它（见 host.js）。
#
# 为什么自己 P/Invoke `SendInput` 而不用 `SendKeys`：
#   `SendKeys` 只能"敲一下"，**不支持按住**。而游戏里按住 W 是最基本的操作。
#
# 协议（一行一个 JSON）：
#   {"id":1,"op":"ping"}                                  → {"id":1,"ok":true}
#   {"id":2,"op":"foreground"}                            → {"id":2,"ok":true,"title":"...","pid":123,"hwnd":456}
#   {"id":3,"op":"key","vk":87,"down":true,"extended":false}
#   {"id":4,"op":"type","text":"hello"}
#   {"id":5,"op":"mouse","dx":10,"dy":-5,"data":0,"flags":1}
#   {"id":6,"op":"releaseAll"}
#   {"id":7,"op":"clipboard"}                             → 只给自测用（读回注入结果）
#   {"id":8,"op":"exit"}
#
# 三条安全设计：
#   1. 键位表在 JS 里（可单测），这里只收数字 vk —— 少一张两边要同步的表。
#   2. 自己记着"哪些键是按下的"；releaseAll 由宿主执行，不依赖 Node 记对。
#   3. **stdin 关闭（父进程死了）会自动松开所有键**再退出。否则 W 会一直按着，
#      人一直往前跑 —— 这是这类工具最容易出的事故。

$ErrorActionPreference = 'Stop'
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class DshInput
{
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    // Sequential layout lets the CLR compute alignment: union starts at 8 on x64, 4 on x86.
    // Hardcoding [FieldOffset(4)] is wrong on x64 (a very common bug).
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    public const uint KEYEVENTF_SCANCODE = 0x0008;

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    public static extern ushort MapVirtualKey(uint uCode, uint uMapType);

    // 返回低字节 = VK，高字节 = 需要的修饰键（1=Shift 2=Ctrl 4=Alt）；-1 = 当前布局打不出来
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern short VkKeyScanW(char ch);

    public static int InputSize()
    {
        return Marshal.SizeOf(typeof(INPUT));
    }

    public static bool Key(int vk, bool up, bool useScan)
    {
        INPUT[] arr = new INPUT[1];
        arr[0].type = INPUT_KEYBOARD;
        arr[0].u.ki.wVk = (ushort)vk;
        arr[0].u.ki.wScan = MapVirtualKey((uint)vk, 0);
        // useScan=true：发扫描码（游戏 / DirectInput 认这个）
        // useScan=false：发虚拟键码（记事本这类普通程序最稳）
        uint flags = useScan ? KEYEVENTF_SCANCODE : 0;
        if (up) flags |= KEYEVENTF_KEYUP;
        // Arrows / Ins / Del / Home / End / PgUp / PgDn / numpad are extended keys,
        // without this flag some apps read them as numpad digits.
        if (IsExtended(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
        arr[0].u.ki.dwFlags = flags;
        arr[0].u.ki.time = 0;
        arr[0].u.ki.dwExtraInfo = IntPtr.Zero;
        return SendInput(1, arr, Marshal.SizeOf(typeof(INPUT))) == 1;
    }

    public static bool IsExtended(int vk)
    {
        if (vk >= 0x21 && vk <= 0x2E) return true;   // PgUp/PgDn/End/Home/arrows/Ins/Del
        if (vk >= 0x6A && vk <= 0x6F) return true;   // numpad
        if (vk == 0x5B || vk == 0x5C || vk == 0x5D) return true; // Win / RWin / Apps
        if (vk == 0x90 || vk == 0x2C || vk == 0x2D || vk == 0x2E) return true; // NumLock/PrintScreen etc
        return false;
    }

    // Push one chunk of chars. JS decides the chunk size so cancel can interleave.
    //
    // 这里**不用 KEYEVENTF_UNICODE 走全程**：实测 Win11 + 记事本下，一旦字符串里有空格，
    // 空格之后的所有字符都会变成"最后一个字"（"HELLO-12345 second line" → "HELLO-12345 eeeee..."）。
    // 换成"每个字查 VkKeyScan → 该按 Shift 就按 Shift → 发真实按键"就完全正常。
    // 键盘布局打不出来的字（中文）再退回 UNICODE 事件。
    public static int TypeText(string s, bool useScan, double spinMs)
    {
        if (s == null || s.Length == 0) return 0;
        int okChars = 0;
        for (int i = 0; i < s.Length; i++)
        {
            char ch = s[i];
            short scan = VkKeyScanW(ch);
            int vk = scan & 0xff;
            int state = (scan >> 8) & 0xff;
            bool shift = (state & 1) == 1;
            bool ctrl = (state & 2) == 2;
            bool alt = (state & 4) == 4;

            bool ok;
            if (scan != -1 && !ctrl && !alt)
            {
                if (shift) Key(0x10, false, useScan);              // Shift down
                bool down = Key(vk, false, useScan);
                bool up = Key(vk, true, useScan);
                if (shift) Key(0x10, true, useScan);               // Shift up
                ok = down && up;
            }
            else
            {
                ok = UnicodeChar(ch) == 2;                          // down + up 都被接受
            }
            if (ok) okChars++;
            // 字间留 ~1.2ms：连发 2~4 个事件/字、一秒几百个，系统会吞（实测丢一半以上）。
            // 人打字不会这么快；这里只要"不丢"，不需要极限速度。
            SpinMs(spinMs);
        }
        return okChars;
    }

    /** 忙等（Thread.Sleep(1) 在 Windows 上实际是 15.6ms，太快变成 3 秒）。 */
    public static void SpinMs(double ms)
    {
        long start = Stopwatch.GetTimestamp();
        long ticks = (long)(ms * Stopwatch.Frequency / 1000.0);
        while (Stopwatch.GetTimestamp() - start < ticks) { }
    }

    // 布局里打不出来的字才走这里（中文）。一次只发一个字，别攒数组。
    public static int UnicodeChar(ushort ch)
    {
        INPUT[] arr = new INPUT[2];
        int size = Marshal.SizeOf(typeof(INPUT));

        arr[0].type = INPUT_KEYBOARD;
        arr[0].u.ki.wVk = 0;
        arr[0].u.ki.wScan = ch;
        arr[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
        arr[0].u.ki.time = 0;
        arr[0].u.ki.dwExtraInfo = IntPtr.Zero;

        arr[1].type = INPUT_KEYBOARD;
        arr[1].u.ki.wVk = 0;
        arr[1].u.ki.wScan = ch;
        arr[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        arr[1].u.ki.time = 0;
        arr[1].u.ki.dwExtraInfo = IntPtr.Zero;

        return (int)SendInput(2, arr, size);
    }

    public static bool Mouse(int dx, int dy, int data, uint flags)
    {
        INPUT[] arr = new INPUT[1];
        arr[0].type = INPUT_MOUSE;
        arr[0].u.mi.dx = dx;
        arr[0].u.mi.dy = dy;
        arr[0].u.mi.mouseData = (uint)data;
        arr[0].u.mi.dwFlags = flags;
        arr[0].u.mi.time = 0;
        arr[0].u.mi.dwExtraInfo = IntPtr.Zero;
        return SendInput(1, arr, Marshal.SizeOf(typeof(INPUT))) == 1;
    }

    // 诊断：C# 这边到底看到了哪些字符（查"空格之后全变成最后一个字"那类问题）
    public static string DumpCodes(string s)
    {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.Length; i++)
        {
            sb.Append(((int)s[i]).ToString("x"));
            sb.Append(' ');
        }
        return sb.ToString().Trim();
    }

    public static string ForegroundTitle()
    {
        IntPtr h = GetForegroundWindow();
        StringBuilder sb = new StringBuilder(1024);
        GetWindowTextW(h, sb, sb.Capacity);
        return sb.ToString();
    }

    public static long ForegroundHwnd()
    {
        return (long)GetForegroundWindow();
    }

    public static uint ForegroundPid()
    {
        uint pid = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        return pid;
    }
}
'@

function Write-Line($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 6
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

# vk -> 这次按下用的是不是扫描码。松开必须用同一种方式，否则键会"卡住"。
$pressed = @{}

function Release-All {
    foreach ($vk in @($pressed.Keys)) {
        [void][DshInput]::Key([int]$vk, $true, [bool]$pressed[$vk])
        [void]$pressed.Remove($vk)
    }
    # 防御：打字时 Shift 的抬起是在 C# 里发的，万一被系统吞了就永远按住 ——
    # 粘住的 Shift/Ctrl/Alt/Win 会让后面的按键全变成快捷键，甚至弹出任务栏菜单。
    foreach ($vk in @(0x10, 0x11, 0x12, 0x5B, 0x5C)) {
        [void][DshInput]::Key([int]$vk, $true, $true)
        [void][DshInput]::Key([int]$vk, $true, $false)
    }
}

Write-Line @{ event = 'ready'; ok = $true; pid = $PID }

try {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }        # 父进程没了 → 松键退出
        if ($line.Trim().Length -eq 0) { continue }

        $req = $null
        try { $req = $line | ConvertFrom-Json } catch {
            Write-Line @{ id = $null; ok = $false; error = 'bad json' }
            continue
        }

        $id = $req.id
        try {
            switch ($req.op) {
                'ping' { Write-Line @{ id = $id; ok = $true; size = [DshInput]::InputSize() } }

                'foreground' {
                    Write-Line @{
                        id = $id; ok = $true
                        title = [DshInput]::ForegroundTitle()
                        hwnd = [DshInput]::ForegroundHwnd()
                        pid = [DshInput]::ForegroundPid()
                    }
                }

                'key' {
                    $vk = [int]$req.vk
                    $down = [bool]$req.down
                    $useScan = $true
                    if ($null -ne $req.scan) { $useScan = [bool]$req.scan }
                    $okOne = [DshInput]::Key($vk, (-not $down), $useScan)
                    if ($down) { $pressed[$vk] = $useScan } else { [void]$pressed.Remove($vk) }
                    Write-Line @{ id = $id; ok = $okOne }
                }

                'type' {
                    $text = [string]$req.text
                    if ($null -eq $text) { $text = '' }
                    $spin = 1.2
                    if ($null -ne $req.spinMs) { $spin = [double]$req.spinMs }
                    $sent = [DshInput]::TypeText($text, $true, $spin)
                    Write-Line @{ id = $id; ok = ($sent -eq $text.Length); sent = $sent; chars = $text.Length }
                }

                'mouse' {
                    $okm = [DshInput]::Mouse([int]$req.dx, [int]$req.dy, [int]$req.data, [uint32]$req.flags)
                    Write-Line @{ id = $id; ok = $okm }
                }

                'releaseAll' {
                    Release-All
                    Write-Line @{ id = $id; ok = $true; pressed = 0 }
                }

                'clipboard' {
                    $txt = ''
                    try { $txt = (Get-Clipboard -Raw) } catch { $txt = '' }
                    Write-Line @{ id = $id; ok = $true; text = $txt }
                }

                # 诊断用：原样回显收到的字符串（查编码/截断问题，见 selftest 的踩坑记录）
                'echo' {
                    $t = [string]$req.text
                    if ($null -eq $t) { $t = '' }
                    $codes = @()
                    foreach ($c in $t.ToCharArray()) { $codes += ('{0:x}' -f [int]$c) }
                    Write-Line @{ id = $id; ok = $true; text = $t; len = $t.Length; codes = ($codes -join ' ') }
                }

                # 诊断用：C# 侧看到的字符码（和 echo 对比就知道是在哪一层坏的）
                'dumpcodes' {
                    $t = [string]$req.text
                    if ($null -eq $t) { $t = '' }
                    Write-Line @{ id = $id; ok = $true; len = $t.Length; codes = [DshInput]::DumpCodes($t) }
                }

                'exit' { Write-Line @{ id = $id; ok = $true }; break }

                default { Write-Line @{ id = $id; ok = $false; error = "unknown op $($req.op)" } }
            }
        }
        catch {
            Write-Line @{ id = $id; ok = $false; error = $_.Exception.Message }
        }
    }
}
finally {
    # 不管怎么退出（正常 / 父进程死 / 异常），都不许留着按下的键
    try { Release-All } catch { }
}
