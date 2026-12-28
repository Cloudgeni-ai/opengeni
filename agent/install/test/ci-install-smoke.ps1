# CI install-smoke (Windows): prove install.ps1 PARSES + VERIFIES + INSTALLS the
# freshly-built .exe against a locally-signed mock release. Used by agent-ci.yml on
# windows-latest. Requires minisign and rustc on PATH. The installer runs in the
# same PowerShell as this script (pwsh in CI; Windows PowerShell works too).
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$agentDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$powershell = (Get-Process -Id $PID).Path
$asset = 'opengeni-agent-x86_64-pc-windows-msvc.exe'
$built = Join-Path $agentDir 'target\release\opengeni-agent.exe'
if (-not (Test-Path $built)) { throw "built binary not found at $built" }

$work = Join-Path $env:TEMP ("og-smoke-" + [guid]::NewGuid())
$mock = Join-Path $work 'mock\agent\latest'
New-Item -ItemType Directory -Path $mock -Force | Out-Null
try {
  Copy-Item $built (Join-Path $mock $asset)

  # Throwaway key + sign + checksum.
  & minisign -G -W -p (Join-Path $work 'k.pub') -s (Join-Path $work 'k.key') | Out-Null
  & minisign -S -W -s (Join-Path $work 'k.key') -m (Join-Path $mock $asset) | Out-Null
  $hash = (Get-FileHash -Algorithm SHA256 (Join-Path $mock $asset)).Hash.ToLowerInvariant()
  "$hash  $asset" | Set-Content (Join-Path $mock "$asset.sha256")

  # A copy of install.ps1 with the throwaway pubkey pinned.
  $pub = (Get-Content (Join-Path $work 'k.pub'))[1]
  $script = Join-Path $work 'install.ps1'
  (Get-Content (Join-Path $agentDir 'install\install.ps1')) `
    -replace "^\`$OPENGENI_MINISIGN_PUBKEY = .*", "`$OPENGENI_MINISIGN_PUBKEY = '$pub'" |
    Set-Content $script

  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/mock"
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'bin'
  $env:OPENGENI_NO_SERVICE = '1'
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  if (-not (Test-Path (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.exe'))) {
    throw "install did not place the binary"
  }
  Write-Host "install-smoke OK: verified + installed $asset"

  # A pinned GitHub Release URL is already the asset directory. Exercise the
  # documented fallback shape so the installer cannot silently append the edge
  # /agent/v<version> path a second time.
  $releaseVersion = (& $built --version).Split()[-1]
  $direct = Join-Path $work "github\releases\download\agent-v$releaseVersion"
  New-Item -ItemType Directory -Path $direct -Force | Out-Null
  Copy-Item (Join-Path $mock $asset) $direct
  Copy-Item (Join-Path $mock "$asset.sha256") $direct
  Copy-Item (Join-Path $mock "$asset.minisig") $direct
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($direct -replace '\\','/')"
  $env:OPENGENI_AGENT_VERSION = $releaseVersion
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'direct-bin'
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  $directAgent = Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.exe'
  if (-not (Test-Path $directAgent) -or (& $directAgent --version) -ne (& $built --version)) {
    throw "direct GitHub Release fallback installed the wrong agent"
  }
  Remove-Item Env:OPENGENI_AGENT_VERSION -ErrorAction SilentlyContinue
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/mock"
  Write-Host "install-smoke OK: direct GitHub Release fallback verified + installed"

  # Compile a tiny executable that reports a future version, place it at the
  # shared install path, and prove a lagging deployment cannot replace it unless
  # the operator explicitly opts into a downgrade.
  $newerDir = Join-Path $work 'newer-bin'
  New-Item -ItemType Directory -Path $newerDir -Force | Out-Null
  $newerSource = Join-Path $work 'newer-agent.rs'
  'fn main() { println!("opengeni-agent 9.9.9"); }' | Set-Content $newerSource
  $newerExe = Join-Path $newerDir 'opengeni-agent.exe'
  & rustc $newerSource -o $newerExe
  if ($LASTEXITCODE -ne 0) { throw "could not compile newer-agent fixture" }

  $env:OPENGENI_INSTALL_DIR = $newerDir
  Remove-Item Env:OPENGENI_ALLOW_DOWNGRADE -ErrorAction SilentlyContinue
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  if ((& $newerExe --version) -ne 'opengeni-agent 9.9.9') {
    throw "lagging installer replaced a newer installed agent"
  }
  Write-Host "install-smoke OK: newer installed agent preserved"

  $env:OPENGENI_ALLOW_DOWNGRADE = '1'
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  if ((& $newerExe --version) -ne (& $built --version)) {
    throw "explicit downgrade override did not install the verified candidate"
  }
  Remove-Item Env:OPENGENI_ALLOW_DOWNGRADE -ErrorAction SilentlyContinue
  Write-Host "install-smoke OK: explicit downgrade override honored"

  # An agent this machine cannot start (here one exiting with
  # STATUS_DLL_NOT_FOUND, as a build needing a missing Visual C++ runtime does)
  # is refused before it replaces the installed agent (exit 8), and the reason
  # carries its exit code.
  $brokenSource = Join-Path $work 'broken-agent.rs'
  'fn main() { std::process::exit(-1073741515); }' | Set-Content $brokenSource
  $brokenExe = Join-Path $work 'broken-agent.exe'
  & rustc $brokenSource -o $brokenExe
  if ($LASTEXITCODE -ne 0) { throw "could not compile broken-agent fixture" }
  $brokenMock = Join-Path $work 'broken\agent\latest'
  New-Item -ItemType Directory -Path $brokenMock -Force | Out-Null
  Copy-Item $brokenExe (Join-Path $brokenMock $asset)
  & minisign -S -W -s (Join-Path $work 'k.key') -m (Join-Path $brokenMock $asset) | Out-Null
  $brokenHash = (Get-FileHash -Algorithm SHA256 (Join-Path $brokenMock $asset)).Hash.ToLowerInvariant()
  "$brokenHash  $asset" | Set-Content (Join-Path $brokenMock "$asset.sha256")
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/broken"
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'bin'
  $installed = Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.exe'
  $installedHash = (Get-FileHash -Algorithm SHA256 $installed).Hash
  $refusal = & $powershell -NoProfile -ExecutionPolicy Bypass -File $script | Out-String
  $rc = $LASTEXITCODE
  if ($rc -ne 8) { throw "an agent that cannot start was NOT refused (rc=$rc, expected 8): $refusal" }
  if ($refusal -notmatch '0xC0000135') { throw "the refusal does not name the exit code: $refusal" }
  if ((Get-FileHash -Algorithm SHA256 $installed).Hash -ne $installedHash) {
    throw "the refused agent replaced the installed one"
  }
  if (Test-Path (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.new.exe')) {
    throw "the refused agent was left staged in the install directory"
  }
  Write-Host "install-smoke OK: an agent that cannot start is refused (rc=8)"

  # An installed agent that cannot report its version is repaired by the
  # verified candidate instead of blocking it.
  Copy-Item $brokenExe $installed -Force
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/mock"
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  if ($LASTEXITCODE -ne 0 -or (& $installed --version) -ne (& $built --version)) {
    throw "an installed agent that cannot start was not repaired"
  }
  Write-Host "install-smoke OK: an installed agent that cannot start is repaired"

  # An upgrade whose browser helper cannot be downloaded changes nothing: the
  # installed agent is only replaced once everything the release needs is here.
  function Publish-Asset($dir, $name, $file) {
    $published = Join-Path $dir $name
    Copy-Item $file $published -Force
    & minisign -S -W -s (Join-Path $work 'k.key') -m $published | Out-Null
    $publishedHash = (Get-FileHash -Algorithm SHA256 $published).Hash.ToLowerInvariant()
    "$publishedHash  $name" | Set-Content "$published.sha256"
  }
  # Each named file in the install directory has the content of the given one, and
  # nothing is left staged.
  function Assert-Installed($expected) {
    foreach ($name in $expected.Keys) {
      $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $env:OPENGENI_INSTALL_DIR $name)).Hash
      if ($actual -ne (Get-FileHash -Algorithm SHA256 $expected[$name]).Hash) {
        throw "the install directory has the wrong $name"
      }
    }
    $staged = @(Get-ChildItem $env:OPENGENI_INSTALL_DIR | Where-Object { $_.Name -like '*.new*' })
    if ($staged.Count -ne 0) { throw "the install left $($staged.Name -join ', ') behind" }
  }
  $upgradeSource = Join-Path $work 'upgrade-agent.rs'
  'fn main() { println!("opengeni-agent 9.9.8"); }' | Set-Content $upgradeSource
  $upgradeExe = Join-Path $work 'upgrade-agent.exe'
  & rustc $upgradeSource -o $upgradeExe
  if ($LASTEXITCODE -ne 0) { throw "could not compile upgrade-agent fixture" }
  $helperSource = Join-Path $work 'helper.rs'
  'fn main() { std::thread::sleep(std::time::Duration::from_secs(600)); }' | Set-Content $helperSource
  $helperExe = Join-Path $work 'helper.exe'
  & rustc $helperSource -o $helperExe
  if ($LASTEXITCODE -ne 0) { throw "could not compile helper fixture" }

  $helperMock = Join-Path $work 'helpers\agent\latest'
  New-Item -ItemType Directory -Path $helperMock -Force | Out-Null
  Publish-Asset $helperMock $asset $upgradeExe
  $browserAsset = 'opengeni-browserd-x86_64-pc-windows-msvc.exe'
  $computerAsset = 'opengeni-computer-native-x86_64-pc-windows-msvc.exe'
  Publish-Asset $helperMock $browserAsset $upgradeExe
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/helpers"
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'helper-bin'
  New-Item -ItemType Directory -Path $env:OPENGENI_INSTALL_DIR -Force | Out-Null
  $installed = Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.exe'
  $installedHelper = Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-browserd.exe'
  Copy-Item $built $installed
  Copy-Item $helperExe $installedHelper
  $installedHash = (Get-FileHash -Algorithm SHA256 $installed).Hash
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  $rc = $LASTEXITCODE
  if ($rc -ne 3) { throw "a missing helper download was not reported (rc=$rc, expected 3)" }
  if ((Get-FileHash -Algorithm SHA256 $installed).Hash -ne $installedHash) {
    throw "a failed helper download left the installed agent replaced"
  }
  if (Test-Path (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.new.exe')) {
    throw "a failed helper download left the new agent staged in the install directory"
  }
  Write-Host "install-smoke OK: a failed helper download leaves the installed agent alone (rc=3)"

  # With every helper there, the upgrade goes through, also while the installed
  # helper is running, and again while that first helper still is.
  $runningHelper = Start-Process -FilePath $installedHelper -PassThru
  try {
    foreach ($helperBuild in @($upgradeExe, $built)) {
      Publish-Asset $helperMock $browserAsset $helperBuild
      Publish-Asset $helperMock $computerAsset $helperBuild
      & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
      $rc = $LASTEXITCODE
      if ($rc -ne 0) { throw "an upgrade over a running helper failed (rc=$rc)" }
      Assert-Installed @{
        'opengeni-agent.exe' = $upgradeExe
        'opengeni-browserd.exe' = $helperBuild
        'opengeni-computer-native.exe' = $helperBuild
      }
    }
  } finally {
    Stop-Process -InputObject $runningHelper -Force -ErrorAction SilentlyContinue
  }
  Write-Host "install-smoke OK: agent and helpers upgraded over a running helper"

  # When the new agent does not start in the background, the previous agent comes
  # back together with its helpers (exit 8).
  $agentSource = Join-Path $work 'background-agent.rs'
  @'
fn main() {
    let start_code: i32 = env!("START_CODE").parse().unwrap();
    match std::env::args().nth(1).as_deref() {
        Some("--version") => println!("opengeni-agent {}", env!("AGENT_VERSION")),
        Some("status") => println!("opengeni-agent background task: running"),
        Some("start") => std::process::exit(start_code),
        _ => {}
    }
}
'@ | Set-Content $agentSource
  $workingExe = Join-Path $work 'working-agent.exe'
  $failingExe = Join-Path $work 'failing-agent.exe'
  foreach ($fixture in @(@($workingExe, '9.9.8', '0'), @($failingExe, '9.9.9', '1'))) {
    $env:AGENT_VERSION = $fixture[1]
    $env:START_CODE = $fixture[2]
    & rustc $agentSource -o $fixture[0]
    if ($LASTEXITCODE -ne 0) { throw "could not compile background-agent fixture" }
  }
  Publish-Asset $helperMock $asset $failingExe
  Publish-Asset $helperMock $browserAsset $upgradeExe
  Publish-Asset $helperMock $computerAsset $upgradeExe
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'restore-bin'
  New-Item -ItemType Directory -Path $env:OPENGENI_INSTALL_DIR -Force | Out-Null
  Copy-Item $workingExe (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-agent.exe')
  Copy-Item $built (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-browserd.exe')
  Copy-Item $built (Join-Path $env:OPENGENI_INSTALL_DIR 'opengeni-computer-native.exe')
  Remove-Item Env:OPENGENI_NO_SERVICE
  $env:OPENGENI_WORKSPACE_ID = 'smoke'
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  $rc = $LASTEXITCODE
  Remove-Item Env:OPENGENI_WORKSPACE_ID
  $env:OPENGENI_NO_SERVICE = '1'
  if ($rc -ne 8) { throw "an agent that does not start in the background was not reported (rc=$rc, expected 8)" }
  Assert-Installed @{
    'opengeni-agent.exe' = $workingExe
    'opengeni-browserd.exe' = $built
    'opengeni-computer-native.exe' = $built
  }
  $env:OPENGENI_INSTALL_BASE_URL = "file://$($work -replace '\\','/')/mock"
  Write-Host "install-smoke OK: the previous agent and its helpers come back together (rc=8)"

  # A tampered artifact MUST be rejected (exit 5).
  Add-Content (Join-Path $mock $asset) 'TAMPER'
  $hash2 = (Get-FileHash -Algorithm SHA256 (Join-Path $mock $asset)).Hash.ToLowerInvariant()
  "$hash2  $asset" | Set-Content (Join-Path $mock "$asset.sha256")
  $env:OPENGENI_INSTALL_DIR = Join-Path $work 'bin2'
  & $powershell -NoProfile -ExecutionPolicy Bypass -File $script
  if ($LASTEXITCODE -ne 5) { throw "tampered artifact NOT rejected (rc=$LASTEXITCODE, expected 5)" }
  Write-Host "install-smoke OK: tampered artifact rejected (rc=5)"
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
