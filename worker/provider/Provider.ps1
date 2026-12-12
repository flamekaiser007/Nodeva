param([switch]$SmokeTest)

$ErrorActionPreference = 'Stop'
$Distro = 'NODEVA-Provider'
$PlatformUrl = 'https://nodeva-frontend.onrender.com/discover?view=share'
$State = Join-Path $env:LOCALAPPDATA 'NODEVA-Provider'
$Wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'

function Invoke-Wsl {
    & $script:Wsl @args
    if ($LASTEXITCODE -ne 0) { throw "WSL command failed (exit $LASTEXITCODE). Review the output above." }
}

function Test-Distro {
    $names = & $script:Wsl --list --quiet
    return [bool]($names | Where-Object { ($_ -replace [char]0, '').Trim() -eq $script:Distro })
}

function Assert-Isolation {
    Invoke-Wsl --distribution $Distro --user root --cd / --exec /bin/bash -c 'if findmnt -rn -t drvfs >/dev/null || findmnt -rn -t 9p -o OPTIONS | grep -q aname=drvfs; then exit 1; fi; test ! -e /proc/sys/fs/binfmt_misc/WSLInterop'
}

function Invoke-Guest {
    Invoke-Wsl --distribution $Distro --user nodeva --cd / --exec /bin/bash /usr/local/lib/nodeva/guest.sh @args
}

function Copy-ToGuest {
    param([string]$Source, [string]$Target)
    # Transfer bytes through stdin without mounting Windows volumes. Use
    # base64 because Windows PowerShell pipelines are text-based.
    if ($Source.EndsWith('.sh', [StringComparison]::OrdinalIgnoreCase)) {
        $bytes = [Text.Encoding]::UTF8.GetBytes(([IO.File]::ReadAllText($Source) -replace "`r`n", "`n"))
    } else {
        $bytes = [IO.File]::ReadAllBytes($Source)
    }
    [Convert]::ToBase64String($bytes, [Base64FormattingOptions]::InsertLineBreaks) |
        & $Wsl --distribution $Distro --user root --cd / --exec /bin/bash -c ('base64 -di > ' + $Target)
    if ($LASTEXITCODE -ne 0) { throw 'Could not copy the provider files into WSL.' }
}

function Initialize-Provider {
    & $Wsl --version | Out-Null
    if ($LASTEXITCODE -ne 0) {
        if ($SmokeTest) { throw 'This test host needs WSL 2 enabled.' }
        Write-Host 'NODEVA needs Windows Subsystem for Linux (WSL 2).'
        $answer = Read-Host 'Enable WSL 2 now? Windows may need to restart [y/N]'
        if ($answer -notmatch '^y$') { return }
        Start-Process -Verb RunAs -FilePath $Wsl -ArgumentList '--install','--no-distribution' -Wait
        Write-Host 'Reopen NODEVA Provider after Windows finishes enabling WSL 2.'
        return
    }
    New-Item -Path $State -ItemType Directory -Force | Out-Null
    $marker = Join-Path $State 'managed-distro'
    if ((Test-Distro) -and -not (Test-Path $marker)) {
        throw 'A WSL distribution named NODEVA-Provider already exists outside this setup.'
    }
    if (-not (Test-Distro)) {
        $file = 'ubuntu-noble-wsl-amd64-24.04lts.rootfs.tar.gz'
        $image = Join-Path $State $file
        if (-not (Test-Path $image)) {
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -UseBasicParsing -Uri "https://cloud-images.ubuntu.com/wsl/releases/noble/current/$file" -OutFile "$image.partial"
            if ((Get-FileHash "$image.partial" -Algorithm SHA256).Hash -ne '2a790896740b14d637dbdc583cce1ba081ac53b9e9cdb46dc09a2f73abbd9934') {
                Remove-Item "$image.partial"
                throw 'The Ubuntu download failed its checksum verification.'
            }
            Move-Item "$image.partial" $image
        }
        if ((Get-FileHash $image -Algorithm SHA256).Hash -ne '2a790896740b14d637dbdc583cce1ba081ac53b9e9cdb46dc09a2f73abbd9934') {
            throw 'The cached Ubuntu image failed its checksum verification.'
        }
        Invoke-Wsl --import $Distro (Join-Path $State 'runtime') $image --version 2
        New-Item -Path $marker -ItemType File -Force | Out-Null
    }
    $active = & $Wsl --distribution $Distro --user root --cd / --exec /usr/bin/systemctl is-active nodeva-worker
    if ($LASTEXITCODE -eq 0 -and (($active -join '') -replace [char]0, '').Trim() -eq 'active') {
        throw 'Stop sharing before updating the runtime.'
    }

    Invoke-Wsl --distribution $Distro --user root --cd / --exec /usr/bin/install -d -m 0755 /usr/local/lib/nodeva
    Copy-ToGuest (Join-Path $PSScriptRoot 'windows-bootstrap.sh') /usr/local/lib/nodeva/bootstrap.sh
    Invoke-Wsl --distribution $Distro --user root --cd / --exec /bin/bash /usr/local/lib/nodeva/bootstrap.sh configure
    Invoke-Wsl --terminate $Distro
    Assert-Isolation
    Invoke-Wsl --distribution $Distro --user root --cd / --exec /bin/bash /usr/local/lib/nodeva/bootstrap.sh provision
    Copy-ToGuest (Join-Path $PSScriptRoot 'guest.sh') /usr/local/lib/nodeva/guest.sh
    Copy-ToGuest (Join-Path $PSScriptRoot 'worker.whl.zip') /home/nodeva/.nodeva/worker.whl.zip
    Invoke-Wsl --distribution $Distro --user root --cd / --exec /usr/bin/chown nodeva:nodeva /home/nodeva/.nodeva/worker.whl.zip
    Invoke-Guest install
    $identity = Invoke-Guest identity | Select-Object -Last 1
    $info = $identity | ConvertFrom-Json
    if ($info.public_key_hex -notmatch '^[0-9a-f]{64}$' -or $info.cpu_cores -lt 1 -or $info.ram_gb -le 0) {
        throw 'The worker did not report a valid public identity and CPU capacity.'
    }
    if ($SmokeTest) { return }
    Set-Clipboard -Value $identity
    Write-Host 'Public identity copied. Paste it into Share Compute, then enroll the machine.'
    Start-Process $PlatformUrl
}

if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or ($env:PROCESSOR_ARCHITEW6432 -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64')) {
    throw 'This preview requires Windows on a 64-bit Intel or AMD computer.'
}
if ($SmokeTest) {
    if (Test-Distro) { throw 'Use a clean test host for the WSL runtime smoke test.' }
    try {
        Initialize-Provider
        Invoke-Guest smoke
    } finally {
        if ((Test-Path (Join-Path $State 'managed-distro')) -and (Test-Distro)) {
            Invoke-Wsl --terminate $Distro
        }
    }
    return
}
while ($true) {
    Write-Host "`nNODEVA Provider`n1. Set up and copy public identity`n2. Start sharing`n3. Check status`n4. Stop sharing`n5. Exit"
    try {
        switch (Read-Host 'Choose an option') {
            '1' { Initialize-Provider }
            '2' {
                if (-not (Test-Path (Join-Path $State 'managed-distro'))) { throw 'Set up the runtime first.' }
                $node = Read-Host 'Node ID'
                $price = Read-Host 'Price in paise/hour'
                if ($node -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' -or $price -notmatch '^[1-9][0-9]{0,9}$' -or [long]$price -gt [int]::MaxValue) {
                    throw 'Enter the Node ID and positive hourly price in paise from My Machines.'
                }
                Assert-Isolation
                Invoke-Guest start $node $price
                # Systemd services alone do not keep a WSL distribution alive.
                Start-Process -WindowStyle Hidden -FilePath $Wsl -ArgumentList '--distribution',$Distro,'--user','nodeva','--cd','/','--exec','/bin/sleep','infinity'
                Write-Host 'Worker launched. Check My Machines for its connection and readiness.'
            }
            '3' {
                $running = & $Wsl --list --running --quiet
                if ($running | Where-Object { ($_ -replace [char]0, '').Trim() -eq $Distro }) { Invoke-Guest status }
                else { Write-Host 'Runtime stopped.' }
            }
            '4' {
                if (-not (Test-Path (Join-Path $State 'managed-distro'))) { throw 'The managed runtime has not been set up.' }
                if ((Read-Host 'Stop sharing and end any remaining jobs? [y/N]') -match '^y$') {
                    $running = & $Wsl --list --running --quiet
                    if ($running | Where-Object { ($_ -replace [char]0, '').Trim() -eq $Distro }) {
                        Invoke-Guest stop
                        Invoke-Wsl --terminate $Distro
                    }
                }
            }
            '5' { return }
        }
    } catch {
        Write-Warning $_.Exception.Message
    }
}
