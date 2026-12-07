param(
    [Parameter(Mandatory)] [string] $Installer
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The installer isolation check requires a disposable GitHub-hosted Windows runner.'
}

$installRoot = Join-Path $env:RUNNER_TEMP ('cai-isolation-' + [guid]::NewGuid())
$legacyId = 'link.eiot.ztools'
$legacyRun = '"C:\CAI-Isolation-Test\ZTools.exe"'
$legacyApproval = [byte[]](2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
$foreignAssociation = 'ZTools.IsolationFixture'

$registry = [Microsoft.Win32.Registry]::CurrentUser
$runKey = $registry.CreateSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
$approvalKey = $registry.CreateSubKey('Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run')
$zpxKey = $registry.CreateSubKey('Software\Classes\.zpx')
$fixturesWritten = $false

function Assert-ForeignRegistrations {
    if ($runKey.GetValue($legacyId) -ne $legacyRun) {
        throw 'The installer changed the ZTools startup command.'
    }
    if (($approvalKey.GetValue($legacyId) -join ',') -ne ($legacyApproval -join ',')) {
        throw 'The installer changed the ZTools startup approval.'
    }
    if ($zpxKey.GetValue('') -ne $foreignAssociation) {
        throw 'The installer changed an existing .zpx association.'
    }
}

try {
    if ($null -ne $runKey.GetValue($legacyId) -or
        $null -ne $approvalKey.GetValue($legacyId) -or
        $null -ne $zpxKey.GetValue('')) {
        throw 'The registry fixtures must start in an unused test profile.'
    }

    # Seed the registrations another app owns before running the real installer.
    $fixturesWritten = $true
    $runKey.SetValue($legacyId, $legacyRun)
    $approvalKey.SetValue($legacyId, $legacyApproval, 'Binary')
    $zpxKey.SetValue('', $foreignAssociation)

    $installStartedAt = Get-Date
    $setup = Start-Process -FilePath $Installer -ArgumentList "/S /currentuser /D=$installRoot" -Wait -PassThru
    $installed = Test-Path -LiteralPath (Join-Path $installRoot 'CAI.Tools.exe') -PathType Leaf
    if ($setup.ExitCode -ne 0 -or !$installed) {
        $createdRoot = Test-Path -LiteralPath $installRoot -PathType Container
        $wroteMarker = Test-Path -LiteralPath (Join-Path $installRoot 'resources\.ztools-nsis-installed') -PathType Leaf
        $installerName = [System.IO.Path]::GetFileName($Installer)
        Write-Host "Install root created=$createdRoot; executable installed=$installed; NSIS marker written=$wroteMarker."

        # Windows can write the crash event after Start-Process has returned.
        if ($setup.ExitCode -eq -1073741819) {
            $eventFilter = @{ LogName = 'Application'; Id = 1000, 1001; StartTime = $installStartedAt.AddSeconds(-1) }
            for ($attempt = 0; $attempt -lt 5; $attempt++) {
                $crashes = @(Get-WinEvent -FilterHashtable $eventFilter -ErrorAction SilentlyContinue |
                    Where-Object { $_.Message -like "*$installerName*" })
                if ($crashes.Count -gt 0) {
                    $crashes | Select-Object -First 2 | ForEach-Object { Write-Host $_.Message }
                    break
                }
                Start-Sleep -Seconds 1
            }
        }

        throw "CAI installation failed with exit code $($setup.ExitCode) (0x$('{0:X8}' -f $setup.ExitCode))."
    }
    Assert-ForeignRegistrations

    # NSIS names the uninstaller using its generated product filename.
    $uninstallers = @(Get-ChildItem -LiteralPath $installRoot -Filter 'Uninstall*.exe' -File)
    if ($uninstallers.Count -ne 1) {
        throw "Expected one CAI uninstaller in $installRoot, found $($uninstallers.Count)."
    }
    $remove = Start-Process -FilePath $uninstallers[0].FullName -ArgumentList '/S /currentuser' -Wait -PassThru
    if ($remove.ExitCode -ne 0 -or (Test-Path -LiteralPath (Join-Path $installRoot 'CAI.Tools.exe'))) {
        throw "CAI uninstall failed with exit code $($remove.ExitCode)."
    }
    Assert-ForeignRegistrations
    Write-Host 'CAI install and uninstall preserved the existing startup and .zpx registrations.'
} finally {
    if ($fixturesWritten) {
        $runKey.DeleteValue($legacyId, $false)
        $approvalKey.DeleteValue($legacyId, $false)
        $zpxKey.DeleteValue('', $false)
    }
    $zpxKey.Dispose()
    $approvalKey.Dispose()
    $runKey.Dispose()
}
