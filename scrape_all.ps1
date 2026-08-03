<#
.SYNOPSIS
  Runs the utility scrapers in parallel across N PowerShell windows.

.DESCRIPTION
  Splits the $scrapers list into $Count roughly-equal chunks and launches
  each chunk in its own PowerShell window. Each window stays open after
  completion so you can review output; press Enter to close.

  Edit the $scrapers list below to add, remove, or reorder scrapers.
  Prefix a line with '#' to skip one.

.PARAMETER Count
  Number of parallel windows to spawn. Defaults to 2.

.EXAMPLE
  .\scrape_all.ps1
  Runs in two parallel windows (default).

.EXAMPLE
  .\scrape_all.ps1 -Count 5
  Splits the list into 5 roughly-equal chunks and runs all 5 in parallel.
#>

[CmdletBinding()]
param(
    [int] $Count = 2
)

$ErrorActionPreference = 'Continue'

if ($Count -lt 1) {
    Write-Error "-Count must be at least 1."
    return
}

$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

# All scrapers in order. Prefix a line with '#' to skip that scraper.
$scrapers = @(
    # 'virginia_natural_gas'           # runs first because files mismatch in the middle of the night
    'aep_ohio'
    'alliant_energy'
    'ameren'
    'amicalola'
    'atco_energy'
    'atmos'
    'bahamas_power_and_light'
    'barc'
    'black_hills_energy'
    'blossman_propane'
    'borough_of_ephrata'
    'boscobel_utilities'
    'capturis'
    'ccec'
    'centerpoint'
    'central_arkansas_water'
    'city_of_ames'
    'city_of_ankeny'
    'city_of_atlanta'
    'city_of_baytown'
    'city_of_bentonville'
    'city_of_bloomington'
    'city_of_bremerton'
    'city_of_brighton'
    'city_of_chicago'
    'city_of_corinth'
    'city_of_crystal_lake'
    # 'city_of_durham'
    'city_of_eagan'
    'city_of_el_centro'
    'city_of_evanston'
    'city_of_fargo'
    'city_of_houston'
    'city_of_logan'
    'city_of_minneapolis'
    'city_of_minnetonka'
    'city_of_niles'
    'city_of_regina'
    'city_of_sioux_city'
    'city_of_st_louis'
    'city_of_stockton'
    'city_of_tacoma'
    'city_of_warroad'
    'coa_utilities'
    'columbia'
    'colorado_springs_utilities'
    'comed'
    'comfurt_gas'
    'coned'
    'connecticut_natural_gas'
    'constellation'
    # 'consumers_energy'
    'corn_belt_energy'
    'coserv'
    'denton_county_freshwater_6_7'
    'denton'
    'dewa'
    'direct_energy'
    'dominion_north_carolina_power'
    'dominion_virginia_power'
    'dothan_utilities'
    'dte_energy'
    'duke_energy'                       # not on yet 50
    'ed_staub_and_sons'
    'enbridge_gas_ohio'
    'enbridge_gas_utah'
    'engie_resources'
    'entergy'
    'evergy'
    'eversource'
    'florida_keys_aqueduct_authority'
    # 'fpl'
    # 'french_broad_electric'             # all third - 4th week of month
    # 'georgia_power'
    'greater_minnesota_gas'
    'holyoke_gas_and_electric'
    'hope_gas'
    'hudson_energy'
    'ladwp'
    'lcmua'
    'lincoln_electric_system'
    'lww'
    'metropolitan_st_louis_sewer'
    'michigan_gas_utilities'
    'midamerican'
    'minnesota_energy_resources'
    'mustang'                           # all first of the month
    'national_grid'
    'new_kent'
    'nextera'
    # 'nicor_gas'
    'north_shore_gas'
    'nw_gas'
    'nyseg'
    'orange_and_rockland'
    'paymentus'
    'peoples_gas'
    'pepco'
    'puget_sound_energy'
    'sask_energy'
    'saskpower'
    'seattle_city_light'
    'smarthub'
    'smeco'
    'snopud'
    'spire'
    'sturgeon_bay'
    'suburban_propane'
    'superior_plus_propane'
    'st_johns_county'
    'st_louis_park'
    'tiger_natural_gas'
    'symmetry'
    'tampa_electric'
    'virgin_islands_water_and_power'
    'wasco'
    'washington_gas'                    # Utility killed our access - no guest accounts
    'we_energies'
    'wisconsin_public_service'
    'woodriver_energy'
    'village_of_northbrook'
    'wright_hennepin'
    'wssc'
    'xcel'
    'xpress_bill_pay'
)

$total = $scrapers.Count
if ($total -lt 1) {
    Write-Host "No scrapers to run."
    return
}

# If -Count is larger than the list, cap it so we don't spawn empty windows.
$actualCount = [math]::Min($Count, $total)
if ($actualCount -lt $Count) {
    Write-Host ("Only {0} scrapers available; reducing -Count from {1} to {0}." -f $total, $Count) -ForegroundColor Yellow
}

# --- Split into $actualCount roughly-equal chunks ---------------------------
# The first ($total % $actualCount) chunks get one extra item so we don't lose any.
$chunks    = New-Object 'System.Collections.Generic.List[object]'
$base      = [int][math]::Floor($total / $actualCount)
$remainder = $total % $actualCount
$idx = 0
for ($i = 0; $i -lt $actualCount; $i++) {
    $size = if ($i -lt $remainder) { $base + 1 } else { $base }
    if ($size -le 0) { continue }
    $end  = $idx + $size - 1
    $chunks.Add([string[]]($scrapers[$idx..$end]))
    $idx += $size
}

Write-Host ("Splitting {0} scrapers into {1} parallel windows:" -f $total, $chunks.Count) -ForegroundColor Yellow
for ($i = 0; $i -lt $chunks.Count; $i++) {
    Write-Host ("  Window {0}/{1}: {2} scrapers" -f ($i + 1), $chunks.Count, $chunks[$i].Count) -ForegroundColor Yellow
}

# --- Build a temp .ps1 for each chunk and launch it in its own window --------
function New-ChunkScript {
    param(
        [string[]] $Names,
        [int]      $Index,        # 1-based
        [int]      $TotalChunks,
        [string]   $Root
    )
    $label = "$Index/$TotalChunks"

    $body = @()
    $body += "Set-Location -LiteralPath '$Root'"
    $body += "`$Host.UI.RawUI.WindowTitle = 'Scrapers $label  ($($Names.Count) jobs)'"
    $body += "`$ErrorActionPreference = 'Continue'"
    $body += "`$sw = [System.Diagnostics.Stopwatch]::StartNew()"
    foreach ($n in $Names) {
        $body += ""
        $body += "Write-Host '[$label] === $n ===' -ForegroundColor Cyan"
        $body += "& .\exec\do_$n.ps1"
    }
    $body += ""
    $body += "`$sw.Stop()"
    $body += "Write-Host ('[$label] === ALL DONE in {0:hh\:mm\:ss} ===' -f `$sw.Elapsed) -ForegroundColor Green"
    $body += "Read-Host 'Press Enter to close'"

    $stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
    $tmp   = Join-Path $env:TEMP ("scrape_chunk_{0}_of_{1}_{2}.ps1" -f $Index, $TotalChunks, $stamp)
    Set-Content -LiteralPath $tmp -Value ($body -join "`r`n") -Encoding UTF8
    return $tmp
}

for ($i = 0; $i -lt $chunks.Count; $i++) {
    $file = New-ChunkScript -Names $chunks[$i] -Index ($i + 1) -TotalChunks $chunks.Count -Root $scriptRoot
    Start-Process powershell.exe -ArgumentList @(
        '-NoProfile','-NoExit','-ExecutionPolicy','Bypass','-File', $file
    )
}

Write-Host ("Launched {0} parallel windows." -f $chunks.Count) -ForegroundColor Green
