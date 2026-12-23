param(
    [switch]$Daemon
)

# MEERA Persistent Click Overlay HUD — Electric Violet (#a855f7) + Rose (#f472b6)
# Runs resident in background reading 1-line JSON commands from stdin (<5ms show latency).
# Tracks the live cursor at 50 FPS during smooth glide + frames target bounds + shows top MEERA pill.
$ErrorActionPreference = "SilentlyContinue"

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MeeraHudWin32 {
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }
}
"@ -ErrorAction SilentlyContinue

[MeeraHudWin32]::SetProcessDPIAware() | Out-Null

$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$prim = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" Focusable="False">
  <Canvas x:Name="RootCanvas" IsHitTestVisible="False">
    <!-- Top Floating Status Pill (Electric Violet + Rose) -->
    <Border x:Name="TopPill" Width="360" Height="42" CornerRadius="21"
            Background="#E8100A1E" BorderBrush="#FFA855F7" BorderThickness="1.5">
      <Border.Effect>
        <DropShadowEffect Color="#A855F7" BlurRadius="18" ShadowDepth="0" Opacity="0.6"/>
      </Border.Effect>
      <Grid Margin="14,0,14,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <Grid Grid.Column="0" Width="20" Height="20" VerticalAlignment="Center" Margin="0,0,8,0">
          <Ellipse Stroke="#FFC084FC" StrokeThickness="2" Width="18" Height="18"/>
          <Ellipse Fill="#FFF472B6" Width="6" Height="6"/>
        </Grid>
        <TextBlock Grid.Column="1" Text="MEERA" Foreground="#FFF8FAFC" FontFamily="Segoe UI" FontWeight="Bold"
                   FontSize="12" VerticalAlignment="Center" Margin="0,0,10,0"/>
        <Border Grid.Column="2" BorderBrush="#44C084FC" BorderThickness="1,0,0,0" Padding="10,0,0,0" VerticalAlignment="Center">
          <StackPanel Orientation="Horizontal">
            <TextBlock x:Name="PillStep" Text="01" Foreground="#FFF472B6" FontFamily="Consolas" FontWeight="Bold" FontSize="12" Margin="0,0,7,0"/>
            <TextBlock x:Name="PillState" Text="gliding" Foreground="#FFE2E8F0" FontFamily="Segoe UI" FontSize="12"/>
          </StackPanel>
        </Border>
        <TextBlock x:Name="PillDur" Grid.Column="3" Text="0.4s" Foreground="#FFC084FC" FontFamily="Consolas" FontSize="11" VerticalAlignment="Center"/>
      </Grid>
    </Border>

    <!-- Soft Target Glow + Violet/Rose Corner Brackets -->
    <Rectangle x:Name="TargetRect" RadiusX="6" RadiusY="6" Fill="#1EA855F7"/>
    <Polyline x:Name="BracketTL" Stroke="#FFC084FC" StrokeThickness="2.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline x:Name="BracketTR" Stroke="#FFF472B6" StrokeThickness="2.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline x:Name="BracketBL" Stroke="#FFF472B6" StrokeThickness="2.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline x:Name="BracketBR" Stroke="#FFC084FC" StrokeThickness="2.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>

    <!-- Live-Tracking Dart Cursor + Action Chip -->
    <Canvas x:Name="DartGroup" IsHitTestVisible="False">
      <Polygon Canvas.Left="0" Canvas.Top="0" Points="0,0 7,22 12,13 22,9" Stroke="#FFF8FAFC" StrokeThickness="1.3" StrokeLineJoin="Round">
        <Polygon.Fill>
          <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
            <GradientStop Color="#FFC084FC" Offset="0"/>
            <GradientStop Color="#FFF472B6" Offset="1"/>
          </LinearGradientBrush>
        </Polygon.Fill>
        <Polygon.Effect>
          <DropShadowEffect Color="#F472B6" BlurRadius="14" ShadowDepth="0" Opacity="0.8"/>
        </Polygon.Effect>
      </Polygon>

      <Border x:Name="ActionChip" Canvas.Left="22" Canvas.Top="20" MaxWidth="300"
              CornerRadius="7" Background="#EE120B22" BorderBrush="#AAC084FC" BorderThickness="1.2" Padding="9,5,11,5">
        <Border.Effect>
          <DropShadowEffect Color="#000000" BlurRadius="12" ShadowDepth="2" Opacity="0.55"/>
        </Border.Effect>
        <StackPanel Orientation="Horizontal">
          <Rectangle Width="3" Height="14" Fill="#FFF472B6" RadiusX="1.5" RadiusY="1.5" Margin="0,0,7,0" VerticalAlignment="Center"/>
          <TextBlock x:Name="ChipStep" Text="01" Foreground="#FFC084FC" FontFamily="Consolas" FontWeight="Bold" FontSize="11.5" Margin="0,0,7,0" VerticalAlignment="Center"/>
          <TextBlock x:Name="ChipLabel" Text="Clicking..." Foreground="#FFF8FAFC" FontFamily="Segoe UI" FontSize="11.5" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
        </StackPanel>
      </Border>
    </Canvas>
  </Canvas>
</Window>
"@

$reader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($xaml))
$window = [System.Windows.Markup.XamlReader]::Load($reader)

$topPill   = $window.FindName("TopPill")
$pillStep  = $window.FindName("PillStep")
$pillState = $window.FindName("PillState")
$pillDur   = $window.FindName("PillDur")
$targetRect = $window.FindName("TargetRect")
$bTL = $window.FindName("BracketTL")
$bTR = $window.FindName("BracketTR")
$bBL = $window.FindName("BracketBL")
$bBR = $window.FindName("BracketBR")
$dartGroup = $window.FindName("DartGroup")
$actionChip = $window.FindName("ActionChip")
$chipStep  = $window.FindName("ChipStep")
$chipLabel = $window.FindName("ChipLabel")

# DPI scale factor so physical Win32 pixels align 1:1 with WPF DIPs
$script:dpiX = 1.0
$script:dpiY = 1.0

$window.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($window)
    $hwnd = $helper.Handle
    $GWL_EXSTYLE = -20
    $ex = [MeeraHudWin32]::GetWindowLong($hwnd, $GWL_EXSTYLE)
    # WS_EX_LAYERED (0x80000) | WS_EX_TRANSPARENT (0x20) | WS_EX_TOOLWINDOW (0x80) | WS_EX_NOACTIVATE (0x08000000)
    [MeeraHudWin32]::SetWindowLong($hwnd, $GWL_EXSTYLE, $ex -bor 0x80000 -bor 0x20 -bor 0x80 -bor 0x08000000) | Out-Null
    try {
        $src = [System.Windows.PresentationSource]::FromVisual($window)
        if ($src -and $src.CompositionTarget) {
            $script:dpiX = $src.CompositionTarget.TransformToDevice.M11
            $script:dpiY = $src.CompositionTarget.TransformToDevice.M22
        }
    } catch {}
})

# Initialize window at full virtual screen (off-screen/hidden until first 'show')
$window.Left = $screen.Left
$window.Top = $screen.Top
$window.Width = $screen.Width
$window.Height = $screen.Height

$script:hideAt = [DateTime]::MinValue
$script:isShowing = $false
$script:cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()

function Update-DartPosition {
    $pt = New-Object MeeraHudWin32+POINT
    [MeeraHudWin32]::GetCursorPos([ref]$pt) | Out-Null
    $px = ($pt.X - $screen.Left) / $script:dpiX
    $py = ($pt.Y - $screen.Top) / $script:dpiY
    [System.Windows.Controls.Canvas]::SetLeft($dartGroup, $px)
    [System.Windows.Controls.Canvas]::SetTop($dartGroup, $py)

    $swDip = $screen.Width / $script:dpiX
    $shDip = $screen.Height / $script:dpiY
    $chipLeft = if ($px + 315 -gt $swDip) { -280 } else { 22 }
    $chipTop = if ($py + 65 -gt $shDip) { -48 } else { 20 }
    [System.Windows.Controls.Canvas]::SetLeft($actionChip, $chipLeft)
    [System.Windows.Controls.Canvas]::SetTop($actionChip, $chipTop)
}

function Apply-HudCommand([string]$jsonLine) {
    try {
        $c = $jsonLine | ConvertFrom-Json
        if (-not $c) { return }
        if ($c.cmd -eq "quit") {
            $window.Close()
            return
        }
        if ($c.cmd -eq "hide") {
            $script:isShowing = $false
            $window.Hide()
            return
        }
        if ($c.cmd -eq "show") {
            $window.Left = $screen.Left / $script:dpiX
            $window.Top = $screen.Top / $script:dpiY
            $window.Width = $screen.Width / $script:dpiX
            $window.Height = $screen.Height / $script:dpiY

            $primLeftDip = ($prim.Left - $screen.Left) / $script:dpiX
            $primTopDip  = ($prim.Top - $screen.Top) / $script:dpiY
            $primWDip    = $prim.Width / $script:dpiX
            [System.Windows.Controls.Canvas]::SetLeft($topPill, $primLeftDip + ($primWDip - 360) / 2.0)
            [System.Windows.Controls.Canvas]::SetTop($topPill, $primTopDip + 16)

            $cx = [int]($c.cx)
            $cy = [int]($c.cy)
            $bx = [int]($c.bx)
            $by = [int]($c.by)
            $bw = [int]($c.bw)
            $bh = [int]($c.bh)

            if ($bw -gt 8 -and $bh -gt 8) {
                $rx = ($bx - $screen.Left) / $script:dpiX - 4
                $ry = ($by - $screen.Top) / $script:dpiY - 4
                $rw = ($bw / $script:dpiX) + 8
                $rh = ($bh / $script:dpiY) + 8
            } else {
                $rx = (($cx - $screen.Left) / $script:dpiX) - 26
                $ry = (($cy - $screen.Top) / $script:dpiY) - 18
                $rw = 52
                $rh = 36
            }
            $arm = [Math]::Max(8, [Math]::Min(18, [Math]::Min($rw, $rh) / 3.0))

            [System.Windows.Controls.Canvas]::SetLeft($targetRect, $rx)
            [System.Windows.Controls.Canvas]::SetTop($targetRect, $ry)
            $targetRect.Width = $rw
            $targetRect.Height = $rh

            $pc = New-Object System.Windows.Media.PointCollection
            $bTL.Points = [System.Windows.Media.PointCollection]::Parse("$rx,$($ry+$arm) $rx,$ry $($rx+$arm),$ry")
            $bTR.Points = [System.Windows.Media.PointCollection]::Parse("$($rx+$rw-$arm),$ry $($rx+$rw),$ry $($rx+$rw),$($ry+$arm)")
            $bBL.Points = [System.Windows.Media.PointCollection]::Parse("$rx,$($ry+$rh-$arm) $rx,$($ry+$rh) $($rx+$arm),$($ry+$rh)")
            $bBR.Points = [System.Windows.Media.PointCollection]::Parse("$($rx+$rw-$arm),$($ry+$rh) $($rx+$rw),$($ry+$rh) $($rx+$rw),$($ry+$rh-$arm)")

            $stepStr = if ($c.step) { [string]$c.step } else { "01" }
            $stateStr = if ($c.state) { [string]$c.state } else { "clicking" }
            $durStr = if ($c.dur) { [string]$c.dur } else { "..." }
            $lblStr = if ($c.label) { [string]$c.label } else { "Clicking..." }
            if ($lblStr.Length -gt 52) { $lblStr = $lblStr.Substring(0, 49) + "..." }

            $pillStep.Text = $stepStr
            $pillState.Text = $stateStr
            $pillDur.Text = $durStr
            $chipStep.Text = $stepStr
            $chipLabel.Text = $lblStr

            $linger = if ($c.linger) { [int]$c.linger } else { 1800 }
            $script:hideAt = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(400, [Math]::Min(6000, $linger)))
            Update-DartPosition

            if (-not $script:isShowing) {
                $script:isShowing = $true
                $window.Show()
            }
        }
    } catch {}
}

# Stdin reader thread (daemon mode)
[void][System.Threading.Tasks.Task]::Run([Action]{
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) {
            $script:cmdQueue.Enqueue('{"cmd":"quit"}')
            break
        }
        $trimmed = $line.Trim()
        if ($trimmed) { $script:cmdQueue.Enqueue($trimmed) }
    }
})

# 50 FPS UI timer: updates dart position smoothly during cursor flight & drains command queue
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(20)
$timer.Add_Tick({
    $item = $null
    while ($script:cmdQueue.TryDequeue([ref]$item)) {
        Apply-HudCommand $item
    }
    if ($script:isShowing) {
        if ([DateTime]::UtcNow -ge $script:hideAt) {
            $script:isShowing = $false
            $window.Hide()
        } else {
            Update-DartPosition
        }
    }
})
$timer.Start()

# Show briefly once then immediately hide so HWND & DPI transform are warm (<5ms next show!)
$window.Show()
$window.Hide()

Write-Output "HUD_READY"
[Console]::Out.Flush()

$app = New-Object System.Windows.Application
$app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
$null = $app.Run()
