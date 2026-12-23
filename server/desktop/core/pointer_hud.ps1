param(
    [int]$Cx = 0,
    [int]$Cy = 0,
    [int]$Bx = 0,
    [int]$By = 0,
    [int]$Bw = 0,
    [int]$Bh = 0,
    [string]$Label = "Clicking...",
    [string]$Step = "01",
    [string]$Duration = "0.4s",
    [int]$LingerMs = 1700
)

# MEERA Click Overlay HUD — Electric Violet (#a855f7) + Rose (#f472b6) theme
# Click-through, always-on-top, never steals focus (WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE).
$ErrorActionPreference = "SilentlyContinue"

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MeeraHudWin32 {
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@ -ErrorAction SilentlyContinue

[MeeraHudWin32]::SetProcessDPIAware() | Out-Null

$screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
$safeLabel = if ($Label.Length -gt 54) { $Label.Substring(0, 51) + "..." } else { $Label }
$safeLabelXml = [System.Security.SecurityElement]::Escape($safeLabel)
$safeStepXml = [System.Security.SecurityElement]::Escape($Step)
$safeDurXml = [System.Security.SecurityElement]::Escape($Duration)

$sx = $screen.Left
$sy = $screen.Top
$sw = $screen.Width
$sh = $screen.Height

# Determine target bracket rectangle in overlay coords (fallback to a crisp reticle around Cx,Cy)
if ($Bw -gt 8 -and $Bh -gt 8) {
    $rx = $Bx - $sx - 4
    $ry = $By - $sy - 4
    $rw = $Bw + 8
    $rh = $Bh + 8
} else {
    $rx = $Cx - $sx - 28
    $ry = $Cy - $sy - 20
    $rw = 56
    $rh = 40
}

$px = $Cx - $sx
$py = $Cy - $sy
$arm = [Math]::Max(8, [Math]::Min(18, [Math]::Min($rw, $rh) / 3))

# Top pill centered on primary monitor
$prim = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$pillW = 340
$pillLeft = ($prim.Left - $sx) + ($prim.Width - $pillW) / 2
$pillTop = ($prim.Top - $sy) + 18

# Label chip right next to target dart (clamped so it never clips off screen)
$chipLeft = $px + 22
$chipTop = $py + 22
if ($chipLeft + 270 -gt $sw) { $chipLeft = [Math]::Max(12, $px - 282) }
if ($chipTop + 42 -gt $sh) { $chipTop = [Math]::Max(12, $py - 54) }

# Four corner brackets (top-left, top-right, bottom-left, bottom-right)
$pTL = "$rx,$($ry+$arm) $rx,$ry $($rx+$arm),$ry"
$pTR = "$($rx+$rw-$arm),$ry $($rx+$rw),$ry $($rx+$rw),$($ry+$arm)"
$pBL = "$rx,$($ry+$rh-$arm) $rx,$($ry+$rh) $($rx+$arm),$($ry+$rh)"
$pBR = "$($rx+$rw-$arm),$($ry+$rh) $($rx+$rw),$($ry+$rh) $($rx+$rw),$($ry+$rh-$arm)"

# Dart cursor polygon pointing straight at ($px, $py)
$dPts = "$px,$py $($px+7),$($py+22) $($px+12),$($py+13) $($px+22),$($py+9)"

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" Focusable="False"
        Left="$sx" Top="$sy" Width="$sw" Height="$sh">
  <Canvas IsHitTestVisible="False">
    <!-- Top Floating Status Pill (Electric Violet + Rose) -->
    <Border Canvas.Left="$pillLeft" Canvas.Top="$pillTop" Width="$pillW" Height="42"
            CornerRadius="21" Background="#E6100A1E" BorderBrush="#FFA855F7" BorderThickness="1.5">
      <Border.Effect>
        <DropShadowEffect Color="#A855F7" BlurRadius="18" ShadowDepth="0" Opacity="0.55"/>
      </Border.Effect>
      <Grid Margin="14,0,14,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <!-- Crosshair icon -->
        <Grid Grid.Column="0" Width="20" Height="20" VerticalAlignment="Center" Margin="0,0,8,0">
          <Ellipse Stroke="#FFC084FC" StrokeThickness="2" Width="18" Height="18"/>
          <Ellipse Fill="#FFF472B6" Width="6" Height="6"/>
        </Grid>
        <TextBlock Grid.Column="1" Text="MEERA" Foreground="#FFF8FAFC" FontFamily="Segoe UI" FontWeight="Bold"
                   FontSize="12" VerticalAlignment="Center" Margin="0,0,10,0"/>
        <Border Grid.Column="2" BorderBrush="#44C084FC" BorderThickness="1,0,0,0" Padding="10,0,0,0" VerticalAlignment="Center">
          <StackPanel Orientation="Horizontal">
            <TextBlock Text="$safeStepXml" Foreground="#FFF472B6" FontFamily="Consolas" FontWeight="Bold" FontSize="12" Margin="0,0,7,0"/>
            <TextBlock Text="active" Foreground="#FFE2E8F0" FontFamily="Segoe UI" FontSize="12"/>
          </StackPanel>
        </Border>
        <TextBlock Grid.Column="3" Text="$safeDurXml" Foreground="#FFC084FC" FontFamily="Consolas" FontSize="11" VerticalAlignment="Center"/>
      </Grid>
    </Border>

    <!-- Soft target highlight box -->
    <Rectangle Canvas.Left="$rx" Canvas.Top="$ry" Width="$rw" Height="$rh"
               RadiusX="6" RadiusY="6" Fill="#1CA855F7"/>

    <!-- Violet/Rose Corner Brackets -->
    <Polyline Points="$pTL" Stroke="#FFC084FC" StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline Points="$pTR" Stroke="#FFF472B6" StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline Points="$pBL" Stroke="#FFF472B6" StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
    <Polyline Points="$pBR" Stroke="#FFC084FC" StrokeThickness="2.2" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>

    <!-- Dart Cursor Pointer -->
    <Polygon Points="$dPts" Stroke="#FFF8FAFC" StrokeThickness="1.2" StrokeLineJoin="Round">
      <Polygon.Fill>
        <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
          <GradientStop Color="#FFC084FC" Offset="0"/>
          <GradientStop Color="#FFF472B6" Offset="1"/>
        </LinearGradientBrush>
      </Polygon.Fill>
      <Polygon.Effect>
        <DropShadowEffect Color="#F472B6" BlurRadius="14" ShadowDepth="0" Opacity="0.75"/>
      </Polygon.Effect>
    </Polygon>

    <!-- Action Label Chip -->
    <Border Canvas.Left="$chipLeft" Canvas.Top="$chipTop" MaxWidth="290"
            CornerRadius="7" Background="#EB120B22" BorderBrush="#99C084FC" BorderThickness="1.2" Padding="9,5,11,5">
      <Border.Effect>
        <DropShadowEffect Color="#000000" BlurRadius="12" ShadowDepth="2" Opacity="0.55"/>
      </Border.Effect>
      <StackPanel Orientation="Horizontal">
        <Rectangle Width="3" Height="14" Fill="#FFF472B6" RadiusX="1.5" RadiusY="1.5" Margin="0,0,7,0" VerticalAlignment="Center"/>
        <TextBlock Text="$safeStepXml" Foreground="#FFC084FC" FontFamily="Consolas" FontWeight="Bold" FontSize="11.5" Margin="0,0,7,0" VerticalAlignment="Center"/>
        <TextBlock Text="$safeLabelXml" Foreground="#FFF8FAFC" FontFamily="Segoe UI" FontSize="11.5" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
      </StackPanel>
    </Border>
  </Canvas>
</Window>
"@

$reader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($xaml))
$window = [System.Windows.Markup.XamlReader]::Load($reader)

$window.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($window)
    $hwnd = $helper.Handle
    $GWL_EXSTYLE = -20
    $ex = [MeeraHudWin32]::GetWindowLong($hwnd, $GWL_EXSTYLE)
    # WS_EX_LAYERED (0x80000) | WS_EX_TRANSPARENT (0x20) | WS_EX_TOOLWINDOW (0x80) | WS_EX_NOACTIVATE (0x08000000)
    [MeeraHudWin32]::SetWindowLong($hwnd, $GWL_EXSTYLE, $ex -bor 0x80000 -bor 0x20 -bor 0x80 -bor 0x08000000) | Out-Null
})

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds([Math]::Max(400, [Math]::Min(5000, $LingerMs)))
$timer.Add_Tick({
    $timer.Stop()
    $window.Close()
})
$timer.Start()

$null = $window.ShowDialog()
