#Requires -Version 5.1
<#
.SYNOPSIS
    Run one local maintenance cycle (-Once, the default), inspect -Status, or preview with -DryRun.
    Only an installed, pinned copy can apply. -RetryBlocked is a manual opt-in, never a timer flag.
    -Orca -Commands prints the scheduler bootstrap. -Orca -Precheck is read-only and uses Orca exit codes.
#>
[CmdletBinding()]
param([switch]$Once, [switch]$DryRun, [switch]$Status, [switch]$RetryBlocked,
      [switch]$Orca, [switch]$Precheck, [switch]$Commands, [string]$InstallationId)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch [IO.IOException] { } # No console on scheduled hosts.
$script:ControllerTimeoutMs = 175 * 60 * 1000 # Leave time for tree cleanup before the 3-hour task limit.
$script:TaskName = 'omp-settings-ru-upstream-watch'
$script:ToolFiles = [ordered]@{ bun = 'bun.exe'; git = 'git.exe'; gh = 'gh.exe'; npm = 'npm.cmd'; node = 'node.exe'; npmCli = 'npm-cli.js'; gitleaks = 'gitleaks.exe' }

function Get-WatchRoot {
    $local = $env:LOCALAPPDATA
    if ($local -notmatch '\A[A-Za-z]:\\' -or $local -match '[%;"\r\n]' -or [IO.Path]::GetFullPath($local) -ne $local) {
        throw 'localappdata-unavailable'
    }
    return [IO.Path]::Combine($local, 'omp-settings-ru', 'maintenance')
}

function Test-WatchPause([string]$Root) {
    if ($env:MAINTENANCE_PAUSED -and $env:MAINTENANCE_PAUSED -cnotin 'true', 'false') { throw 'maintenance-pause-invalid' }
    return $env:MAINTENANCE_PAUSED -ceq 'true' -or (Test-Path -LiteralPath ([IO.Path]::Combine($Root, 'PAUSED')))
}

function Get-MutexName([string]$Root, [switch]$CrossSession) {
    $scope = 'Local'
    if ($CrossSession) { $Root = $Root.ToUpperInvariant(); $scope = 'Global' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root)) }
    finally { $sha.Dispose() }
    return $scope + '\omp-settings-ru-maintenance-' + [BitConverter]::ToString($digest, 0, 8).Replace('-', '').ToLowerInvariant()
}

function Get-FileDigest([string]$Path, $ReadLocks = $null) {
    $stream = [IO.File]::OpenRead($Path)
    # FileShare.Read: keep the exact checked files open across Bun's later imports.
    if ($null -ne $ReadLocks) { $ReadLocks.Push($stream) }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally {
        if ($null -eq $ReadLocks) { $stream.Dispose() }
        $sha.Dispose()
    }
}

function Assert-PlainPath([string]$Path) {
    if ($Path -notmatch '\A[A-Za-z]:\\' -or $Path -match '[;"\r\n]' -or [IO.Path]::GetFullPath($Path) -ne $Path) { throw 'path-invalid' }
    while ($Path) {
        if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) { throw 'path-invalid' }
        $Path = [IO.Path]::GetDirectoryName($Path)
    }
}

function Get-RootTask {
    # Absence is not a localized "not found" exception. An unreadable scheduler is a hard failure.
    try { $tasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop) }
    catch { throw 'scheduled-tasks-unavailable' }
    foreach ($task in $tasks) {
        if ($task.TaskPath -eq '\' -and $task.TaskName -eq $script:TaskName) { return $task }
    }
}

function Get-PowerShellPath {
    return [IO.Path]::Combine([Environment]::SystemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function Get-TaskArguments([string]$Root, [string]$Id, [string]$WatcherHash) {
    # The task itself pins the first executable byte, not just a writable pointer to a script.
    $path = [IO.Path]::Combine($Root, 'trusted', $Id, 'snapshot\scripts\maintenance-watch.ps1')
    # Never interpolate a Windows path into PowerShell source, even inside single quotes.
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path))
    $command = '$ErrorActionPreference=''Stop''; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''{0}'')); ' +
        '$f=[IO.File]::OpenRead($p); try {{ if ((Get-FileHash -InputStream $f -Algorithm SHA256).Hash -ne ''{1}'') ' +
        '{{ @{{decision=''watcher-integrity-failed'';exitCode=1}} | ConvertTo-Json -Compress; exit 1 }}; ' +
        '& $p -Once; exit $LASTEXITCODE }} finally {{ $f.Dispose() }}'
    return '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + ($command -f $encoded, $WatcherHash) + '"'
}

function Test-TaskOwnership([string]$Root, $Task) {
    if ($null -eq $Task) { return 'absent' }
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = $Task.Principal
        if ($Task.TaskPath -ne '\' -or $Task.TaskName -ne $script:TaskName -or @($Task.Actions).Count -ne 1 -or
            $principal.RunLevel -ne 'Limited' -or $principal.LogonType -ne 'Interactive') { return 'conflict' }
        $user = [string]$principal.UserId
        if ($user -ne $identity.Name -and $user -ne $identity.User.Value) {
            if ($user -ne $env:USERNAME -or [Security.Principal.NTAccount]::new($user).Translate([Security.Principal.SecurityIdentifier]) -ne $identity.User) { return 'conflict' }
        }
        $action = @($Task.Actions)[0]
        if ($action.Execute -ne (Get-PowerShellPath) -or $action.WorkingDirectory) { return 'conflict' }
        if ($Task.Description -cmatch '\Aomp-settings-ru:local:([0-9a-f]{64}):([0-9a-f]{64})\z' -and
            $action.Arguments -ceq (Get-TaskArguments $Root $Matches[1] $Matches[2])) { return 'match' }
    } catch { return 'conflict' }
    return 'conflict'
}

# The automation pins the first script hash. Only the installer switches generations;
# its DPAPI pointer is scoped to the current Windows user and the exact runtime directory.
$script:ReadOrcaId = {
    param($Root)
    Add-Type -AssemblyName System.Security
    $file = [IO.FileInfo]::new([IO.Path]::Combine($Root,'orca.pin'))
    if ($file.Length -gt 4096 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'orca-pin-invalid' }
    $entropy = [Text.Encoding]::UTF8.GetBytes($Root.ToUpperInvariant())
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file.FullName),$entropy,'CurrentUser')
    $id = [Text.Encoding]::ASCII.GetString($bytes)
    if ($id -cnotmatch '\A[0-9a-f]{64}\z') { throw 'orca-pin-invalid' }
    return $id
}

function Get-OrcaCommands {
    # The caller stores this bootstrap in Orca, not a path to code in a changing worktree.
    # DPAPI alone would also accept a replay of an old pin. Save the independently
    # generated installation ID in both commands and compare under the watch lock.
    $root = Get-WatchRoot
    if ([IO.File]::Exists([IO.Path]::Combine($root, 'orca.pin'))) {
        $binding = Get-WatchBinding $root (Get-RootTask) -ForOrca
        $identity = $binding.Config.installationId
        $hash = $binding.Config.files.'scripts/maintenance-watch.ps1'
    } else {
        $identity = [Guid]::NewGuid().ToString('N')
        $hash = Get-FileDigest $PSCommandPath
    }
    $template = @'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
    $r=[IO.Path]::Combine($env:LOCALAPPDATA,'omp-settings-ru','maintenance')
    $i=& {__READ_ID__} $r
    $p=[IO.Path]::Combine($r,'trusted',$i,'snapshot\scripts\maintenance-watch.ps1')
    $f=[IO.File]::OpenRead($p)
    try {
        if ((Get-FileHash -InputStream $f -Algorithm SHA256).Hash -ne '__SHA__') { throw 'hash' }
        & $p -Orca __MODE__ -InstallationId __ID__
        exit $LASTEXITCODE
    } finally { $f.Dispose() }
} catch {
    [Console]::WriteLine('{"decision":"orca-bootstrap-failed","exitCode":1}')
    __FAIL__
}
'@
    $body = $template.Replace('__READ_ID__', $script:ReadOrcaId.ToString()).Replace('__SHA__', $hash).Replace('__ID__', $identity)
    $probe = $body.Replace('__MODE__', '-Precheck').Replace('__FAIL__', "[Console]::Error.WriteLine('WARN: orca-precheck-failed'); exit 0")
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe))
    # A quoted executable without PowerShell's call operator is a string expression.
    # Use a single absolute shell-safe token accepted by cmd, PowerShell and Git Bash.
    $power = (Get-PowerShellPath).Replace('\', '/')
    if ($power -cnotmatch '\A[A-Za-z]:/[A-Za-z0-9._/-]+\z') { throw 'path-invalid' }
    return [ordered]@{
        precheck = $power + ' -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ' + $encoded
        run = $body.Replace('__MODE__', '-Once').Replace('__FAIL__', 'exit 1')
        installationId = $identity
    }
}

function Get-WatchBinding([string]$Root, $Task, [switch]$ForOrca, $ReadLocks = $null) {
    $pinPath = [IO.Path]::Combine($Root, 'orca.pin')
    if ($ForOrca) {
        if ($null -ne $Task) { throw 'scheduler-conflict' }
        if (-not [IO.File]::Exists($pinPath)) { throw 'watch-not-installed' }
        try {
            if ($null -ne $ReadLocks) { $ReadLocks.Push([IO.File]::OpenRead($pinPath)) }
            $generationId = & $script:ReadOrcaId $Root
        } catch { throw 'orca-pin-invalid' }
        $binding = Get-SnapshotBinding $Root $generationId -ReadLocks $ReadLocks
        if ($InstallationId -and $binding.Config.installationId -cne $InstallationId) { throw 'orca-generation-mismatch' }
        return $binding
    }
    if ([IO.File]::Exists($pinPath)) { throw 'scheduler-conflict' }
    if ($null -eq $Task) { return }
    if ((Test-TaskOwnership $Root $Task) -eq 'conflict') { throw 'scheduled-task-ownership-conflict' }
    if ($Task.Description -cnotmatch '\Aomp-settings-ru:local:([0-9a-f]{64}):([0-9a-f]{64})\z') { throw 'watch-not-installed' }
    return Get-SnapshotBinding $Root $Matches[1] $Matches[2] -ReadLocks $ReadLocks
}

function Get-SnapshotBinding([string]$Root, [string]$Id, [string]$WatcherHash, $ReadLocks = $null) {
    $generation = [IO.Path]::Combine($Root, 'trusted', $Id)
    $snapshot = [IO.Path]::Combine($generation, 'snapshot')
    $watcher = [IO.Path]::Combine($snapshot, 'scripts', 'maintenance-watch.ps1')
    $config = [IO.Path]::Combine($generation, 'config.json')
    try {
        Assert-PlainPath $config
        if ($null -ne $ReadLocks) { $ReadLocks.Push([IO.File]::OpenRead($config)) }
        $bytes = [IO.File]::ReadAllBytes($config)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($actual -cne $id) { throw 'digest' }
        $data = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes))
        if ($data.schemaVersion -ne 2 -or $data.repository -cne 'narimanisakhanov-creator/omp-settings-ru' -or
            $data.branch -cne 'main' -or $data.acceptedSha -cnotmatch '\A[a-f0-9]{40}\z' -or
            $data.installationId -isnot [string] -or $data.installationId -cnotmatch '\A[a-f0-9]{32}\z' -or
            $data.files.'scripts/maintenance-watch.ps1' -cnotmatch '\A[a-f0-9]{64}\z' -or
            ($WatcherHash -and $data.files.'scripts/maintenance-watch.ps1' -cne $WatcherHash)) { throw 'schema' }
    } catch { throw 'watch-config-invalid' }
    try {
        Assert-PlainPath $snapshot
        # Walk without following junctions. Extra files (including .env, bunfig and node_modules)
        # are just as significant as a changed or deleted import.
        $pending = [Collections.Generic.Stack[string]]::new()
        $pending.Push($snapshot)
        $seen = 0
        while ($pending.Count) {
            foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
                $attributes = [IO.File]::GetAttributes($path)
                if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
                if ($attributes -band [IO.FileAttributes]::Directory) { $pending.Push($path); continue }
                $name = $path.Substring($snapshot.Length + 1).Replace('\', '/')
                $expected = $data.files.PSObject.Properties[$name]
                if ($null -eq $expected -or $expected.Name -cne $name -or $expected.Value -cne (Get-FileDigest $path $ReadLocks)) { throw 'content' }
                $seen++
            }
        }
        if ($seen -ne @($data.files.PSObject.Properties).Count -or -not $data.files.'scripts/maintenance-local.ts') { throw 'missing' }
    } catch { throw 'snapshot-invalid' }
    return [pscustomobject]@{ Config = $data; ConfigPath = $config; WatcherPath = $watcher; Snapshot = $snapshot }
}

function Get-ToolEnvironment($Config, $ReadLocks = $null) {
    $paths = [ordered]@{}
    $directories = [Collections.Generic.List[string]]::new()
    foreach ($name in $script:ToolFiles.Keys) {
        $file = $script:ToolFiles[$name]
        if ($null -eq $Config) {
            if ($name -in 'node', 'npmCli', 'gitleaks') { continue }
            $path = @(Get-Command $file -CommandType Application -ErrorAction Stop)[0].Source
        } else { $path = $Config.tools.$name.path }
        Assert-PlainPath $path
        if ([IO.Path]::GetFileName($path) -ne $file -or -not [IO.File]::Exists($path)) { throw 'tool-invalid' }
        if ($null -ne $Config -and $Config.tools.$name.sha256 -cne (Get-FileDigest $path $ReadLocks)) { throw 'tool-invalid' }
        if ($name -eq 'npmCli') {
            if ($path -ne [IO.Path]::Combine([IO.Path]::GetDirectoryName($paths.npm), 'node_modules\npm\bin\npm-cli.js')) { throw 'tool-invalid' }
            continue # The JS entry point is not an executable search directory.
        }
        $paths[$name] = $path
        $dir = [IO.Path]::GetDirectoryName($path)
        if (-not $directories.Contains($dir)) { $directories.Add($dir) }
    }
    $system = [Environment]::SystemDirectory
    $powerDir = [IO.Path]::GetDirectoryName((Get-PowerShellPath))
    if (-not [IO.File]::Exists((Get-PowerShellPath)) -or -not [IO.File]::Exists([IO.Path]::Combine($system, 'tar.exe'))) { throw 'tool-invalid' }
    $search = @($system, $powerDir) + $directories.ToArray()
    # Do not let a sibling executable (including a cmd shim) preempt the verified one.
    foreach ($name in $paths.Keys) {
        foreach ($dir in $search) {
            if ($dir -eq [IO.Path]::GetDirectoryName($paths[$name])) { break }
            foreach ($extension in '.exe', '.com', '.bat', '.cmd') {
                if ([IO.File]::Exists([IO.Path]::Combine($dir, $name + $extension))) { throw 'tool-shadowed' }
            }
        }
    }
    if ($null -eq $Config) { $search += $env:PATH }
    return @{ Paths = $paths; SearchPath = $search -join ';' }
}

function Stop-ControllerTree([Diagnostics.Process]$Process) {
    # Windows PowerShell 5.1 has no Kill(true). Use the PID of this still-live child, never a name.
    if ($Process.HasExited) { return }
    $killer = [Diagnostics.Process]::new()
    $start = $killer.StartInfo
    $start.FileName = [IO.Path]::Combine([Environment]::SystemDirectory, 'taskkill.exe')
    $start.Arguments = '/PID ' + $Process.Id + ' /T /F'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = [IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    try {
        if ($killer.Start()) {
            [void]$killer.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
            [void]$killer.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
            if (-not $killer.WaitForExit(5000)) { $killer.Kill() }
        }
    } finally {
        $killer.Dispose()
        if (-not $Process.HasExited) { $Process.Kill(); [void]$Process.WaitForExit(5000) }
    }
}

function Select-PublicFields($InputData, [switch]$State) {
    $fields = [ordered]@{}
    $patterns = @{
        baseSha = '[a-f0-9]{40}'; version = '\d{1,9}\.\d{1,9}\.\d{1,9}'
        reason = '(?:local|maintenance|marketplace|release|candidate|model|prepare|preparation|translate|registry|native|companion|lock|support|git|verification|verify|trusted|fixed|distribution|installed|artifact|package|snapshot|gitleaks|measurement|accepted|source|repository|updater|github)-[a-zA-Z0-9._:-]{1,140}'
    }
    $patterns.headSha = $patterns.baseSha
    $patterns.candidateVersion = $patterns.version
    if ($State) {
        $patterns.stage = '(?:prepare|translate|verify|check|push|publish|released)'
        foreach ($name in 'failures', 'retryAt') {
            $item = $InputData.PSObject.Properties[$name]
            if ($item -and ($item.Value -is [int] -or $item.Value -is [long]) -and $item.Value -ge 0) { $fields[$name] = $item.Value }
        }
    }
    foreach ($name in $patterns.Keys) {
        $item = $InputData.PSObject.Properties[$name]
        if ($item -and $item.Value -is [string] -and $item.Value -cmatch ('\A' + $patterns[$name] + '\z') -and
            $item.Value -notmatch 'gh[pousr]_|github_pat_|\bsk-|bearer') { $fields[$name] = $item.Value }
    }
    return $fields
}

# The cache is disposable; a missing key on a read-only probe never creates state.
# Only this user's installation can authenticate a receipt from an earlier process.
function Get-CacheSecret([string]$Root, [bool]$ReadOnly) {
    $path = [IO.Path]::Combine($Root, 'cache.dpapi')
    if (-not [IO.File]::Exists($path) -and $ReadOnly) { return }
    Add-Type -AssemblyName System.Security
    $entropy = [Text.Encoding]::UTF8.GetBytes('omp-settings-ru:cache-v1:' + $Root.ToUpperInvariant())
    if (-not [IO.File]::Exists($path)) {
        $bytes = [byte[]]::new(32)
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $wrapped = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, 'CurrentUser')
        $temp = $path + '.' + [Guid]::NewGuid().ToString('N')
        $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
        try { $stream.Write($wrapped, 0, $wrapped.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        [IO.File]::Move($temp, $path)
    }
    Assert-PlainPath $path
    if ([IO.FileInfo]::new($path).Length -gt 4096) { throw 'local-cache-key-invalid' }
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), $entropy, 'CurrentUser')
    if ($bytes.Length -ne 32) { throw 'local-cache-key-invalid' }
    return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Invoke-Controller([string]$Root, $Binding, $ReadLocks) {
    $process = [Diagnostics.Process]::new()
    try {
        $start = $process.StartInfo
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
        $environment = $start.EnvironmentVariables
        $allowed = @('SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','USERNAME','USERDOMAIN',
            'ProgramFiles','ProgramFiles(x86)','ProgramData','CommonProgramFiles','SystemDrive','PROCESSOR_ARCHITECTURE',
            'NUMBER_OF_PROCESSORS','MAINTENANCE_PAUSED','CI','GITHUB_ACTIONS')
        if ($Binding -and -not $DryRun) { $allowed += 'MAINTENANCE_API_KEY', 'MAINTENANCE_MODEL', 'MAINTENANCE_BASE_URL' }
        foreach ($name in @($environment.Keys)) { if ($name -notin $allowed) { $environment.Remove($name) } }
        if ($Binding) {
            $tools = Get-ToolEnvironment $Binding.Config $ReadLocks
            $start.WorkingDirectory = $Binding.Snapshot
            $environment['OMP_LOCAL_ACCEPTED_SHA'] = $Binding.Config.acceptedSha
            $environment['OMP_LOCAL_INSTALLATION_ID'] = $Binding.Config.installationId
            $environment['OMP_LOCAL_GITLEAKS'] = $tools.Paths.gitleaks
            try { $key = Get-CacheSecret $Root ([bool]$DryRun) } catch { throw 'local-cache-key-invalid' }
            if ($key) { $environment['OMP_LOCAL_CACHE_SECRET'] = $key }
        } else {
            $tools = Get-ToolEnvironment $null
            $start.WorkingDirectory = [IO.Path]::GetDirectoryName($PSScriptRoot)
        }
        $environment['PATH'] = $tools.SearchPath
        $environment['PATHEXT'] = '.EXE;.COM;.BAT;.CMD'
        $environment['ComSpec'] = [IO.Path]::Combine([Environment]::SystemDirectory, 'cmd.exe')
        $start.FileName = $tools.Paths.bun
        $mode = if ($DryRun) { '--dry-run' } else { '--apply' }
        $start.Arguments = '--no-env-file --no-install scripts/maintenance-local.ts ' + $mode + ' --state-dir "' + $Root + '"'
        if ($RetryBlocked) { $start.Arguments += ' --retry-blocked' }
        if (-not $process.Start()) { throw 'controller-start-failed' }
        $out = $process.StandardOutput.ReadToEndAsync()
        $err = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (-not $process.WaitForExit($script:ControllerTimeoutMs)) {
            Stop-ControllerTree $process
            throw 'controller-timeout'
        }
        if (-not $out.Wait(5000) -or -not $err.Wait(5000)) { throw 'controller-timeout' }
        $text = $out.Result.TrimEnd([char[]]"`r`n")
        $line = $text.Substring($text.LastIndexOf("`n") + 1).Trim()
        try {
            if (-not $line.StartsWith('{')) { throw 'shape' }
            $value = ConvertFrom-Json -InputObject $line
            if ($value.decision -isnot [string] -or $value.decision -cnotin @('paused','busy','blocked','cooldown','no-work','prepare','recover','resume','released','identical','error')) { throw 'decision' }
        } catch { throw 'controller-output-invalid' }
        $result = Select-PublicFields $value
        $result.decision = $value.decision
        $result.exitCode = if ($process.ExitCode -ne 0) { $process.ExitCode } else { [int]($value.decision -in 'error','blocked') }
        return $result
    } finally { $process.Dispose() }
}

# Read the last attempt only. The log is advisory, never an input to admission.
function Get-ReleaseProgress([string]$Root) {
    $parent = [IO.Path]::Combine($Root, 'progress')
    if (-not [IO.Directory]::Exists($parent)) { return }
    Assert-PlainPath $parent
    $last = $null
    foreach ($dir in [IO.Directory]::EnumerateDirectories($parent)) {
        $name = [IO.Path]::GetFileName($dir)
        if ($name -cmatch '^\d{13}-\d{1,10}-\d{1,9}\.\d{1,9}\.\d{1,9}$' -and (!$last -or $name -cgt $last)) { $last = $name }
    }
    if (!$last) { return }
    $start, $controller, $version = $last.Split('-')
    $path = [IO.Path]::Combine($parent, $last, 'timings.jsonl')
    Assert-PlainPath $path
    if ([IO.FileInfo]::new($path).Length -gt 132096) { throw 'progress-invalid' }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $elapsed = [ordered]@{}
    $stage = $null
    $at = [long]$start
    foreach ($line in [IO.File]::ReadLines($path)) {
        $event = ConvertFrom-Json -InputObject $line
        if ($event.stage -isnot [string] -or $event.stage -cnotmatch '\A[a-z][a-z0-9.-]{0,62}\z' -or
            $event.stage -match '^(?:sk-|bearer|github-|gh[pousr]-)' -or $event.at -isnot [long] -or $event.at -lt $at -or $event.at -gt $now) { throw 'progress-invalid' }
        if ($stage) { $elapsed[$stage] = [long]$elapsed[$stage] + ($event.at - $at) }
        $stage = $event.stage
        $at = $event.at
        $reason = $event.PSObject.Properties['reason']
    }
    if (!$stage) { return }
    $done = $stage -in 'released','identical','error','paused','blocked','failed'
    $running = $false
    if (-not $done) {
        try {
            $process = [Diagnostics.Process]::GetProcessById([int]$controller)
            try { $running = $process.ProcessName -eq 'bun' -and ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() -le [long]$start }
            finally { $process.Dispose() }
        } catch [ArgumentException] { $running = $false }
    }
    $end = if ($running) { $now } else { $at }
    $status = [ordered]@{ version = $version; stage = $stage; running = $running; interrupted = !$done -and !$running;
        startedAt = [long]$start; stageStartedAt = $at; elapsedMs = $end - [long]$start; stageMs = $end - $at; completedMs = $elapsed }
    if ($reason -and $reason.Value -is [string] -and $reason.Value -cmatch '\A[a-z][a-z0-9.-]{0,62}\z' -and
        $reason.Value -notmatch '^(?:sk-|bearer|github-|gh[pousr]-)') { $status.delay = $reason.Value }
    if ($status.interrupted) { $status.delay = 'controller-interrupted' }
    return $status
}

function Get-WatchStatus([string]$Root) {
    $statusData = [ordered]@{ root = $Root; taskName = $script:TaskName; installed = $false; taskError = $null; taskState = $null;
        taskInfo = $null; config = $false; watcher = $false; configPath = $null; watcherPath = $null; acceptedSha = $null;
        paused = (Test-WatchPause $Root); state = $null; stateInvalid = $false }
    try {
        $task = Get-RootTask
        if ($Orca -or $task) {
            if ($task) { $statusData.taskState = [string]$task.State }
            $binding = Get-WatchBinding $Root $task -ForOrca:$Orca
            $statusData.installed = $true
            $statusData.config = $true
            $statusData.watcher = $true
            $statusData.configPath = $binding.ConfigPath
            $statusData.watcherPath = $binding.WatcherPath
            $statusData.acceptedSha = $binding.Config.acceptedSha
            [void](Get-ToolEnvironment $binding.Config)
            if ($task) {
                $info = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $script:TaskName -ErrorAction Stop
                $statusData.taskInfo = @{ lastRunTime = [string]$info.LastRunTime; lastTaskResult = [int]$info.LastTaskResult; nextRunTime = [string]$info.NextRunTime }
            }
        }
    } catch { $statusData.taskError = Get-WatchError $_ }
    $path = [IO.Path]::Combine($Root, 'local-state.json')
    if ([IO.File]::Exists($path)) {
        try {
            Assert-PlainPath $path
            if ([IO.FileInfo]::new($path).Length -gt 4096) { throw 'size' }
            $state = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path))
            if ($state.schemaVersion -ne 1) { throw 'schema' }
            $statusData.state = Select-PublicFields $state -State
        } catch { $statusData.stateInvalid = $true }
    }
    try { $statusData.progress = Get-ReleaseProgress $Root }
    catch { $statusData.progressInvalid = $true }
    if ($statusData.state -and $statusData.state.Contains('retryAt')) {
        $statusData.retryInMs = [Math]::Max([long]0, [long]$statusData.state.retryAt - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    }
    return $statusData
}

function Add-WatchLog([string]$Root, $Result) {
    $log = [IO.Path]::Combine($Root, 'watch.log')
    if ([IO.File]::Exists($log)) {
        Assert-PlainPath $log
        if ([IO.FileInfo]::new($log).Length -ge 1048576) {
            if ([IO.File]::Exists($log + '.1')) { Assert-PlainPath ($log + '.1'); [IO.File]::Delete($log + '.1') }
            [IO.File]::Move($log, $log + '.1')
        }
    }
    $entry = [ordered]@{ ts = [DateTime]::UtcNow.ToString('o') }
    foreach ($key in $Result.Keys) { $entry[$key] = $Result[$key] }
    [IO.File]::AppendAllText($log, ((ConvertTo-Json -InputObject $entry -Compress) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
}

function Get-WatchError($Record) {
    $code = $Record.Exception.Message
    if ($code -cin @('watch-config-invalid','snapshot-invalid','watch-not-installed','scheduled-tasks-unavailable','scheduler-conflict','orca-pin-invalid','orca-generation-mismatch',
        'scheduled-task-ownership-conflict','maintenance-token-forbidden','maintenance-pause-invalid','localappdata-unavailable','path-invalid','tool-invalid',
        'tool-shadowed','controller-start-failed','controller-timeout','controller-output-invalid','local-cache-key-invalid','mode-conflict')) { return $code }
    return 'watch-failed'
}

function Invoke-Watch {
    $locks = [Collections.Generic.Stack[Threading.Mutex]]::new()
    $readLocks = [Collections.Generic.Stack[IO.FileStream]]::new()
    try {
        if ($InstallationId -and (-not $Orca -or $Commands -or $InstallationId -cnotmatch '\A[a-f0-9]{32}\z')) { throw 'mode-conflict' }
        if (($Status -and ($DryRun -or $Once -or $RetryBlocked)) -or ($DryRun -and $RetryBlocked) -or
            (($Precheck -or $Commands) -and (-not $Orca -or $Status -or $DryRun -or $Once -or $RetryBlocked -or ($Commands -and $Precheck))) -or
            ($Orca -and -not ($Precheck -or $Commands -or $Once -or $Status -or $DryRun))) { throw 'mode-conflict' }
        if ($Commands) { ConvertTo-Json -InputObject (Get-OrcaCommands) -Compress; exit 0 }
        if ($Precheck) {
            $DryRun = $true
            $script:ControllerTimeoutMs = 150000 # Budget for cleanup within the 240 s Orca precheck.
        }
        $root = Get-WatchRoot
        if ($Status) { ConvertTo-Json -InputObject (Get-WatchStatus $root) -Depth 4 -Compress; exit 0 }
        # All new ticks and switches share a cross-session lock. Take the old per-session lock
        # too so a running pre-migration watcher can finish without a concurrent switch.
        foreach ($name in @((Get-MutexName $root -CrossSession), (Get-MutexName $root))) {
            $mutex = [Threading.Mutex]::new($false, $name)
            try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
            if (-not $locked) { $mutex.Dispose(); break }
            $locks.Push($mutex)
        }
        if ($locks.Count -lt 2) { $result = @{ decision = 'busy'; exitCode = 0 } }
        else {
            $exists = [IO.Directory]::Exists($root)
            if ($exists) { Assert-PlainPath $root }
            try {
                if (Test-WatchPause $root) { $result = @{ decision = 'paused'; exitCode = 0 } }
                else {
                    if (Test-Path Env:MAINTENANCE_GH_TOKEN) { throw 'maintenance-token-forbidden' }
                    $binding = Get-WatchBinding $root (Get-RootTask) -ForOrca:$Orca -ReadLocks $readLocks
                    if (-not $binding -and -not $DryRun) { throw 'watch-not-installed' }
                    if (($Orca -or $PSScriptRoot.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) -and
                        (-not $binding -or $binding.WatcherPath -ne $PSCommandPath)) { throw 'watch-not-installed' }
                    $result = Invoke-Controller $root $binding $readLocks
                }
            } catch { $result = @{ decision = Get-WatchError $_; exitCode = 1 } }
            if (-not $DryRun -and $exists) { Add-WatchLog $root $result }
        }
    } catch { $result = @{ decision = Get-WatchError $_; exitCode = 1 } }
    finally {
        while ($readLocks.Count) { $readLocks.Pop().Dispose() }
        while ($locks.Count) { $mutex = $locks.Pop(); $mutex.ReleaseMutex(); $mutex.Dispose() }
    }
    $result.dryRun = [bool]$DryRun
    ConvertTo-Json -InputObject $result -Compress
    if ($Precheck -and $result.decision -ne 'mode-conflict') {
        # Orca treats every nonzero exit as a silent skip, even a failed precheck.
        if ($result.exitCode -ne 0) { [Console]::Error.WriteLine('WARN: orca-precheck-failed') }
        elseif ($result.decision -cin 'no-work','paused','busy','cooldown') { exit 1 }
        exit 0
    }
    exit $result.exitCode
}

if ($MyInvocation.InvocationName -ne '.') { Invoke-Watch }
