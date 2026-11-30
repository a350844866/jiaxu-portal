# One-time install on the gaming PC (Windows, desktop Antigravity app):
# push Antigravity token usage (numbers only) to the home server every 10 minutes.
#
#   scp jiaxu-home:/data/claude-usage/agy-usage/gaming-install.ps1 $env:TEMP\agy-install.ps1
#   powershell -ExecutionPolicy Bypass -File $env:TEMP\agy-install.ps1
#
# Reads %USERPROFILE%\.gemini\antigravity\conversations\*.db read-only; only record id / time / model id /
# workspace folder name / token counts leave this machine. User-level task, no admin rights needed.
# Uninstall: Unregister-ScheduledTask -TaskName AgyUsagePush -Confirm:$false; remove %USERPROFILE%\.claude\agy-usage
# (ASCII only: Windows PowerShell 5.1 reads BOM-less UTF-8 scripts as the ANSI code page.)
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:USERPROFILE '.claude\agy-usage'
$conv = Join-Path $env:USERPROFILE '.gemini\antigravity\conversations'
$sshHost = 'jiaxu-home'
$taskName = 'AgyUsagePush'

$pyw = (Get-Command pythonw -ErrorAction SilentlyContinue).Source
if (-not $pyw) { throw 'pythonw not found in PATH' }
if (-not (Test-Path $conv)) { Write-Warning "conversation folder not found yet: $conv" }

New-Item -ItemType Directory -Force -Path $dir | Out-Null
$script = Join-Path $dir 'agy_usage_extract.py'
& scp -q -o BatchMode=yes "${sshHost}:/data/claude-usage/agy-usage/agy_usage_extract.py" $script
if ($LASTEXITCODE -ne 0) { throw "scp failed ($LASTEXITCODE)" }

$log = Join-Path $dir 'push.log'
$argLine = '"{0}" --host gaming --conv-dir "{1}" --push {2} --log "{3}"' -f $script, $conv, $sshHost, $log

# First run in the foreground so failures are visible here.
$py = $pyw -replace 'pythonw\.exe$', 'python.exe'
& $py $script --host gaming --conv-dir $conv --push $sshHost --summary
if ($LASTEXITCODE -ne 0) { Write-Warning "first push failed ($LASTEXITCODE); the task will retry every 10 minutes" }

$action = New-ScheduledTaskAction -Execute $pyw -Argument $argLine -WorkingDirectory $env:USERPROFILE
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -Priority 7
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
# PS 5.1: -RepetitionInterval without -RepetitionDuration stores Duration = interval (repeats for 10 minutes, then stops).
# An empty Duration means "indefinitely".
$task = Get-ScheduledTask -TaskName $taskName
$task.Triggers[0].Repetition.Duration = ''
$task.Triggers[0].Repetition.StopAtDurationEnd = $false
$task | Set-ScheduledTask | Out-Null
$xml = [xml](Export-ScheduledTask -TaskName $taskName)
$rep = $xml.Task.Triggers.TimeTrigger.Repetition
if ($rep.Duration) { throw "repetition duration still set: $($rep.Duration)" }
Write-Output "scheduled task $taskName registered (every $($rep.Interval), indefinitely). Log: $log"
