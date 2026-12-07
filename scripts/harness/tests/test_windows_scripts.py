"""Static checks on the Windows supervisor/task scripts (no PowerShell on CT105):
Devon's own rights, hidden, logon + every 5 min, mutex, never SYSTEM/elevated/wake/power."""
import re
from pathlib import Path

W = Path(__file__).resolve().parent.parent / "windows"


def code(name):
    # drop comment lines and <# #> blocks
    t = re.sub(r"<#.*?#>", "", (W / name).read_text(encoding="utf-8"), flags=re.S)
    return "\n".join(l for l in t.splitlines() if not l.strip().startswith("#"))


def test_task_registration_rules():
    t = code("install-harness-task.ps1")
    assert "-LogonType Interactive -RunLevel Limited" in t
    assert "--headless powershell.exe" in t and "conhost.exe" in t
    assert "-AtLogOn" in t and "New-TimeSpan -Minutes 5" in t and "-MultipleInstances IgnoreNew" in t
    assert "'casa-harness'" in t and "IsSystem" in t
    for bad in ("WakeToRun", "Highest", "-UserId SYSTEM", "NT AUTHORITY", "powercfg", "netsh", "New-NetFirewallRule"):
        assert bad not in t, bad


def test_supervisor_rules():
    t = code("harness-supervisor.ps1")
    assert "Local\\casa-harness-supervisor" in t
    assert "'42'" in t and "[math]::Min(300, $delay * 2)" in t
    assert "-m', 'harnessd'" in t and "sync --frozen --no-dev" in t
    assert "Parent-Gone" in t and "Stop-Process" in t
    # adopt only a daemon with exactly this root and port (not a test daemon under <Root>\tmp)
    assert "[regex]::Escape($Root" in t and "-match $OwnRe" in t and "*$Root*" not in t
    for bad in ("powercfg", "SetThreadExecutionState", "WakeToRun", "0.0.0.0"):
        assert bad not in t, bad


def test_installer_rules():
    t = code("install-harness.ps1")
    assert "IsInRole" in t and "throw 'run this from a normal (not elevated) PowerShell" in t
    assert "Invoke-Native $uv @('sync', '--frozen', '--no-dev', '--python', '3.12')" in t
    for bad in ("powercfg", "Set-ExecutionPolicy", "New-NetFirewallRule", "RunAs"):
        assert bad not in t, bad
