#Requires -Version 5.1
<#
.SYNOPSIS
    Local hourly tick for the hosted omp-settings-ru maintenance pipeline.

.DESCRIPTION
    One tick decides whether the hosted `upstream-watch` pipeline has anything to do and, if it
    does, dispatches it once. The watcher never picks a release version, never reruns, merges,
    tags or publishes: it only reads accepted `main` state, the npm registry and the owned pull
    requests, and asks the hosted pipeline to look.

    A durable block — the last completed run on the current `main` recording a nonretryable
    `blocked` outcome — stops dispatch until a human intervenes.

    Decisions (also printed as one JSON line):
        busy                      another tick of the same runtime root holds its mutex; exit 0
        workflow-disabled         upstream-watch is not active; exit 0
        paused                    MAINTENANCE_PAUSED=true; exit 0
        active-run                a run of upstream-watch is queued/running; exit 0
        no-work                   published state already equals the registry window; exit 0
        blocked                   the last completed run on this base ended nonretryably; exit 0
        cooldown                  a run or a previous intent is younger than 60 minutes; exit 0
        dispatched                one dispatch was accepted; exit 0
        dispatch                  dry run: a dispatch would be sent; exit 0
        <error code>              read/auth/dispatch failure; exit 1

    Runtime copy, config, state and log live in
    %LOCALAPPDATA%\omp-settings-ru\maintenance and are written by
    scripts/install-maintenance-watch.ps1. The mutable checkout is never executed from a task.

    The mutex that serializes ticks is named after the watch root, so an isolated runtime directory
    (a test fixture, another profile) never contends with the real scheduled task, while two ticks of
    the same root still run one at a time.

    OMP_WATCH_PRINT_MUTEX=1 prints the mutex name this root uses as one JSON line and exits 0 without
    touching the network, the state or the log; the end-to-end tests use it to address that mutex.

.PARAMETER Once
    Run exactly one tick. This is the only tick mode and the default.

.PARAMETER DryRun
    Read-only: GET requests only, no state, no log, no dispatch, no task changes.

.PARAMETER Status
    Prints local state and scheduled-task status. No network writes.
#>
[CmdletBinding()]
param(
    [switch]$Once,
    [switch]$DryRun,
    [switch]$Status
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# The tick prints one JSON line. Windows PowerShell 5.1 otherwise encodes redirected stdout with the
# console code page, which would corrupt paths that contain non-ASCII characters.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$script:TaskName = 'omp-settings-ru-upstream-watch'
$script:LogLimitBytes = 1048576
$script:CooldownMinutes = 60
$script:RegistryLimitBytes = 33554432
$script:RegistryTimeoutMs = 30000
$script:GhTimeoutMs = 30000
$script:GhDrainTimeoutMs = 5000
$script:StablePattern = '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$'
$script:GhPath = $null
$script:StateInvalid = $false
$script:ActiveRunStatuses = @('queued', 'in_progress', 'waiting', 'pending', 'requested')

function Get-WatchRoot {
    $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
    if ([string]::IsNullOrWhiteSpace($localAppData)) { throw 'localappdata-unavailable' }
    return [IO.Path]::Combine($localAppData, 'omp-settings-ru', 'maintenance')
}

# The mutex is scoped per watch root: an isolated runtime directory must not contend with the real
# scheduled task, while two ticks of one root still serialize. Hashing the root keeps the name short,
# free of path separators and independent of the console encoding (roots may contain Cyrillic).
function Get-MutexName {
    param([string]$Root)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root)) }
    finally { $sha.Dispose() }
    $hex = ([BitConverter]::ToString($digest) -replace '-', '').ToLowerInvariant()
    return 'Local\omp-settings-ru-maintenance-' + $hex.Substring(0, 16)
}

function Get-PropertyValue {
    param($InputObject, [string]$Name)
    if ($null -eq $InputObject) { return }
    if ($InputObject -is [System.Collections.IDictionary]) {
        if ($InputObject.Contains($Name)) { Write-Output -NoEnumerate $InputObject[$Name] }
        return
    }
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return }
    # -NoEnumerate keeps an empty JSON array distinguishable from a missing field.
    Write-Output -NoEnumerate $property.Value
}

function Get-WatchCode {
    param($ErrorRecord)
    $message = ''
    if ($null -ne $ErrorRecord) {
        if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { $message = [string]$ErrorRecord.Exception.Message }
        else { $message = [string]$ErrorRecord }
    }
    if ([string]::IsNullOrEmpty($message) -or $message.Length -gt 120) { return 'unexpected-failure' }
    if ($message -match '^[a-z][a-z0-9-]*(:[A-Za-z0-9._-]+)?$') { return $message }
    return 'unexpected-failure'
}

function Get-HttpStatus {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return $null }
    if ($Text -match 'HTTP\s+([1-5][0-9][0-9])') { return $Matches[1] }
    return $null
}

function Protect-WatchText {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $sanitized = [regex]::Replace($Text, '(gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)', '[redacted]')
    $sanitized = [regex]::Replace($sanitized, '(?i)(bearer\s+)[^\s"]+', '$1[redacted]')
    if ($sanitized.Length -gt 2000) { $sanitized = $sanitized.Substring(0, 2000) }
    return $sanitized
}

function Read-WatchConfig {
    param([string]$Root)
    $path = [IO.Path]::Combine($Root, 'config.json')
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'watch-config-missing' }
    $value = $null
    try { $value = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) } catch { throw 'watch-config-invalid' }
    if ($null -eq $value -or $value -is [System.Array]) { throw 'watch-config-invalid' }
    $names = @($value.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
    $expected = @('branch', 'gh', 'registry', 'repository', 'schemaVersion', 'workflow')
    if (($names -join ',') -ne ($expected -join ',')) { throw 'watch-config-invalid' }
    if ((Get-PropertyValue $value 'schemaVersion') -ne 1) { throw 'watch-config-invalid' }
    $repository = [string](Get-PropertyValue $value 'repository')
    if ($repository -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$') { throw 'watch-config-invalid' }
    $branch = [string](Get-PropertyValue $value 'branch')
    if ($branch -ne 'main') { throw 'watch-config-invalid' }
    $workflow = [string](Get-PropertyValue $value 'workflow')
    if ($workflow -ne 'upstream-watch.yml') { throw 'watch-config-invalid' }
    $registry = [string](Get-PropertyValue $value 'registry')
    $uri = $null
    if (-not [Uri]::TryCreate($registry, [UriKind]::Absolute, [ref]$uri)) { throw 'watch-config-invalid' }
    if ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https') { throw 'watch-config-invalid' }
    $gh = [string](Get-PropertyValue $value 'gh')
    if ([string]::IsNullOrWhiteSpace($gh)) { throw 'gh-not-found' }
    if (-not (Test-Path -LiteralPath $gh -PathType Leaf)) { throw 'gh-not-found' }
    return [pscustomobject]@{
        Repository = $repository
        Branch = $branch
        Workflow = $workflow
        Registry = $registry.TrimEnd('/')
        Gh = $gh
    }
}

function Read-WatchState {
    param([string]$Root)
    $path = [IO.Path]::Combine($Root, 'state.json')
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    $value = $null
    try { $value = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) } catch { $value = $null }
    if ($null -eq $value -or $value -is [System.Array] -or (Get-PropertyValue $value 'schemaVersion') -ne 1) {
        $script:StateInvalid = $true
        return $null
    }
    return $value
}

function Save-WatchState {
    param([string]$Root, $State)
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { New-Item -ItemType Directory -Path $Root -Force | Out-Null }
    $path = [IO.Path]::Combine($Root, 'state.json')
    $temp = [IO.Path]::Combine($Root, 'state.json.tmp')
    $json = ConvertTo-Json -InputObject $State -Depth 4
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($temp, $json + [Environment]::NewLine, $encoding)
    Move-Item -LiteralPath $temp -Destination $path -Force
}

function Add-WatchLog {
    param([string]$Root, [string]$Decision, [hashtable]$Fields)
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { New-Item -ItemType Directory -Path $Root -Force | Out-Null }
    $path = [IO.Path]::Combine($Root, 'watch.log')
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        $length = (Get-Item -LiteralPath $path).Length
        if ($length -ge $script:LogLimitBytes) {
            Move-Item -LiteralPath $path -Destination ([IO.Path]::Combine($Root, 'watch.log.1')) -Force
        }
    }
    $entry = [ordered]@{
        ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        decision = $Decision
    }
    foreach ($key in @($Fields.Keys | Sort-Object)) {
        $value = $Fields[$key]
        if ($null -ne $value) { $entry[$key] = $value }
    }
    $line = Protect-WatchText (ConvertTo-Json -InputObject $entry -Depth 4 -Compress)
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::AppendAllText($path, $line + [Environment]::NewLine, $encoding)
}

# ProcessStartInfo takes one command line string on Windows PowerShell 5.1, so every argument is
# quoted by the CommandLineToArgvW rules: backslashes double only before a quote or at the end of a
# quoted value, which keeps paths with spaces, Unicode and trailing separators intact.
function ConvertTo-ProcessArgument {
    param([string]$Argument)
    if ([string]::IsNullOrEmpty($Argument)) { return '""' }
    if ($Argument -notmatch '[\s"]') { return $Argument }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append([char]'"')
    $slashes = 0
    foreach ($character in $Argument.ToCharArray()) {
        if ($character -eq [char]'\') { $slashes++; continue }
        if ($character -eq [char]'"') {
            [void]$builder.Append([char]'\', ($slashes * 2) + 1)
            [void]$builder.Append([char]'"')
            $slashes = 0
            continue
        }
        if ($slashes -gt 0) { [void]$builder.Append([char]'\', $slashes); $slashes = 0 }
        [void]$builder.Append($character)
    }
    if ($slashes -gt 0) { [void]$builder.Append([char]'\', $slashes * 2) }
    [void]$builder.Append([char]'"')
    return $builder.ToString()
}

# taskkill /T walks the owned tree only while the root still exists; once the root exits, Windows
# no longer knows the ancestry and only the direct Kill fallback remains. Bound taskkill's own
# execution and both redirected pipes so cleanup cannot outlive the tick. It addresses one captured
# PID only: no process-name matching and no broad kill.
function Stop-OwnedProcessTree {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return }
    $process = $null
    try {
        $systemRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
        if ([string]::IsNullOrWhiteSpace($systemRoot)) { return }
        $taskkill = [IO.Path]::Combine($systemRoot, 'System32', 'taskkill.exe')
        if (-not (Test-Path -LiteralPath $taskkill -PathType Leaf)) { return }
        $start = New-Object System.Diagnostics.ProcessStartInfo
        $start.FileName = $taskkill
        $start.Arguments = (@('/PID', [string]$ProcessId, '/T', '/F') | ForEach-Object { ConvertTo-ProcessArgument ([string]$_) }) -join ' '
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $start
        if (-not $process.Start()) { return }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($script:GhDrainTimeoutMs)) {
            try { $process.Kill() } catch { }
            [void]$process.WaitForExit($script:GhDrainTimeoutMs)
        }
        try { [void]$stdout.Wait($script:GhDrainTimeoutMs) } catch { }
        try { [void]$stderr.Wait($script:GhDrainTimeoutMs) } catch { }
    }
    catch { }
    finally {
        if ($null -ne $process) { $process.Dispose() }
    }
}

function Invoke-GhRaw {
    param([Parameter(Mandatory = $true)][string[]]$GhArguments)
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $process = $null
    try {
        $fileName = $script:GhPath
        $arguments = New-Object System.Collections.ArrayList
        # CreateProcess cannot start a .ps1 directly; a script tool runs on this Windows PowerShell
        # host. The installed gh is a native executable and takes the direct path.
        if ([IO.Path]::GetExtension($script:GhPath) -ieq '.ps1') {
            $fileName = [IO.Path]::Combine($PSHOME, 'powershell.exe')
            [void]$arguments.Add('-NoProfile')
            [void]$arguments.Add('-NonInteractive')
            [void]$arguments.Add('-File')
            [void]$arguments.Add($script:GhPath)
        }
        foreach ($ghArgument in $GhArguments) { [void]$arguments.Add([string]$ghArgument) }
        $start = New-Object System.Diagnostics.ProcessStartInfo
        $start.FileName = $fileName
        $start.Arguments = (@($arguments | ForEach-Object { ConvertTo-ProcessArgument ([string]$_) }) -join ' ')
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $encoding = New-Object System.Text.UTF8Encoding($false)
        $start.StandardOutputEncoding = $encoding
        $start.StandardErrorEncoding = $encoding
        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $start
        if (-not $process.Start()) { throw 'github-command-failed' }
        $ownedId = 0
        try { $ownedId = [int]$process.Id } catch { }

        # Both pipes drain on the thread pool while the tick waits, so a chatty command cannot fill
        # the buffer and deadlock against its own reader.
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $timedOut = -not $process.WaitForExit($script:GhTimeoutMs)
        if ($timedOut) {
            # Windows PowerShell 5.1 has no Kill(tree) overload. While the owned root is alive,
            # taskkill walks its descendants; the direct Kill remains the bounded fallback.
            $rootAlive = $false
            try { $rootAlive = -not $process.HasExited } catch { }
            if ($rootAlive) { Stop-OwnedProcessTree -ProcessId $ownedId }
            try { $process.Kill() } catch { }
            [void]$process.WaitForExit($script:GhDrainTimeoutMs)
        }
        $out = ''
        $err = ''
        $drained = $true
        try {
            if ($stdout.Wait($script:GhDrainTimeoutMs)) { $out = [string]$stdout.Result }
            else { $drained = $false }
        }
        catch { $drained = $false; $out = '' }
        try {
            if ($stderr.Wait($script:GhDrainTimeoutMs)) { $err = [string]$stderr.Result }
            else { $drained = $false }
        }
        catch { $drained = $false; $err = '' }
        # A command whose pipes were not drained is not a success, even when the process exited 0
        # and its partial output is empty.
        if (-not $drained) { $timedOut = $true }
        $code = -1
        if (-not $timedOut) { $code = [int]$process.ExitCode }
        $trim = [char[]]@("`r", "`n")
        return [pscustomobject]@{
            Code = $code
            Stdout = $out.TrimEnd($trim)
            Stderr = $err.TrimEnd($trim)
            TimedOut = [bool]$timedOut
        }
    }
    finally {
        if ($null -ne $process) { $process.Dispose() }
        $ErrorActionPreference = $previousPreference
    }
}

function Invoke-GhApi {
    param([string]$Path, [switch]$Raw, [switch]$AllowNotFound)
    $ghArguments = @('api')
    if ($Raw) { $ghArguments += @('-H', 'Accept:application/vnd.github.raw') }
    $ghArguments += $Path
    $result = Invoke-GhRaw -GhArguments $ghArguments
    if ($result.TimedOut) { throw 'github-command-timeout' }
    if ($result.Code -eq 0) { return $result.Stdout }
    $status = Get-HttpStatus ([string]$result.Stderr + ' ' + [string]$result.Stdout)
    if ($AllowNotFound -and $status -eq '404') { return $null }
    if ($null -ne $status) { throw ('read-failed:' + $status) }
    throw 'github-command-failed'
}

function Get-GhList {
    param([string]$Path, [string]$Key)
    $rows = New-Object System.Collections.ArrayList
    for ($page = 1; $page -le 100; $page++) {
        $separator = '?'
        if ($Path.IndexOf('?') -ge 0) { $separator = '&' }
        $text = Invoke-GhApi -Path ($Path + $separator + 'per_page=100&page=' + $page)
        $document = $null
        try { $document = ConvertFrom-Json -InputObject $text } catch { throw 'github-list-invalid' }
        if ($null -eq $document) { throw 'github-list-invalid' }
        $values = $document
        if ($Key) { $values = Get-PropertyValue $document $Key }
        if ($null -eq $values) { throw 'github-list-invalid' }
        $items = @($values)
        foreach ($item in $items) {
            if ($null -eq $item -or $item -is [string] -or $item -is [ValueType] -or $item -is [System.Array]) { throw 'github-list-invalid' }
            [void]$rows.Add($item)
        }
        if ($items.Count -lt 100) { return $rows.ToArray() }
    }
    throw 'github-pagination-exhausted'
}

function Read-RemoteFile {
    param([string]$Repository, [string]$Path, [string]$Ref)
    return Invoke-GhApi -Path ('repos/{0}/contents/{1}?ref={2}' -f $Repository, $Path, $Ref) -Raw
}

function Get-RegistryPackument {
    param([string]$Registry)
    $uri = $Registry + '/@oh-my-pi%2Fpi-coding-agent'
    $request = $null
    try { $request = [System.Net.HttpWebRequest]::Create($uri) } catch { throw 'registry-unavailable' }
    $request.Method = 'GET'
    $request.Timeout = $script:RegistryTimeoutMs
    $request.ReadWriteTimeout = $script:RegistryTimeoutMs
    $request.AllowAutoRedirect = $false
    $request.UserAgent = 'omp-settings-ru-maintenance-watch'
    $request.Accept = 'application/json'
    $response = $null
    try { $response = $request.GetResponse() }
    catch [System.Net.WebException] {
        $webResponse = $_.Exception.Response
        if ($null -ne $webResponse) {
            $status = [int]$webResponse.StatusCode
            if ($status -ge 300 -and $status -lt 400) { throw 'registry-redirect-forbidden' }
            throw ('registry-unavailable:' + $status)
        }
        throw 'registry-unavailable'
    }
    try {
        $stream = $response.GetResponseStream()
        $buffer = New-Object byte[] 65536
        $chunks = New-Object System.IO.MemoryStream
        $total = 0
        while ($true) {
            $read = $stream.Read($buffer, 0, $buffer.Length)
            if ($read -le 0) { break }
            $total = $total + $read
            if ($total -gt $script:RegistryLimitBytes) { throw 'registry-response-too-large' }
            $chunks.Write($buffer, 0, $read)
        }
        $text = [Text.Encoding]::UTF8.GetString($chunks.ToArray())
        $value = $null
        try { $value = ConvertFrom-Json -InputObject $text } catch { throw 'registry-window-invalid' }
        if ($null -eq $value) { throw 'registry-window-invalid' }
        return $value
    }
    finally { $response.Close() }
}

function Sort-Versions {
    param([string[]]$Versions)
    $ordered = @($Versions | Sort-Object -Property @{ Expression = {
                $parts = $_ -split '\.'
                '{0:D10}.{1:D10}.{2:D10}' -f [int]$parts[0], [int]$parts[1], [int]$parts[2]
            } })
    return $ordered
}

function Compare-StableVersion {
    param([string]$Left, [string]$Right)
    $leftParts = $Left -split '\.'
    $rightParts = $Right -split '\.'
    for ($index = 0; $index -lt 3; $index++) {
        $leftValue = [int]$leftParts[$index]
        $rightValue = [int]$rightParts[$index]
        if ($leftValue -lt $rightValue) { return -1 }
        if ($leftValue -gt $rightValue) { return 1 }
    }
    return 0
}

function Select-StableWindow {
    param($Packument)
    if ($null -eq $Packument) { throw 'registry-window-invalid' }
    if ($Packument -is [System.Array] -or $Packument -is [string] -or $Packument -is [ValueType]) { throw 'registry-window-invalid' }
    $versions = Get-PropertyValue $Packument 'versions'
    if ($null -eq $versions) { throw 'registry-window-invalid' }
    if ($versions -is [System.Array] -or $versions -is [string] -or $versions -is [ValueType]) { throw 'registry-window-invalid' }
    $stable = New-Object System.Collections.ArrayList
    foreach ($property in $versions.PSObject.Properties) {
        $entry = $property.Value
        if ($null -eq $entry -or $entry -is [System.Array] -or $entry -is [string] -or $entry -is [ValueType]) { throw 'registry-window-invalid' }
        if ($property.Name.Contains('-')) { continue }
        if ($property.Name -notmatch $script:StablePattern) { continue }
        [void]$stable.Add($property.Name)
    }
    $ordered = @(Sort-Versions -Versions @($stable))
    $tags = Get-PropertyValue $Packument 'dist-tags'
    if ($null -eq $tags -or $tags -is [System.Array] -or $tags -is [string] -or $tags -is [ValueType]) { throw 'registry-window-invalid' }
    $latest = Get-PropertyValue $tags 'latest'
    if (-not ($latest -is [string])) { throw 'registry-window-invalid' }
    if ($latest -notmatch $script:StablePattern) { throw 'registry-window-invalid' }
    if ($ordered.Count -eq 0) { throw 'registry-window-invalid' }
    if (-not ($ordered -contains $latest)) { throw 'registry-window-invalid' }
    $take = 3
    if ($ordered.Count -lt $take) { $take = $ordered.Count }
    return @($ordered | Select-Object -Last $take)
}

function Get-WatchTimestamp {
    param($Timestamp)
    if ($Timestamp -is [datetime]) { return $Timestamp.ToUniversalTime() }
    if ($Timestamp -isnot [string] -or [string]::IsNullOrWhiteSpace($Timestamp)) { return }
    $value = [DateTime]::MinValue
    $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
    if ([DateTime]::TryParse($Timestamp, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$value)) { return $value }
}

function Get-ReleaseIdentityFromBody {
    param([string]$Body)
    if ([string]::IsNullOrEmpty($Body)) { return $null }
    $begin = '<!-- omp-maintenance:v1 -->'
    $end = '<!-- /omp-maintenance -->'
    $start = $Body.IndexOf($begin, [StringComparison]::OrdinalIgnoreCase)
    $finish = $Body.IndexOf($end, [StringComparison]::OrdinalIgnoreCase)
    if ($start -lt 0 -and $finish -lt 0) { return $null }
    if ($start -lt 0 -or $finish -lt $start + $begin.Length) { throw 'maintenance-pr-marker-ambiguous' }
    if ($Body.IndexOf($begin, [StringComparison]::Ordinal) -ne $start -or $Body.IndexOf($end, [StringComparison]::Ordinal) -ne $finish -or $Body.IndexOf($begin, $start + $begin.Length, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $Body.IndexOf($end, $finish + $end.Length, [StringComparison]::OrdinalIgnoreCase) -ge 0) { throw 'maintenance-pr-marker-ambiguous' }
    $payloadStart = $start + $begin.Length
    $identity = $null
    try { $identity = ConvertFrom-Json -InputObject ($Body.Substring($payloadStart, $finish - $payloadStart).Trim()) } catch { throw 'maintenance-pr-payload-invalid' }
    $releaseVersion = Get-PropertyValue $identity 'releaseVersion'
    if ($releaseVersion -isnot [string] -or $releaseVersion -notmatch $script:StablePattern) { throw 'maintenance-pr-payload-invalid' }
    return $identity
}

function New-TickDetails {
    return [ordered]@{
        baseSha = $null
        latest = $null
        window = @()
        active = @()
        pin = $null
        reason = $null
        dispatched = $false
    }
}

function New-TickResult {
    param([string]$Decision, [int]$ExitCode, $State, $Details)
    return [pscustomobject]@{ Decision = $Decision; ExitCode = $ExitCode; State = $State; Details = $Details }
}

function Get-OwnedCandidateState {
    param([pscustomobject]$Config, [string]$ControllerLogin)
    $pulls = @(Get-GhList -Path ('repos/{0}/pulls?state=all&sort=updated&direction=desc' -f $Config.Repository))
    $pending = New-Object System.Collections.ArrayList
    foreach ($pull in $pulls) {
        $reference = [string](Get-PropertyValue (Get-PropertyValue $pull 'head') 'ref')
        if (-not $reference.StartsWith('upgrade/omp-')) { continue }
        $mergedAt = Get-PropertyValue $pull 'merged_at'
        if ([string](Get-PropertyValue $pull 'state') -eq 'closed' -and $null -eq $mergedAt) { continue }
        $author = Get-PropertyValue (Get-PropertyValue $pull 'user') 'login'
        $authorType = Get-PropertyValue (Get-PropertyValue $pull 'user') 'type'
        $base = Get-PropertyValue $pull 'base'
        $baseReference = [string](Get-PropertyValue $base 'ref')
        $baseRepository = Get-PropertyValue $base 'repo'
        $headRepository = Get-PropertyValue (Get-PropertyValue $pull 'head') 'repo'
        if ([string](Get-PropertyValue $baseRepository 'full_name') -ne $Config.Repository -or [string](Get-PropertyValue $headRepository 'full_name') -ne $Config.Repository -or [string]$author -ne $ControllerLogin -or [string]$authorType -ne 'User' -or $baseReference -ne 'main') { throw 'maintenance-pr-ownership-conflict' }
        $candidate = [pscustomobject]@{ Ref = $reference; MergeSha = $null; PriorBase = $null }
        if ($null -eq $mergedAt) { [void]$pending.Add($candidate); continue }
        $identity = Get-ReleaseIdentityFromBody -Body ([string](Get-PropertyValue $pull 'body'))
        if ($null -eq $identity) { continue }
        $releaseVersion = $identity.releaseVersion
        $candidate.MergeSha = Get-PropertyValue $pull 'merge_commit_sha'
        $candidate.PriorBase = Get-PropertyValue $identity 'baseSha'
        $releaseText = Invoke-GhApi -Path ('repos/{0}/releases/tags/v{1}' -f $Config.Repository, $releaseVersion) -AllowNotFound
        if ($null -eq $releaseText) { [void]$pending.Add($candidate); continue }
        $release = ConvertFrom-Json -InputObject $releaseText
        $published = $null -ne (Get-PropertyValue $release 'published_at')
        $tagName = [string](Get-PropertyValue $release 'tag_name')
        if ((Get-PropertyValue $release 'draft') -ne $false -or -not $published -or $tagName -ne ('v' + $releaseVersion)) {
            [void]$pending.Add($candidate)
        }
    }
    if ($pending.Count -gt 1) { throw 'multiple-owned-candidates' }
    if ($pending.Count -eq 1) { return $pending[0] }
}

function Get-DispatchGuard {
    param([pscustomobject]$Config, $Runs, [string]$BaseSha, $Candidate)
    if ([string]::IsNullOrEmpty($BaseSha)) { return }
    $priorBase = $null
    if ($null -ne $Candidate -and $Candidate.MergeSha -ceq $BaseSha -and
        $Candidate.PriorBase -is [string] -and $Candidate.PriorBase -cmatch '^[0-9a-f]{40}$' -and $Candidate.PriorBase -cne $BaseSha) {
        $priorBase = $Candidate.PriorBase
    }
    $newest = $null
    $newestAt = $null
    $prior = $null
    $priorAt = $null
    $missingTime = $false
    foreach ($run in @($Runs)) {
        $headSha = [string](Get-PropertyValue $run 'head_sha')
        if ($headSha -cne $BaseSha -and (-not $priorBase -or $headSha -cne $priorBase)) { continue }
        if ([string](Get-PropertyValue $run 'status') -ne 'completed') { continue }
        $at = Get-WatchTimestamp (Get-PropertyValue $run 'created_at')
        if ($null -eq $at) { $missingTime = $true }
        if ($headSha -cne $BaseSha) {
            if ($at -gt $priorAt) { $prior = $run; $priorAt = $at }
            continue
        }
        if ($null -eq $newest) { $newest = $run; $newestAt = $at; continue }
        if ($null -eq $at) { continue }
        if ($null -eq $newestAt -or $at -gt $newestAt) { $newest = $run; $newestAt = $at }
    }
    if ($null -ne $newest) {
        $current = Read-RunGuard $Config $newest $newestAt $BaseSha $Candidate $missingTime
        if ($null -ne $current -and $current.Block) { return $current }
        if ($missingTime -or $priorAt -le $newestAt) { return $current }
    }
    if ($null -ne $prior -and -not $missingTime) {
        return Read-RunGuard $Config $prior $priorAt $BaseSha $Candidate $false
    }
}

function Read-RunGuard {
    param($Config, $newest, $newestAt, $BaseSha, $Candidate, $missingTime)
    $runId = [string](Get-PropertyValue $newest 'id')
    if ($runId -notmatch '^[1-9][0-9]{0,19}$') { return }
    $attempt = [string](Get-PropertyValue $newest 'run_attempt')
    if ([string]::IsNullOrEmpty($attempt)) { $attempt = '1' }
    if ($attempt -notmatch '^[1-9][0-9]{0,5}$') { return }

    # An unavailable artifact keeps the previous dispatch behaviour, but a hung download is not
    # evidence that no block exists: it fails the tick before any new POST.
    $name = 'maintenance-outcome-' + $runId + '-' + $attempt
    $temp = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'omp-maintenance-outcome-' + [Guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $temp -Force | Out-Null
        $download = Invoke-GhRaw -GhArguments @('run', 'download', $runId, '--repo', $Config.Repository, '--name', $name, '--dir', $temp)
        if ($download.TimedOut) { throw 'github-command-timeout' }
        if ($download.Code -ne 0) { return }
        $path = [IO.Path]::Combine($temp, 'maintenance-outcome.json')
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
        $outcome = $null
        try { $outcome = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) } catch { return }
        if ($null -eq $outcome) { return }
        if ([string](Get-PropertyValue $outcome 'outcome') -ceq 'deferred') {
            # Only a successful, fully bound attempt may replace the ordinary POST cooldown.
            if ($null -eq $Candidate -or $missingTime -or
                (Get-PropertyValue $newest 'conclusion') -cne 'success' -or
                (Get-PropertyValue $newest 'event') -cnotin @('schedule', 'workflow_dispatch') -or
                (Get-PropertyValue $newest 'head_branch') -cne $Config.Branch -or
                (Get-PropertyValue $newest 'path') -cne ('.github/workflows/' + $Config.Workflow) -or
                (Get-PropertyValue (Get-PropertyValue $newest 'repository') 'full_name') -ne $Config.Repository -or
                -not (Get-PropertyValue $newest 'run_attempt')) { return }
            $retryAt = Get-PropertyValue $outcome 'retryAt'
            $retryable = Get-PropertyValue $outcome 'retryable'
            $version = Get-PropertyValue $outcome 'candidateVersion'
            $schema = Get-PropertyValue $outcome 'schemaVersion'
            if (($schema -isnot [int] -and $schema -isnot [long]) -or $schema -ne 1 -or
                (Get-PropertyValue $outcome 'baseSha') -cne $newest.head_sha -or
                ($newest.head_sha -cne $BaseSha -and ((Get-PropertyValue $outcome 'stage') -cne 'publish' -or
                    (Get-PropertyValue $outcome 'retrySha') -cne $BaseSha)) -or
                (Get-PropertyValue $outcome 'reason') -cne 'macos-capacity-cooldown' -or
                (Get-PropertyValue $outcome 'stage') -cnotin @('discover', 'publish') -or
                $version -isnot [string] -or $version -notmatch $script:StablePattern -or $Candidate.Ref -cne ('upgrade/omp-' + $version) -or
                $retryable -isnot [bool] -or $retryable -or $null -ne (Get-PropertyValue $outcome 'retryBlocked') -or
                $null -ne (Get-PropertyValue $outcome 'ordinaryFailures') -or
                $retryAt -isnot [long] -or $retryAt -le ([datetimeoffset]$newestAt).ToUnixTimeMilliseconds() -or
                $retryAt -gt [datetimeoffset]::MaxValue.ToUnixTimeMilliseconds()) { return }
            return [pscustomobject]@{ Block = $null; Created = $newestAt; RetryAt = $retryAt; Run = $newest }
        }
        if ($newest.head_sha -cne $BaseSha -or [string](Get-PropertyValue $outcome 'outcome') -ne 'blocked') { return }
        if ((Get-PropertyValue $outcome 'retryable') -ne $false) { return }
        # Only a code travels out of the artifact: the same alphabet the log writer keeps.
        $reason = [string](Get-PropertyValue $outcome 'reason')
        if ($reason -notmatch '^[A-Za-z0-9:._/-]{1,300}$') { return }
        # Hosted discovery already treats these older access denials as retryable.
        if ((Get-PropertyValue $outcome 'schemaVersion') -eq 1 -and
            [string](Get-PropertyValue $outcome 'baseSha') -ceq $BaseSha -and
            [string](Get-PropertyValue $outcome 'stage') -ceq 'translate' -and
            $reason -cin @('model-http-402', 'model-http-403')) { return }
        return [pscustomobject]@{ Block = 'outcome-blocked:' + $reason }
    }
    finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function Invoke-WatchTick {
    param([pscustomobject]$Config, [string]$Root, [bool]$DryRun)
    $script:GhPath = $Config.Gh
    $state = [ordered]@{
        schemaVersion = 1
        lastIntentAt = $null
        lastDispatchAt = $null
        baseSha = $null
        latest = $null
        decision = 'tick'
        lastError = $null
    }
    $details = New-TickDetails

    try {
        if ([Environment]::GetEnvironmentVariable('MAINTENANCE_GH_TOKEN')) { throw 'maintenance-token-forbidden' }

        $previous = Read-WatchState -Root $Root
        $state.lastIntentAt = Get-PropertyValue $previous 'lastIntentAt'
        $state.lastDispatchAt = Get-PropertyValue $previous 'lastDispatchAt'
        $state.baseSha = Get-PropertyValue $previous 'baseSha'
        $state.latest = Get-PropertyValue $previous 'latest'

        $auth = Invoke-GhRaw -GhArguments @('auth', 'status')
        if ($auth.TimedOut) { throw 'github-command-timeout' }
        if ($auth.Code -ne 0) { throw 'gh-auth-failed' }

        $workflowText = Invoke-GhApi -Path ('repos/{0}/actions/workflows/{1}' -f $Config.Repository, $Config.Workflow)
        $workflow = $null
        try { $workflow = ConvertFrom-Json -InputObject $workflowText } catch { throw 'workflow-state-invalid' }
        $workflowState = [string](Get-PropertyValue $workflow 'state')
        if ($workflowState -ne 'active') {
            $state.decision = 'workflow-disabled'
            $details.reason = 'workflow-state-' + $workflowState
            return New-TickResult 'workflow-disabled' 0 $state $details
        }

        $variables = $null
        try { $variables = Get-GhList -Path ('repos/{0}/actions/variables' -f $Config.Repository) -Key 'variables' }
        catch {
            if ((Get-WatchCode $_) -eq 'github-command-timeout') { throw 'github-command-timeout' }
            throw 'maintenance-pause-unreadable'
        }
        $pauseFound = $false
        $pauseValue = $null
        foreach ($variable in @($variables)) {
            if ([string](Get-PropertyValue $variable 'name') -eq 'MAINTENANCE_PAUSED') {
                $pauseFound = $true
                $pauseValue = [string](Get-PropertyValue $variable 'value')
            }
        }
        if ($pauseFound) {
            if ($pauseValue -eq 'true') {
                $state.decision = 'paused'
                return New-TickResult 'paused' 0 $state $details
            }
            if ($pauseValue -ne 'false') { throw 'maintenance-pause-invalid' }
        }

        $runs = @(Get-GhList -Path ('repos/{0}/actions/workflows/{1}/runs' -f $Config.Repository, $Config.Workflow) -Key 'workflow_runs')
        foreach ($run in $runs) {
            if ($script:ActiveRunStatuses -contains [string](Get-PropertyValue $run 'status')) {
                $state.decision = 'active-run'
                return New-TickResult 'active-run' 0 $state $details
            }
        }

        $commitText = Invoke-GhApi -Path ('repos/{0}/commits/{1}' -f $Config.Repository, $Config.Branch)
        $commit = $null
        try { $commit = ConvertFrom-Json -InputObject $commitText } catch { throw 'main-sha-invalid' }
        $baseSha = [string](Get-PropertyValue $commit 'sha')
        if ($baseSha -notmatch '^[0-9a-f]{40}$') { throw 'main-sha-invalid' }
        $details.baseSha = $baseSha

        $package = $null
        try { $package = ConvertFrom-Json -InputObject (Read-RemoteFile -Repository $Config.Repository -Path 'package.json' -Ref $Config.Branch) }
        catch {
            if ((Get-WatchCode $_) -eq 'github-command-timeout') { throw 'github-command-timeout' }
            throw 'accepted-package-invalid'
        }
        $pin = Get-PropertyValue (Get-PropertyValue $package 'devDependencies') '@oh-my-pi/pi-coding-agent'
        if (-not ($pin -is [string]) -or $pin -notmatch $script:StablePattern) { throw 'accepted-pin-invalid' }
        $details.pin = $pin

        $policy = $null
        try { $policy = ConvertFrom-Json -InputObject (Read-RemoteFile -Repository $Config.Repository -Path 'maintenance.config.json' -Ref $Config.Branch) }
        catch {
            if ((Get-WatchCode $_) -eq 'github-command-timeout') { throw 'github-command-timeout' }
            throw 'controller-policy-invalid'
        }
        $controllerLogin = Get-PropertyValue (Get-PropertyValue $policy 'controller') 'controllerLogin'
        if (-not ($controllerLogin -is [string]) -or [string]::IsNullOrWhiteSpace($controllerLogin)) { throw 'controller-policy-invalid' }

        $support = $null
        try { $support = ConvertFrom-Json -InputObject (Read-RemoteFile -Repository $Config.Repository -Path 'test/fixtures/host-snapshots/supported-hosts.json' -Ref $Config.Branch) }
        catch {
            if ((Get-WatchCode $_) -eq 'github-command-timeout') { throw 'github-command-timeout' }
            throw 'supported-hosts-invalid'
        }
        $rows = Get-PropertyValue $support 'versions'
        if ($null -eq $rows -or $rows -is [string] -or $rows -is [ValueType]) { throw 'supported-hosts-invalid' }
        $active = New-Object System.Collections.ArrayList
        foreach ($row in @($rows)) {
            $version = Get-PropertyValue $row 'version'
            if (-not ($version -is [string])) { throw 'supported-hosts-invalid' }
            if ($version -notmatch $script:StablePattern) { throw 'supported-hosts-invalid' }
            [void]$active.Add($version)
        }
        $activeSorted = @(Sort-Versions -Versions @($active))
        $details.active = $activeSorted

        $packument = Get-RegistryPackument -Registry $Config.Registry
        $window = @(Select-StableWindow -Packument $packument)
        $details.window = $window
        $latest = [string](Get-PropertyValue (Get-PropertyValue $packument 'dist-tags') 'latest')
        $details.latest = $latest
        $state.latest = $latest
        $state.baseSha = $baseSha

        $candidate = Get-OwnedCandidateState -Config $Config -ControllerLogin $controllerLogin

        $needsDispatch = $false
        if ($candidate) {
            $needsDispatch = $true
            $details.reason = 'owned-candidate-pending'
        }
        elseif (($activeSorted -join ',') -ne ($window -join ',')) {
            $needsDispatch = $true
            $details.reason = 'support-window-mismatch'
        }
        elseif ((Compare-StableVersion -Left $pin -Right ([string]$window[$window.Count - 1])) -ne 0) {
            $needsDispatch = $true
            $details.reason = 'main-pin-mismatch'
        }

        if (-not $needsDispatch) {
            $state.decision = 'no-work'
            return New-TickResult 'no-work' 0 $state $details
        }

        $guard = Get-DispatchGuard -Config $Config -Runs $runs -BaseSha $baseSha -Candidate $candidate
        if ($null -ne $guard -and $guard.Block) {
            $state.decision = 'blocked'
            $details.reason = $guard.Block
            return New-TickResult 'blocked' 0 $state $details
        }
        $now = [datetimeoffset]::UtcNow
        # State and GitHub creation times have second precision. A new intent must be
        # strictly distinguishable from the one already consumed by this run.
        if ($null -ne $guard -and ($now.ToUnixTimeMilliseconds() -lt $guard.RetryAt -or
            ($now.UtcDateTime - $guard.Created).TotalSeconds -lt 1)) {
            $state.decision = 'cooldown'
            $details.reason = 'macos-capacity-cooldown'
            return New-TickResult 'cooldown' 0 $state $details
        }

        $cutoff = $now.UtcDateTime.AddMinutes(-$script:CooldownMinutes)
        $recent = $false
        foreach ($run in $runs) {
            $created = Get-WatchTimestamp (Get-PropertyValue $run 'created_at')
            if ($created -le $cutoff) { continue }
            if ($null -ne $guard -and ($created -lt $guard.Created -or (Get-PropertyValue $run 'id') -eq $guard.Run.id)) { continue }
            $recent = $true
            break
        }
        if ($recent) {
            $state.decision = 'cooldown'
            $details.reason = 'recent-run'
            return New-TickResult 'cooldown' 0 $state $details
        }
        $intent = Get-WatchTimestamp $state.lastIntentAt
        $sent = Get-WatchTimestamp $state.lastDispatchAt
        if ($null -ne $guard) {
            # The acknowledged POST can straddle GitHub's created_at. Never grant a grace
            # period to a new intent, an unpaired dispatch, or a scheduled run.
            if ($null -ne $intent -and $intent -le $guard.Created -and $sent -gt $guard.Created -and
                $guard.Run.event -ceq 'workflow_dispatch' -and ($sent - $intent).TotalMilliseconds -le $script:GhTimeoutMs) {
                $sent = $null
            }
            if ($guard.Created -gt $cutoff) { $cutoff = $guard.Created }
        }
        if ($intent -gt $cutoff) {
            $state.decision = 'cooldown'
            $details.reason = 'recent-intent'
            return New-TickResult 'cooldown' 0 $state $details
        }
        if ($sent -gt $cutoff) {
            $state.decision = 'cooldown'
            $details.reason = 'recent-dispatch'
            return New-TickResult 'cooldown' 0 $state $details
        }

        $state.lastIntentAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        $state.decision = 'dispatch-intent'
        if ($DryRun) {
            $state.decision = 'dispatch'
            return New-TickResult 'dispatch' 0 $state $details
        }
        Save-WatchState -Root $Root -State $state

        $target = if ($null -ne $guard) { 'upstream-tick.yml' } else { $Config.Workflow }
        $dispatch = Invoke-GhRaw -GhArguments @('workflow', 'run', $target, '--repo', $Config.Repository, '--ref', $Config.Branch)
        if ($dispatch.TimedOut) { throw 'dispatch-uncertain' }
        if ($dispatch.Code -eq 0) {
            $state.lastDispatchAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
            $state.decision = 'dispatched'
            $details.dispatched = $true
            return New-TickResult 'dispatched' 0 $state $details
        }
        $status = Get-HttpStatus ([string]$dispatch.Stderr + ' ' + [string]$dispatch.Stdout)
        if ($null -ne $status) { throw ('dispatch-failed:' + $status) }
        throw 'dispatch-uncertain'
    }
    catch {
        $code = Get-WatchCode $_
        $state.decision = $code
        $state.lastError = $code
        return New-TickResult $code 1 $state $details
    }
}

function Write-WatchOutput {
    param([pscustomobject]$Result, [bool]$IsDryRun, [string]$Root)
    $details = $Result.Details
    $window = @()
    $active = @()
    if ($null -ne $details) {
        $value = Get-PropertyValue $details 'window'
        if ($null -ne $value) { $window = @($value) }
        $value = Get-PropertyValue $details 'active'
        if ($null -ne $value) { $active = @($value) }
    }
    $payload = [ordered]@{
        decision = $Result.Decision
        exitCode = $Result.ExitCode
        dryRun = $IsDryRun
        root = $Root
        baseSha = Get-PropertyValue $details 'baseSha'
        latest = Get-PropertyValue $details 'latest'
        window = $window
        active = $active
        pin = Get-PropertyValue $details 'pin'
        reason = Get-PropertyValue $details 'reason'
        dispatched = [bool](Get-PropertyValue $details 'dispatched')
    }
    Write-Output (ConvertTo-Json -InputObject $payload -Depth 5 -Compress)
}

function Show-WatchStatus {
    param([string]$Root)
    $state = $null
    $statePath = [IO.Path]::Combine($Root, 'state.json')
    if (Test-Path -LiteralPath $statePath -PathType Leaf) {
        try { $state = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($statePath)) } catch { $state = $null }
    }
    $task = $null
    $taskError = $null
    try {
        foreach ($candidate in @(Get-ScheduledTask -ErrorAction Stop)) {
            if ([string]$candidate.TaskName -eq $script:TaskName) { $task = $candidate }
        }
    }
    catch { $taskError = 'scheduled-tasks-unavailable' }
    $taskState = $null
    $taskInfo = $null
    if ($null -ne $task) {
        $taskState = [string]$task.State
        try {
            $info = Get-ScheduledTaskInfo -TaskName $script:TaskName -ErrorAction Stop
            $taskInfo = [ordered]@{
                lastRunTime = [string]$info.LastRunTime
                lastTaskResult = [int]$info.LastTaskResult
                nextRunTime = [string]$info.NextRunTime
            }
        }
        catch { $taskInfo = $null }
    }
    $payload = [ordered]@{
        root = $Root
        taskName = $script:TaskName
        installed = ($null -ne $task)
        taskError = $taskError
        taskState = $taskState
        taskInfo = $taskInfo
        config = (Test-Path -LiteralPath ([IO.Path]::Combine($Root, 'config.json')) -PathType Leaf)
        watcher = (Test-Path -LiteralPath ([IO.Path]::Combine($Root, 'watch.ps1')) -PathType Leaf)
        state = $state
    }
    Write-Output (ConvertTo-Json -InputObject $payload -Depth 6 -Compress)
}

function Invoke-Watch {
    if ($DryRun -and $Status) { Write-Output (ConvertTo-Json -InputObject ([ordered]@{ decision = 'mode-conflict'; exitCode = 1 }) -Compress); exit 1 }
    $root = Get-WatchRoot

    # Test hook: the only way to address the same mutex without duplicating the naming rule in a
    # caller. It prints the name and stops before the network, the state and the log are touched.
    if ([Environment]::GetEnvironmentVariable('OMP_WATCH_PRINT_MUTEX') -eq '1') {
        $payload = [ordered]@{ decision = 'mutex'; mutex = (Get-MutexName -Root $root); root = $root }
        Write-Output (ConvertTo-Json -InputObject $payload -Compress)
        exit 0
    }

    if ($Status) {
        Show-WatchStatus -Root $root
        exit 0
    }

    $mutexName = Get-MutexName -Root $root
    $mutex = New-Object System.Threading.Mutex -ArgumentList $false, $mutexName
    $acquired = $false
    try {
        try { $acquired = $mutex.WaitOne(0) }
        catch [System.Threading.AbandonedMutexException] { $acquired = $true }
        if (-not $acquired) {
            Write-WatchOutput -Result (New-TickResult 'busy' 0 $null (New-TickDetails)) -IsDryRun ([bool]$DryRun) -Root $root
            exit 0
        }

        $result = $null
        try {
            $config = Read-WatchConfig -Root $root
            $result = Invoke-WatchTick -Config $config -Root $root -DryRun ([bool]$DryRun)
        }
        catch {
            $code = Get-WatchCode $_
            $state = [ordered]@{
                schemaVersion = 1
                lastIntentAt = $null
                lastDispatchAt = $null
                baseSha = $null
                latest = $null
                decision = $code
                lastError = $code
            }
            $previous = $null
            try { $previous = Read-WatchState -Root $root } catch { $previous = $null }
            $state.lastIntentAt = Get-PropertyValue $previous 'lastIntentAt'
            $state.lastDispatchAt = Get-PropertyValue $previous 'lastDispatchAt'
            $state.baseSha = Get-PropertyValue $previous 'baseSha'
            $state.latest = Get-PropertyValue $previous 'latest'
            $result = New-TickResult $code 1 $state (New-TickDetails)
        }

        if (-not $DryRun) {
            Save-WatchState -Root $root -State $result.State
            $windowValues = Get-PropertyValue $result.Details 'window'
            $activeValues = Get-PropertyValue $result.Details 'active'
            $fields = @{
                baseSha = Get-PropertyValue $result.Details 'baseSha'
                latest = Get-PropertyValue $result.Details 'latest'
                window = (@($windowValues) -join ',')
                active = (@($activeValues) -join ',')
                reason = Get-PropertyValue $result.Details 'reason'
                exitCode = $result.ExitCode
                stateInvalid = [bool]$script:StateInvalid
            }
            Add-WatchLog -Root $root -Decision $result.Decision -Fields $fields
        }

        Write-WatchOutput -Result $result -IsDryRun ([bool]$DryRun) -Root $root
        exit $result.ExitCode
    }
    finally {
        if ($acquired) { [void]$mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# Dot-sourcing exposes the pure helpers (window selection) without running a tick.
if ($MyInvocation.InvocationName -ne '.') { Invoke-Watch }
