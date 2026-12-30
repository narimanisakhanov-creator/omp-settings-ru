#Requires -Version 5.1
<#
.SYNOPSIS
    Install a per-user local maintenance task from the accepted clean main. -WhatIf only plans.
    -Orca binds a trusted snapshot instead of registering a task. -Uninstall affects only the selected binding.
.DESCRIPTION
    The switch is a single registration, not a rewrite of the running task's files. Reinstall
    from a newly accepted main when the controller or any pinned tool changes. No self-update.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param([switch]$Uninstall, [switch]$Orca, [string]$InstallationId, [string]$GitPath, [string]$GhPath, [string]$BunPath, [string]$NpmPath, [string]$GitleaksPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch [IO.IOException] { } # No console on scheduled hosts.
$script:Repository = 'narimanisakhanov-creator/omp-settings-ru'
$script:TaskName = 'omp-settings-ru-upstream-watch'

# Registration and removal must never take their target or authority from a mutable watcher.
function Get-InstallerTask {
    try { $tasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop) }
    catch { throw 'scheduled-tasks-unavailable' }
    foreach ($task in $tasks) {
        if ($task.TaskPath -eq '\' -and $task.TaskName -eq $script:TaskName) { return $task }
    }
}

function Get-TaskArguments([string]$Root, [string]$Id, [string]$WatcherHash) {
    $path = [IO.Path]::Combine($Root, 'trusted', $Id, 'snapshot\scripts\maintenance-watch.ps1')
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))
    $command = '$ErrorActionPreference=''Stop''; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''{0}'')); ' +
        '$f=[IO.File]::OpenRead($p); try {{ if ((Get-FileHash -InputStream $f -Algorithm SHA256).Hash -ne ''{1}'') ' +
        '{{ @{{decision=''watcher-integrity-failed'';exitCode=1}} | ConvertTo-Json -Compress; exit 1 }}; ' +
        '& $p -Once; exit $LASTEXITCODE }} finally {{ $f.Dispose() }}'
    return '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + ($command -f $encoded, $WatcherHash) + '"'
}

function Get-InstallerOwnership($Task, [string]$Root, [string]$Power, $Identity) {
    if ($null -eq $Task) { return 'absent' }
    try {
        $principal = $Task.Principal
        if ($Task.TaskPath -ne '\' -or $Task.TaskName -ne $script:TaskName -or @($Task.Actions).Count -ne 1 -or
            $principal.RunLevel -ne 'Limited' -or $principal.LogonType -ne 'Interactive') { return 'conflict' }
        $user = [string]$principal.UserId
        if ($user -ne $Identity.Name -and $user -ne $Identity.User.Value) {
            if ($user -ne $env:USERNAME -or [Security.Principal.NTAccount]::new($user).Translate([Security.Principal.SecurityIdentifier]) -ne $Identity.User) { return 'conflict' }
        }
        $action = @($Task.Actions)[0]
        if ($action.WorkingDirectory) { return 'conflict' }
        if (-not $Task.Description) {
            $legacy = '-NoProfile -NonInteractive -File "' + [IO.Path]::Combine($Root, 'watch.ps1') + '" -Once'
            if ($action.Execute -eq $Power -and $action.Arguments -eq $legacy) { return 'legacy' }
            # Older desktop tasks used a windowless wrapper. Match the entire invocation without
            # ever loading the wrapper, its interpreter, or the legacy watcher during migration.
            $python = [IO.Path]::Combine($env:LOCALAPPDATA, 'Programs\Python\Python312\pythonw.exe')
            $runner = [IO.Path]::Combine($env:LOCALAPPDATA, 'OrcaTaskRunner\run.pyw')
            $wrapped = '-I -S "' + $runner + '" "' + $Power + '" ' + $legacy
            if ($action.Execute -eq $python -and $action.Arguments -cmatch '\A-I -S ' -and $action.Arguments -eq $wrapped) { return 'legacy' }
            return 'conflict'
        }
        if ($action.Execute -ne $Power) { return 'conflict' }
        if ($Task.Description -cmatch '\Aomp-settings-ru:local:([0-9a-f]{64}):([0-9a-f]{64})\z' -and
            $action.Arguments -ceq (Get-TaskArguments $Root $Matches[1] $Matches[2])) { return 'match' }
    } catch { return 'conflict' }
    return 'conflict'
}

function Get-SwitchMutex([string]$Root, [switch]$CrossSession) {
    $scope = 'Local'
    if ($CrossSession) { $Root = $Root.ToUpperInvariant(); $scope = 'Global' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root)) }
    finally { $sha.Dispose() }
    return $scope + '\omp-settings-ru-maintenance-' + [BitConverter]::ToString($digest, 0, 8).Replace('-', '').ToLowerInvariant()
}

function Invoke-SetupCommand([string]$File, [string]$Arguments, [string]$Directory) {
    $process = [Diagnostics.Process]::new()
    try {
        $start = $process.StartInfo
        $start.FileName = $File
        $start.Arguments = $Arguments
        $start.WorkingDirectory = $Directory
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
        $envs = $start.EnvironmentVariables
        $allowed = @('SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','USERNAME','USERDOMAIN',
            'ProgramFiles','ProgramFiles(x86)','ProgramData','CommonProgramFiles','SystemDrive','PROCESSOR_ARCHITECTURE')
        foreach ($name in @($envs.Keys)) { if ($name -notin $allowed) { $envs.Remove($name) } }
        $envs['PATH'] = [Environment]::SystemDirectory + ';' + [IO.Path]::GetDirectoryName($File)
        $envs['ComSpec'] = [IO.Path]::Combine([Environment]::SystemDirectory, 'cmd.exe')
        $envs['GH_TELEMETRY'] = 'false'
        $envs['GH_PROMPT_DISABLED'] = '1'
        $envs['GH_NO_UPDATE_NOTIFIER'] = '1'
        $envs['GIT_CONFIG_NOSYSTEM'] = '1'
        $envs['GIT_CONFIG_GLOBAL'] = 'NUL'
        $envs['GIT_OPTIONAL_LOCKS'] = '0'
        $envs['GIT_TERMINAL_PROMPT'] = '0'
        if (-not $process.Start()) { throw 'setup-command-failed' }
        $out = $process.StandardOutput.ReadToEndAsync()
        $err = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (-not $process.WaitForExit(30000)) { $process.Kill(); throw 'setup-command-timeout' }
        if (-not $out.Wait(5000) -or -not $err.Wait(5000)) { throw 'setup-command-timeout' }
        return [pscustomobject]@{ Code = $process.ExitCode; Stdout = $out.Result.TrimEnd([char[]]"`r`n") }
    } finally { $process.Dispose() }
}

function Resolve-SetupTool([string]$Checkout, [string]$Name, [string]$Explicit) {
    $path = $Explicit
    if (-not $path) {
        $tools = @(Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue)
        if (-not $tools.Count) { throw 'tool-not-found' }
        $path = $tools[0].Source
    }
    if ($path -notmatch '\A[A-Za-z]:[\\/]' -or $path -match '[;"\r\n]') { throw 'tool-invalid' }
    $path = [IO.Path]::GetFullPath($path)
    if (-not [IO.File]::Exists($path) -or [IO.Path]::GetFileName($path) -ne $Name -or
        $path.StartsWith($Checkout + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'tool-invalid' }
    $component = $path
    while ($component) {
        if ([IO.File]::GetAttributes($component) -band [IO.FileAttributes]::ReparsePoint) { throw 'tool-invalid' }
        $component = [IO.Path]::GetDirectoryName($component)
    }
    return $path
}

function Assert-Keyring([string]$Gh, [string]$Checkout) {
    # gh --json can report failure with exit 0. Project only these fields inside gh, never a token.
    $query = '{accounts:(.hosts["github.com"] | map({active,state,tokenSource,login}))}'
    $command = 'auth status --hostname github.com --active --no-refresh --json hosts --jq "' + $query.Replace('"', '\"') + '"'
    $auth = Invoke-SetupCommand $Gh $command $Checkout
    if ($auth.Code -ne 0) { throw 'gh-auth-failed' }
    try {
        $accounts = (ConvertFrom-Json -InputObject $auth.Stdout).accounts
        if ($accounts -isnot [array] -or $accounts.Count -ne 1) { throw 'ambiguous' }
        $account = $accounts[0]
        if ($account.active -isnot [bool] -or -not $account.active -or $account.state -isnot [string] -or $account.state -cne 'success' -or
            $account.tokenSource -isnot [string] -or $account.tokenSource -cne 'keyring' -or
            $account.login -isnot [string] -or $account.login -cne 'narimanisakhanov-creator') { throw 'untrusted' }
    } catch { throw 'gh-auth-failed' }
}

function Get-AcceptedMain([string]$Gh, [string]$Checkout) {
    $result = Invoke-SetupCommand $Gh ('api --hostname github.com repos/' + $script:Repository + '/git/ref/heads/main --jq .object.sha') $Checkout
    if ($result.Code -ne 0 -or $result.Stdout -cnotmatch '\A[0-9a-f]{40}\z') { throw 'main-not-accepted' }
    return $result.Stdout
}

function Read-LocalGit([string]$Git, [string]$Checkout, [string]$Arguments) {
    $prefix = '--no-replace-objects -c core.autocrlf=false -c core.fsmonitor=false -c core.hooksPath=NUL '
    $result = Invoke-SetupCommand $Git ($prefix + $Arguments) $Checkout
    if ($result.Code -ne 0) { throw 'main-not-accepted' }
    return $result.Stdout
}

function Get-SourceManifest([string]$Git, [string]$Checkout, [string]$Accepted) {
    $top = Read-LocalGit $Git $Checkout 'rev-parse --show-toplevel'
    if ([IO.Path]::GetFullPath($top) -ne $Checkout -or
        (Read-LocalGit $Git $Checkout 'symbolic-ref --short HEAD') -cne 'main' -or
        (Read-LocalGit $Git $Checkout 'rev-parse --verify HEAD') -cne $Accepted -or
        (Read-LocalGit $Git $Checkout 'status --porcelain=v1 --untracked-files=normal --ignore-submodules=all')) { throw 'main-not-accepted' }
    $inputs = 'scripts src docs/glossary.md package.json maintenance.config.json tsconfig.json bun.lock test/fixtures/host-snapshots/supported-hosts.json'
    $tree = Read-LocalGit $Git $Checkout ('ls-tree -r ' + $Accepted + ' -- ' + $inputs)
    $files = [ordered]@{}
    $blob = [Security.Cryptography.SHA1]::Create()
    $digest = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($line in ($tree -split '\r?\n')) {
            if ($line -cnotmatch '\A100(?:644|755) blob ([a-f0-9]{40})\t([a-zA-Z0-9_-][a-zA-Z0-9._/-]*)\z') { throw 'main-not-accepted' }
            $oid = $Matches[1]
            $name = $Matches[2]
            if ($name -match '(^|/)\.|//|\./|/$' -or $files.Contains($name)) { throw 'main-not-accepted' }
            $path = [IO.Path]::Combine($Checkout, $name)
            if (-not [IO.File]::Exists($path)) { throw 'main-not-accepted' }
            # Compare exact worktree bytes to the accepted Git blob, even for assume-unchanged,
            # skip-worktree and CRLF conversion. Never archive ignored files or follow Git filters.
            $component = $path
            while ($component -and $component -ne $Checkout) {
                if ([IO.File]::GetAttributes($component) -band [IO.FileAttributes]::ReparsePoint) { throw 'main-not-accepted' }
                $component = [IO.Path]::GetDirectoryName($component)
            }
            $bytes = [IO.File]::ReadAllBytes($path)
            $header = [Text.Encoding]::ASCII.GetBytes('blob ' + $bytes.Length + [char]0)
            $blob.Initialize()
            [void]$blob.TransformBlock($header, 0, $header.Length, $header, 0)
            [void]$blob.TransformBlock($bytes, 0, $bytes.Length, $bytes, 0)
            [void]$blob.TransformFinalBlock([byte[]]::new(0), 0, 0)
            if ([BitConverter]::ToString($blob.Hash).Replace('-', '') -ne $oid) { throw 'main-not-accepted' }
            $files[$name] = [BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
        }
    } finally { $blob.Dispose(); $digest.Dispose() }
    foreach ($required in 'scripts/maintenance-watch.ps1', 'scripts/install-maintenance-watch.ps1', 'scripts/maintenance-local.ts',
        'package.json', 'maintenance.config.json', 'docs/glossary.md', 'bun.lock', 'tsconfig.json', 'test/fixtures/host-snapshots/supported-hosts.json') {
        if (-not $files.Contains($required)) { throw 'main-not-accepted' }
    }
    return $files
}

function New-TrustedSnapshot([string]$Checkout, [string]$Root, $Config, [string]$ConfigText, [string]$Id) {
    $dir = [IO.Path]::Combine($Root, 'trusted', $Id)
    $parent = [IO.Path]::GetDirectoryName($dir)
    while ($parent -and -not [IO.Directory]::Exists($parent)) { $parent = [IO.Path]::GetDirectoryName($parent) }
    Assert-PlainPath $parent
    if ([IO.Directory]::Exists($dir)) { throw 'snapshot-exists' }
    $snapshot = [IO.Path]::Combine($dir, 'snapshot')
    [void][IO.Directory]::CreateDirectory($snapshot)
    Assert-PlainPath $snapshot
    foreach ($name in $Config.files.Keys) {
        $target = [IO.Path]::Combine($snapshot, $name)
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Copy([IO.Path]::Combine($Checkout, $name), $target, $false)
    }
    [IO.File]::WriteAllText([IO.Path]::Combine($dir, 'config.json'), $ConfigText, [Text.UTF8Encoding]::new($false))
}

# Removal must not load a script from the checkout or a prior installation. Only a pin
# sealed for this account and runtime can be removed or replaced, never a foreign file.
function Get-InstallerOrcaId([string]$Root) {
    $path = [IO.Path]::Combine($Root, 'orca.pin')
    if ([IO.Directory]::Exists($path)) { throw 'orca-pin-invalid' }
    if (-not [IO.File]::Exists($path)) { return }
    try {
        $component = $path
        while ($component) {
            if ([IO.File]::GetAttributes($component) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
            $component = [IO.Path]::GetDirectoryName($component)
        }
        if ([IO.FileInfo]::new($path).Length -gt 4096) { throw 'size' }
        Add-Type -AssemblyName System.Security
        $entropy = [Text.Encoding]::UTF8.GetBytes($Root.ToUpperInvariant())
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), $entropy, 'CurrentUser')
        $id = [Text.Encoding]::ASCII.GetString($bytes)
        if ($id -cnotmatch '\A[0-9a-f]{64}\z') { throw 'id' }
        return $id
    } catch { throw 'orca-pin-invalid' }
}

function Set-InstallerOrcaId([string]$Root, [string]$Id, [string]$Previous) {
    Add-Type -AssemblyName System.Security
    $entropy = [Text.Encoding]::UTF8.GetBytes($Root.ToUpperInvariant())
    $bytes = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($Id), $entropy, 'CurrentUser')
    $path = [IO.Path]::Combine($Root, 'orca.pin')
    $temporary = $path + '.' + [Guid]::NewGuid().ToString('N')
    $stream = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
    try {
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        if ($Previous) {
            if ((Get-InstallerOrcaId $Root) -cne $Previous) { throw 'orca-pin-invalid' }
            [IO.File]::Replace($temporary, $path, [NullString]::Value)
        } else { [IO.File]::Move($temporary, $path) }
    } finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
}

function Invoke-Installer {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([switch]$Uninstall, [switch]$Orca, [string]$InstallationId, [string]$GitPath, [string]$GhPath, [string]$BunPath, [string]$NpmPath, [string]$GitleaksPath)
    $locks = [Collections.Generic.Stack[Threading.Mutex]]::new()
    try {
        $caller = $PSCmdlet
        $planning = [bool]$WhatIfPreference
        $forOrca = [bool]$Orca # Dot-sourcing the verified launcher binds its own parameters.
        $requestedId = $InstallationId
        if ($requestedId -and (-not $forOrca -or $Uninstall -or $requestedId -cnotmatch '\A[a-f0-9]{32}\z')) { throw 'orca-id-invalid' }
        $checkout = [IO.Path]::GetDirectoryName($PSScriptRoot)
        $watcherSource = [IO.Path]::Combine($PSScriptRoot, 'maintenance-watch.ps1')
        if (-not $Uninstall) {
            if ([IO.File]::GetAttributes($checkout) -band [IO.FileAttributes]::ReparsePoint) { throw 'path-invalid' }
            $git = Resolve-SetupTool $checkout 'git.exe' $GitPath
            $gh = Resolve-SetupTool $checkout 'gh.exe' $GhPath
            Assert-Keyring $gh $checkout
            $accepted = Get-AcceptedMain $gh $checkout
            $files = Get-SourceManifest $git $checkout $accepted
        }
        $local = $env:LOCALAPPDATA
        if ($local -notmatch '\A[A-Za-z]:\\' -or $local -match '[%;"\r\n]' -or [IO.Path]::GetFullPath($local) -ne $local) { throw 'localappdata-unavailable' }
        $root = [IO.Path]::Combine($local, 'omp-settings-ru', 'maintenance')
        $power = [IO.Path]::Combine([Environment]::SystemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        if (-not [IO.File]::Exists($power)) { throw 'powershell-not-found' }
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        if ($identity.IsSystem -or $identity.IsAnonymous -or -not $identity.Name) { throw 'user-unavailable' }
        $existing = Get-InstallerTask
        $previousPin = Get-InstallerOrcaId $root
        if ($requestedId -and $previousPin) { throw 'orca-id-reused' }
        if (-not $Uninstall -and (($forOrca -and $existing) -or (-not $forOrca -and $previousPin))) { throw 'scheduler-conflict' }
        $ownership = if ($forOrca) { if ($previousPin) { 'orca' } else { 'absent' } }
                     else { Get-InstallerOwnership $existing $root $power $identity }
        if ($ownership -eq 'conflict') { throw 'scheduled-task-ownership-conflict' }
        $target = if ($forOrca) { [IO.Path]::Combine($root, 'orca.pin') } else { $script:TaskName }
        $plan = [ordered]@{ taskName = $target; root = $root; ownership = $ownership; user = $identity.Name }
        if ($Uninstall) {
            if ($ownership -eq 'absent') { $plan.decision = 'not-installed' }
            elseif ($forOrca) { $plan.decision = 'orca-uninstall-plan' }
            else { $plan.decision = 'uninstall-plan' }
        } else {
            # Recheck the accepted bytes on a write/delete-denying handle held through loading.
            # Removal uses only this installer's ownership checks and never opens watch code.
            $component = $watcherSource
            while ($component) {
                if ([IO.File]::GetAttributes($component) -band [IO.FileAttributes]::ReparsePoint) { throw 'path-invalid' }
                $component = [IO.Path]::GetDirectoryName($component)
            }
            $handle = [IO.File]::OpenRead($watcherSource)
            try {
                if ((Get-FileHash -InputStream $handle -Algorithm SHA256).Hash -ne $files['scripts/maintenance-watch.ps1']) { throw 'main-not-accepted' }
                . $watcherSource
            } finally { $handle.Dispose() }
            Assert-PlainPath $checkout
            if ($root.StartsWith($checkout + '\', [StringComparison]::OrdinalIgnoreCase) -or
                $checkout.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -or $root -eq $checkout) { throw 'path-invalid' }
            $tools = [ordered]@{}
            $overrides = @{ git = $git; gh = $gh; bun = $BunPath; npm = $NpmPath; gitleaks = $GitleaksPath }
            foreach ($name in $script:ToolFiles.Keys) {
                if ($name -eq 'node') { $overrides.node = [IO.Path]::Combine([IO.Path]::GetDirectoryName($tools.npm.path), 'node.exe') }
                if ($name -eq 'npmCli') { $overrides.npmCli = [IO.Path]::Combine([IO.Path]::GetDirectoryName($tools.npm.path), 'node_modules\npm\bin\npm-cli.js') }
                $path = Resolve-SetupTool $checkout $script:ToolFiles[$name] $overrides[$name]
                $tools[$name] = [ordered]@{ path = $path; sha256 = Get-FileDigest $path }
            }
            $instance = if ($requestedId) { $requestedId } else { [Guid]::NewGuid().ToString('N') }
            $config = [ordered]@{ schemaVersion = 2; repository = $script:Repository; branch = 'main'; acceptedSha = $accepted;
                installationId = $instance; tools = $tools; files = $files }
            if ($forOrca) { $plan.installationId = $instance }
            [void](Get-ToolEnvironment $config)
            $text = ConvertTo-Json -InputObject $config -Depth 5 -Compress
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $id = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '').ToLowerInvariant() }
            finally { $sha.Dispose() }
            $watcherHash = $files['scripts/maintenance-watch.ps1']
            if ($forOrca) { $plan.decision = 'orca-install-plan' }
            else {
                $description = 'omp-settings-ru:local:' + $id + ':' + $watcherHash
                $arguments = Get-TaskArguments $root $id $watcherHash
                $plan.decision = 'install-plan'
            }
            $plan.repository = $script:Repository
            $plan.acceptedSha = $accepted
            $plan.configPath = [IO.Path]::Combine($root, 'trusted', $id, 'config.json')
            $plan.watcherPath = [IO.Path]::Combine($root, 'trusted', $id, 'snapshot\scripts\maintenance-watch.ps1')
        }
        if ($planning -or $plan.decision -eq 'not-installed' -or -not $caller.ShouldProcess($target, $plan.decision)) {
            ConvertTo-Json -InputObject $plan -Compress
            exit 0
        }

        foreach ($name in @((Get-SwitchMutex $root -CrossSession), (Get-SwitchMutex $root))) {
            $mutex = [Threading.Mutex]::new($false, $name)
            try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
            if (-not $locked) { $mutex.Dispose(); throw 'watch-busy' }
            $locks.Push($mutex)
        }
        if (-not $Uninstall) {
            # Never reactivate an old command pair, even after the pointer has been removed.
            if ($requestedId) {
                $trusted = [IO.Path]::Combine($root, 'trusted')
                if ([IO.Directory]::Exists($trusted)) {
                    Assert-PlainPath $trusted
                    foreach ($dir in [IO.Directory]::EnumerateDirectories($trusted)) {
                        $old = [IO.Path]::Combine($dir, 'config.json')
                        if (-not [IO.File]::Exists($old)) { continue }
                        Assert-PlainPath $old
                        if ((ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($old))).installationId -ceq $requestedId) { throw 'orca-id-reused' }
                    }
                }
            }
            New-TrustedSnapshot $checkout $root $config $text $id
            if ($forOrca) { $binding = Get-SnapshotBinding $root $id $watcherHash }
            else {
                $action = New-ScheduledTaskAction -Execute $power -Argument $arguments
                $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
                $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 10)
                $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun:$false
                $candidate = [pscustomobject]@{ TaskName = $script:TaskName; TaskPath = '\'; Description = $description; Actions = @($action); Principal = $principal }
                $binding = Get-WatchBinding $root $candidate
            }
            [void](Get-ToolEnvironment $binding.Config)
            $probeHandle = [IO.File]::OpenRead($binding.WatcherPath)
            try {
                if ((Get-FileHash -InputStream $probeHandle -Algorithm SHA256).Hash -ne $watcherHash) { throw 'snapshot-invalid' }
                $probe = Invoke-SetupCommand $power ('-NoProfile -NonInteractive -File "' + $binding.WatcherPath + '" -Status') $binding.Snapshot
                if ($probe.Code -ne 0 -or (ConvertFrom-Json -InputObject $probe.Stdout).root -ne $root) { throw 'watcher-runtime-unavailable' }
            } finally { $probeHandle.Dispose() }
            if ((Get-AcceptedMain $gh $checkout) -cne $accepted) { throw 'main-not-accepted' }
        }
        # A long setup or a confirmation prompt must not confer ownership over a different task.
        $current = Get-InstallerTask
        if ((Get-InstallerOrcaId $root) -cne $previousPin) { throw 'orca-pin-invalid' }
        if ($forOrca) {
            if ($Uninstall) {
                [IO.File]::Delete($target)
                if ([IO.File]::Exists($target)) { throw 'orca-pin-invalid' }
                $plan.decision = 'orca-uninstalled'
            } else {
                if ($current) { throw 'scheduler-conflict' }
                Set-InstallerOrcaId $root $id $previousPin
                if ((Get-InstallerOrcaId $root) -cne $id) { throw 'orca-pin-invalid' }
                $plan.decision = 'orca-installed'
            }
            ConvertTo-Json -InputObject $plan -Compress
            exit 0
        }
        if ((Get-InstallerOwnership $current $root $power $identity) -ne $ownership -or ($current -and $current.Description -cne $existing.Description)) {
            throw 'scheduled-task-ownership-conflict'
        }
        if ($current -and $current.State -in 'Running', 'Queued') { throw 'watch-busy' }
        if ($Uninstall) {
            Unregister-ScheduledTask -TaskPath '\' -TaskName $script:TaskName -Confirm:$false
            if ($null -ne (Get-InstallerTask)) { throw 'task-uninstall-failed' }
            $plan.decision = 'uninstalled'
        } else {
            Register-ScheduledTask -TaskPath '\' -TaskName $script:TaskName -Description $description -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force:($ownership -ne 'absent') | Out-Null
            $registered = Get-InstallerTask
            if ((Get-InstallerOwnership $registered $root $power $identity) -ne 'match' -or $registered.Description -cne $description) { throw 'task-registration-failed' }
            $plan.decision = 'installed'
            $plan.taskState = [string]$registered.State
        }
        ConvertTo-Json -InputObject $plan -Compress
        exit 0
    } catch {
        $code = $_.Exception.Message
        if ($code -cnotin @('main-not-accepted','gh-auth-failed','tool-not-found','tool-invalid','tool-shadowed','path-invalid','scheduler-conflict','orca-pin-invalid','orca-id-reused','orca-id-invalid',
            'user-unavailable','powershell-not-found','setup-command-timeout','setup-command-failed','watcher-runtime-unavailable',
            'watch-busy','scheduled-tasks-unavailable','scheduled-task-ownership-conflict','task-registration-failed',
            'task-uninstall-failed','snapshot-exists','snapshot-invalid','watch-config-invalid','localappdata-unavailable')) { $code = 'installer-failed' }
        ConvertTo-Json -InputObject @{ decision = $code } -Compress
        exit 1
    } finally {
        while ($locks.Count) { $mutex = $locks.Pop(); $mutex.ReleaseMutex(); $mutex.Dispose() }
    }
}

if ($MyInvocation.InvocationName -ne '.') { Invoke-Installer @PSBoundParameters }
