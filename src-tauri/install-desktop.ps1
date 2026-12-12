# Install the release binary and remove only VlogCut app copies from Cargo output.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $PSScriptRoot 'target'
$release = Join-Path $target 'release'
$source = Join-Path $release 'vlogcut-studio.exe'
$destination = Join-Path $root 'VlogCut Studio.exe'
$loader = Join-Path $release 'WebView2Loader.dll'

function Assert-VlogCutBuildPath([string]$Path) {
    $file = Get-Item -LiteralPath $Path -Force
    if (-not $file.FullName.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Unexpected path $Path"
    }
    $entry = $file
    while ($entry -and $entry.FullName -ne $PSScriptRoot) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link not supported $Path" }
        $entry = if ($entry -is [IO.DirectoryInfo]) { $entry.Parent } else { $entry.Directory }
    }
    if (-not $entry) { throw "Invalid build directory $Path" }
}

Assert-VlogCutBuildPath $source
if ((Get-Item -LiteralPath $source).Length -lt 1024) { throw 'Empty build output' }
if (Get-Process -Name 'VlogCut Studio' -ErrorAction SilentlyContinue) {
    throw 'Save your project and close VlogCut Studio before updating.'
}
if (Test-Path -LiteralPath $loader) {
    Assert-VlogCutBuildPath $loader
    $dll = Join-Path $root 'WebView2Loader.dll'
    if (-not (Test-Path -LiteralPath $dll) -or (Get-FileHash -LiteralPath $dll).Hash -ne (Get-FileHash -LiteralPath $loader).Hash) {
        Copy-Item -LiteralPath $loader -Destination $dll -Force
    }
}

$hash = (Get-FileHash -LiteralPath $source).Hash
if (-not (Test-Path -LiteralPath $destination) -or (Get-FileHash -LiteralPath $destination).Hash -ne $hash) {
    $staging = Join-Path $root ('.vlogcut-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Copy-Item -LiteralPath $source -Destination $staging
        if ((Get-FileHash -LiteralPath $staging).Hash -ne $hash) { throw 'Staging verification failed' }
        if (Test-Path -LiteralPath $destination) {
            if ((Get-Item -LiteralPath $destination).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected destination link' }
            [IO.File]::Replace($staging, $destination, [NullString]::Value)
        } else {
            [IO.File]::Move($staging, $destination)
        }
    } finally {
        if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Force }
    }
}
if ((Get-FileHash -LiteralPath $destination).Hash -ne $hash) { throw 'Installed file verification failed' }

$copies = @((Get-Item -LiteralPath $source))
$copies += @(Get-ChildItem -LiteralPath $target -File -Filter 'vlogcut-before-*.exe' |
    Where-Object { $_.Name -match '^vlogcut-before-[a-z0-9-]+-[a-f0-9]{8}\.exe$' })
$build = Join-Path $release 'build\vlogcut-studio'
if (Test-Path -LiteralPath $build) {
    foreach ($folder in Get-ChildItem -LiteralPath $build -Directory) {
        if ($folder.Name -notmatch '^[0-9a-f]{16}$') { continue }
        $copy = Join-Path $folder.FullName 'out\vlogcut_studio.exe'
        if (Test-Path -LiteralPath $copy -PathType Leaf) { $copies += Get-Item -LiteralPath $copy }
    }
}
foreach ($file in $copies) { Assert-VlogCutBuildPath $file.FullName }
foreach ($file in $copies) { Remove-Item -LiteralPath $file.FullName -Force }
Write-Output "Verified $destination SHA256 $hash. Removed $($copies.Count) app copies."
