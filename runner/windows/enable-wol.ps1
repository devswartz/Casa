<#
.SYNOPSIS
  Reports (and with -Apply, sets) what Windows controls for Wake-on-LAN from
  sleep, hibernate and shutdown. PROPOSED: never run on homepc yet.

.DESCRIPTION
  Without -Apply it only READS and prints:
    - every physical network adapter: name, Wi-Fi or wired, link state, MAC;
    - each adapter's wake-related advanced properties (Wake on Magic Packet,
      Shutdown Wake-On-Lan / Wake from S5 / WOL & Shutdown Link Speed,
      Energy Efficient Ethernet ...) and its power-management wake flags;
    - `powercfg /devicequerywake_armed` (what may wake the PC now);
    - Fast Startup (HKLM ...\Session Manager\Power HiberbootEnabled) and
      whether hibernate is available (powercfg /a).
  With -Apply (needs an elevated shell, Devon's go-ahead) it changes, for
  WIRED adapters only (Wi-Fi cannot wake from hibernate/shutdown):
    - Wake on Magic Packet, Shutdown Wake-On-Lan / Wake from S5 -> Enabled
      (whichever of those the driver offers; nothing else);
    - "Allow this device to wake the computer" + "Only allow a magic packet";
    - Fast Startup off (HiberbootEnabled = 0).
  BIOS settings (Wake on LAN / Power On By PCI-E on, ErP off) cannot be set
  from Windows: see docs/ops/wake-homepc.md.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\enable-wol.ps1
#>
[CmdletBinding()]
param([switch]$Apply)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Continue'

$wakeProps = 'Wake on Magic Packet|Shutdown Wake|Wake from S5|WOL & Shutdown|Wake on pattern|Wake on Link|Energy Efficient|Green Ethernet|Wake on LAN|WoWLAN|Wake on WLAN'
$enableProps = 'Wake on Magic Packet|Shutdown Wake-On-Lan|Shutdown Wake Up|Wake from S5|Wake on LAN'

if ($Apply) {
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { Write-Error 'enable-wol: -Apply needs an elevated (Administrator) shell; nothing was changed.'; exit 1 }
}

Write-Output '== Network adapters'
$adapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue)
foreach ($a in $adapters) {
  $wifi = ($a.PhysicalMediaType -match '802\.11|Wireless') -or ($a.InterfaceDescription -match 'Wi-?Fi|Wireless|802\.11')
  Write-Output ('{0} | {1} | {2} | {3} | MAC {4}' -f $a.Name, $a.InterfaceDescription, ($(if ($wifi) { 'Wi-Fi' } else { 'wired' })), $a.Status, $a.MacAddress)
  Get-NetAdapterAdvancedProperty -Name $a.Name -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -match $wakeProps } |
    ForEach-Object { Write-Output ('    {0} = {1}' -f $_.DisplayName, $_.DisplayValue) }
  $pm = Get-NetAdapterPowerManagement -Name $a.Name -ErrorAction SilentlyContinue
  if ($pm) { Write-Output ('    WakeOnMagicPacket={0} WakeOnPattern={1} DeviceSleepOnDisconnect={2}' -f $pm.WakeOnMagicPacket, $pm.WakeOnPattern, $pm.DeviceSleepOnDisconnect) }
  if ($Apply -and -not $wifi) {
    Get-NetAdapterAdvancedProperty -Name $a.Name -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -match $enableProps } |
      ForEach-Object {
        $p = $_
        $want = @($p.ValidDisplayValues) | Where-Object { $_ -match '^(Enabled|On)$' } | Select-Object -First 1
        if ($want -and $p.DisplayValue -ne $want) {
          Set-NetAdapterAdvancedProperty -Name $a.Name -DisplayName $p.DisplayName -DisplayValue $want -NoRestart
          Write-Output ('    SET {0}: {1} -> {2}' -f $p.DisplayName, $p.DisplayValue, $want)
        }
      }
    powercfg /deviceenablewake "$($a.InterfaceDescription)" | Out-Null
    Write-Output '    SET armed for wake (powercfg /deviceenablewake)'
  }
}

Write-Output ''
Write-Output '== Devices armed to wake the PC (powercfg /devicequerywake_armed)'
powercfg /devicequerywake_armed

Write-Output ''
Write-Output '== Sleep states available (powercfg /a)'
powercfg /a

Write-Output ''
$key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power'
$hb = (Get-ItemProperty -Path $key -Name HiberbootEnabled -ErrorAction SilentlyContinue)
$hbv = if ($hb) { $hb.HiberbootEnabled } else { '(not set)' }
Write-Output ("== Fast Startup (HiberbootEnabled) = {0}" -f $hbv)
if ($Apply -and $hbv -ne 0) {
  Set-ItemProperty -Path $key -Name HiberbootEnabled -Value 0 -Type DWord
  Write-Output '   SET Fast Startup off (HiberbootEnabled = 0)'
}
if (-not $Apply) { Write-Output ''; Write-Output 'Read only: nothing was changed. -Apply (elevated) sets the wired NICs and Fast Startup; BIOS is separate.' }
