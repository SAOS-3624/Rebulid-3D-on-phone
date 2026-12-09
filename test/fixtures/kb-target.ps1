# kb-target.ps1 —— P1 用的"假目标"：一个只有多行文本框的窗口。
#
# 为什么要它：记事本不可控（Win11 是多标签 + 会话恢复，还会被系统窗口抢焦点），
# 拿它当验收目标会分不清"我们丢键"还是"记事本自己乱"。
# 这个窗口每次 TextChanged 都把**完整内容**写到一个文件里，读回来就是键盘到底打进了什么。
#
# 用法：
#   powershell -NoProfile -File kb-target.ps1 -Token dshkbtest123 -Out out.txt
# 然后把窗口顶到前台，往里打字；文件会实时更新。进程被 kill 即结束。

param(
    [string]$Token = 'dsh-kb-target',
    [string]$Out = '',
    [string]$ReadyFile = ''
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = $Token
$form.Width = 760
$form.Height = 320
$form.StartPosition = 'CenterScreen'
# 不用 TopMost：两个 TopMost 窗口会互相压，测焦点切换时反而切不动

$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.Dock = 'Fill'
$box.ScrollBars = 'Vertical'
$box.Font = New-Object System.Drawing.Font('Consolas', 14)
$box.AcceptsReturn = $true
$box.AcceptsTab = $true

$dirty = $false
$write = {
    if ($Out) {
        try { [System.IO.File]::WriteAllText($Out, $script:box.Text, (New-Object System.Text.UTF8Encoding($false))) } catch { }
    }
    $script:dirty = $false
}
$box.Add_TextChanged({ $script:dirty = $true })

# 每 100ms 落一次盘，而不是每次 TextChanged 都写：
# 一次 200 字的输入会触发 200 次 TextChanged，逐次写盘会让目标窗口本身变卡，
# 测出来的"丢字"就分不清是键盘丢的还是目标卡了。
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({ if ($script:dirty) { $write.Invoke() } })
$timer.Start()

$form.Controls.Add($box)
$form.Add_Shown({
    $form.Activate()
    $box.Focus()
    if ($ReadyFile) {
        try { [System.IO.File]::WriteAllText($ReadyFile, 'ready') } catch { }
    }
    $write.Invoke()
})

[void]$form.ShowDialog()
