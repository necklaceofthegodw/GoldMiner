<#
.SYNOPSIS
  Prepares the "publish" folder (and a zip of it) - a ready-to-run package of the Gold Miner game
  for Windows and Linux. Only the built app is published, not the repository.

.DESCRIPTION
  1. Builds the app here (npm run build) - the target computer never builds anything.
  2. Copies only what the server needs at runtime: dist\, server.mjs, the server files from api\,
     start.bat / start.sh, docs and a minimal package.json. No node_modules and no npm install:
     the server uses only Node.js itself. Vite, React tooling and ESLint are NOT in the package.
  3. -Target all|win: adds the portable Node.js for Windows - only node.exe (+ its LICENSE),
     without npm/npx/corepack - so nothing has to be installed on Windows laptops.
     -Target app: the game only (well under 1 MB) - for updates, Linux and computers that
     already have Node.js 20+ (installed, or node\node.exe kept from an earlier package).
  4. Starts the packaged server once as a smoke test and creates GoldMiner-publish-<Target>.zip.

  Copy the folder or the zip to the target computer:
    Windows:  start.bat
    Linux:    sh start.sh      (or: node server.mjs ...; systemd: see README)

.PARAMETER Target
  all   (default) Windows + Linux: portable node.exe for Windows included, start.sh for Linux.
  win   same content as "all" (portable node.exe included).
  app   the game only, no Node.js - for updates and Linux; needs Node.js 20+ on the target
        (on Windows: an installed Node.js or node\node.exe left from an earlier package).
  linux same as "app".
#>
param(
  [ValidateSet("all", "win", "app", "linux")]
  [string]$Target = "all",
  [int]$NodeMajor = 26,
  [string]$Arch = "win-x64",
  [string]$OutDir = "publish",
  [switch]$NoZip
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # speeds up Invoke-WebRequest in PS 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $Root
$Publish = Join-Path $Root $OutDir
if ($Target -eq "linux") { $Target = "app" }
$WithNode = $Target -ne "app"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }

function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$WorkDir = $Root) {
  Push-Location $WorkDir
  try {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Command '$Exe $($Arguments -join ' ')' exited with code $LASTEXITCODE." }
  } finally { Pop-Location }
}

# Safety check: the publish folder must be inside the repository and must not be the repository itself.
$PublishFull = [IO.Path]::GetFullPath($Publish).TrimEnd('\')
if ($PublishFull -eq $Root.TrimEnd('\') -or -not $PublishFull.StartsWith($Root.TrimEnd('\') + '\')) {
  throw "Unsafe OutDir path: $PublishFull"
}

# --- 1. Build (here, never on the target) -----------------------------------------
Write-Step "Building the app"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw "Node.js/npm is required on this computer to prepare the package."
}
if (-not (Test-Path (Join-Path $Root "node_modules\vite"))) {
  Invoke-Native "npm" @("ci", "--no-audit", "--no-fund")
}
Invoke-Native "npm" @("run", "build")
$BasePath = (Get-Content (Join-Path $Root "dist\.base-path") -Raw).Trim()

# --- 2. Portable Node.js for Windows (Target all/win) ------------------------------
if ($WithNode) {
  Write-Step "Downloading Node.js v$NodeMajor ($Arch)"
  $DistUrl = "https://nodejs.org/dist/latest-v$NodeMajor.x"
  $CacheDir = Join-Path $Root ".cache\node"
  New-Item -ItemType Directory -Force $CacheDir | Out-Null

  $ShaText = (Invoke-WebRequest -UseBasicParsing "$DistUrl/SHASUMS256.txt").Content
  if ($ShaText -is [byte[]]) { $ShaText = [Text.Encoding]::ASCII.GetString($ShaText) }
  $Pattern = "^([0-9a-f]{64})\s+(node-v$NodeMajor\.\d+\.\d+-$([regex]::Escape($Arch))\.zip)$"
  $Match = $ShaText -split "`r?`n" | ForEach-Object { [regex]::Match($_.Trim(), $Pattern) } |
    Where-Object { $_.Success } | Select-Object -First 1
  if (-not $Match) { throw "No $Arch archive found in $DistUrl/SHASUMS256.txt" }
  $ExpectedHash = $Match.Groups[1].Value
  $ZipName = $Match.Groups[2].Value
  $NodeZipPath = Join-Path $CacheDir $ZipName

  function Test-ZipHash { (Test-Path $NodeZipPath) -and ((Get-FileHash $NodeZipPath -Algorithm SHA256).Hash -ieq $ExpectedHash) }

  if (Test-ZipHash) {
    Write-Host "Using previously downloaded $ZipName"
  } else {
    Write-Host "Downloading $DistUrl/$ZipName"
    Invoke-WebRequest -UseBasicParsing "$DistUrl/$ZipName" -OutFile $NodeZipPath
    if (-not (Test-ZipHash)) {
      Remove-Item $NodeZipPath -Force -ErrorAction SilentlyContinue
      throw "SHA256 mismatch for downloaded $ZipName."
    }
  }
}

# --- 3. Clean the publish folder (keeping logs and .env) ----------------------------
Write-Step "Preparing the $OutDir folder"
# logs and .env are always kept; node\ is kept for -Target app, so an update in place keeps its Node.js.
$Keep = @("logs", ".env")
if (-not $WithNode) { $Keep += "node" }
$Backup = Join-Path ([IO.Path]::GetTempPath()) ("goldminer-keep-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force $Backup | Out-Null
foreach ($Name in $Keep) {
  $Path = Join-Path $Publish $Name
  if (Test-Path $Path) {
    Write-Host "Keeping existing $OutDir\$Name" -ForegroundColor Yellow
    Move-Item $Path (Join-Path $Backup $Name)
  }
}
if (Test-Path $Publish) { Remove-Item $Publish -Recurse -Force }
New-Item -ItemType Directory -Force $Publish | Out-Null
foreach ($Name in $Keep) {
  $Path = Join-Path $Backup $Name
  if (Test-Path $Path) { Move-Item $Path (Join-Path $Publish $Name) }
}
Remove-Item $Backup -Recurse -Force

# --- 4. Copy only the runtime files --------------------------------------------------
Write-Step "Copying the built app and server files"
$Items = @(
  "dist",
  "server.mjs",
  "api\_basePath.js",
  "api\_routes.js",
  "api\_productionServer.js",
  "api\arm.js",
  "api\launch.js",
  "src\game\portalLaunch.js",
  "start.bat",
  "start.sh",
  "portal_launch_test.html",
  "README.md",
  ".env.example"
)
foreach ($Item in $Items) {
  $Source = Join-Path $Root $Item
  if (-not (Test-Path $Source)) { throw "Missing required file: $Item" }
  $TargetPath = Join-Path $Publish $Item
  New-Item -ItemType Directory -Force (Split-Path $TargetPath -Parent) | Out-Null
  Copy-Item $Source $TargetPath -Recurse -Force
}
# start.sh must have LF line endings on Linux, whatever Git did on checkout.
$StartSh = Join-Path $Publish "start.sh"
$ShText = [IO.File]::ReadAllText($StartSh) -replace "`r`n", "`n"
[IO.File]::WriteAllText($StartSh, $ShText, (New-Object Text.UTF8Encoding($false)))

# Minimal package.json: only "type": "module" matters (api\*.js are ES modules). No dependencies.
$RuntimePackage = [ordered]@{
  name = "goldminer-server"
  private = $true
  type = "module"
  description = "Gold Miner - built game and server on plain Node.js. Start: start.bat / start.sh / node server.mjs"
  scripts = [ordered]@{ start = "node server.mjs" }
  engines = [ordered]@{ node = ">=20" }
}
$PackageJson = ($RuntimePackage | ConvertTo-Json -Depth 5) -replace "`r`n", "`n"
[IO.File]::WriteAllText((Join-Path $Publish "package.json"), $PackageJson + "`n", (New-Object Text.UTF8Encoding($false)))

# --- 5. Portable Node.js: only node.exe and its license (npm/npx/corepack are not needed) ---
if ($WithNode) {
  Write-Step "Extracting node.exe to $OutDir\node"
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $NodeDir = Join-Path $Publish "node"
  New-Item -ItemType Directory -Force $NodeDir | Out-Null
  $NodeArchive = [IO.Compression.ZipFile]::OpenRead($NodeZipPath)
  try {
    foreach ($Wanted in @("node.exe", "LICENSE")) {
      $Entry = $NodeArchive.Entries | Where-Object { $_.FullName -match "^[^/]+/$([regex]::Escape($Wanted))$" } | Select-Object -First 1
      if (-not $Entry) { throw "$Wanted not found in $ZipName" }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($Entry, (Join-Path $NodeDir $Wanted), $true)
    }
  } finally { $NodeArchive.Dispose() }
}

# --- 6. Smoke test: start the packaged server and fetch the game page -----------------
Write-Step "Starting the packaged server once (smoke test)"
$NodeExe = Join-Path $Publish "node\node.exe"
if (-not (Test-Path $NodeExe)) { $NodeExe = (Get-Command node).Source }   # -Target app: Node.js of this computer
$NodeVersion = & $NodeExe -v
$Listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
$Listener.Start(); $Port = $Listener.LocalEndpoint.Port; $Listener.Stop()
$OutLog = Join-Path ([IO.Path]::GetTempPath()) ("goldminer-smoke-" + [guid]::NewGuid() + ".log")
$ErrLog = "$OutLog.err"
$Process = Start-Process -FilePath $NodeExe -ArgumentList @("`"$(Join-Path $Publish 'server.mjs')`"", "--port", "$Port", "--host", "127.0.0.1") `
  -WorkingDirectory $Publish -PassThru -NoNewWindow -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog
try {
  $Ok = $false
  for ($Attempt = 0; $Attempt -lt 40 -and -not $Ok; $Attempt++) {
    Start-Sleep -Milliseconds 250
    if ($Process.HasExited) { break }
    try {
      $Response = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/" -TimeoutSec 2
      $Ok = $Response.StatusCode -eq 200 -and $Response.Content -match "<div id=`"root`">"
    } catch { }
  }
  if (-not $Ok) {
    $Output = ((Get-Content $OutLog -ErrorAction SilentlyContinue) + (Get-Content $ErrLog -ErrorAction SilentlyContinue)) -join "`n"
    throw "The packaged server did not serve the game.`n$Output"
  }
  Write-Host "Packaged server OK (Node.js $NodeVersion, no Vite)." -ForegroundColor Green
} finally {
  if (-not $Process.HasExited) { Stop-Process -Id $Process.Id -Force }
  Remove-Item $OutLog, $ErrLog -Force -ErrorAction SilentlyContinue
}

# --- 7. Zip (forward slashes, so it also unpacks correctly on Linux) -----------------
$ZipPath = Join-Path $Root "GoldMiner-publish-$Target.zip"
if (-not $NoZip) {
  Write-Step "Creating $(Split-Path $ZipPath -Leaf)"
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
  $Zip = [IO.Compression.ZipFile]::Open($ZipPath, [IO.Compression.ZipArchiveMode]::Create)
  try {
    $PrefixLength = $PublishFull.Length + 1
    Get-ChildItem $Publish -Recurse -File -Force | ForEach-Object {
      $Relative = $_.FullName.Substring($PrefixLength).Replace('\', '/')
      if ($Relative -eq ".env" -or $Relative -like "logs/*") { return }   # private data stays local
      if (-not $WithNode -and $Relative -like "node/*") { return }        # -Target app: game only
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($Zip, $_.FullName, "GoldMiner/$Relative", [IO.Compression.CompressionLevel]::Optimal)
    }
  } finally { $Zip.Dispose() }
}

# --- 8. Summary -----------------------------------------------------------------
$SizeMb = [math]::Round(((Get-ChildItem $Publish -Recurse -File -Force | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host ""
Write-Host "Done: $PublishFull ($SizeMb MB, target: $Target)" -ForegroundColor Green
if (-not $NoZip) {
  $ZipMb = [math]::Round((Get-Item $ZipPath).Length / 1MB, 1)
  Write-Host "Zip:  $ZipPath ($ZipMb MB) - contains the GoldMiner folder, without .env and logs."
}
Write-Host "Built for URL prefix (BASE_PATH): $BasePath  ->  http://localhost:4173$BasePath"
Write-Host "  (another BASE_PATH in .env on the target is adapted at startup - no rebuild needed)"
if ($WithNode) { Write-Host "Windows: run start.bat (portable node.exe included)." } else { Write-Host "Windows: run start.bat (needs Node.js 20+ installed, or node\node.exe from an earlier package)." }
Write-Host "Linux:   sh start.sh (needs Node.js 20+), or systemd: node server.mjs --port 4173 --host 127.0.0.1"
Write-Host "The .env file is not part of the package - create it from .env.example and set ARM_API_KEY."
