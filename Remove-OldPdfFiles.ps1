<#
.SYNOPSIS
    Recursively deletes .pdf files older than 60 days in the specified path.

.PARAMETER Path
    The root folder where the search should begin.

.PARAMETER DaysOld
    Number of days to consider a file "old". Default: 60 (≈2 months)

.EXAMPLE
    .\Remove-OldPdfFiles.ps1 -Path "C:\Users\Michael\Documents\Reports"

.EXAMPLE
    .\Remove-OldPdfFiles.ps1 -Path "D:\Archive" -DaysOld 90 -WhatIf
#>

[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [Parameter(Mandatory = $true)]
    [ValidateScript({ Test-Path $_ -PathType Container })]
    [string]$Path,

    [int]$DaysOld = 60
)

# Calculate the cutoff date
$cutoffDate = (Get-Date).AddDays(-$DaysOld)

Write-Host "Looking for .pdf files older than $DaysOld days ($($cutoffDate.ToString('yyyy-MM-dd')))"
Write-Host "Location : $Path"
Write-Host "----------------------------------------"

$filesToDelete = Get-ChildItem -Path $Path `
    -File `
    -Recurse `
    -Filter "*.pdf" `
    -ErrorAction SilentlyContinue `
| Where-Object { $_.LastWriteTime -lt $cutoffDate }

if ($filesToDelete.Count -eq 0) {
    Write-Host "No .pdf files older than $DaysOld days were found." -ForegroundColor Green
    return
}

Write-Host "Found $($filesToDelete.Count) .pdf file(s) older than $DaysOld days" -ForegroundColor Yellow
Write-Host ""

foreach ($file in $filesToDelete) {
    $ageDays = [math]::Round(((Get-Date) - $file.LastWriteTime).TotalDays, 1)
    
    if ($PSCmdlet.ShouldProcess($file.FullName, "Delete file (age: $ageDays days)")) {
        try {
            Remove-Item -Path $file.FullName -Force -ErrorAction Stop
            Write-Host "Deleted: $($file.FullName)" -ForegroundColor DarkGreen
        }
        catch {
            Write-Host "Failed to delete: $($file.FullName)" -ForegroundColor Red
            Write-Host "  $_" -ForegroundColor Red
        }
    }
    else {
        Write-Host "Would delete: $($file.FullName)  (age: $ageDays days)" -ForegroundColor Cyan
    }
}

Write-Host ""
Write-Host "Operation completed." -ForegroundColor DarkGray