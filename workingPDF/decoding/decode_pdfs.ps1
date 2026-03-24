<#
.SYNOPSIS
    Decodes base64-encoded PDF files and saves the real PDF files in a new subdirectory.

.PARAMETER InputDirectory
    The directory containing the base64-encoded .pdf files.

.EXAMPLE
    .\Decode-Base64Pdfs.ps1 -InputDirectory "C:\Reports\Encoded"

    Creates C:\Reports\Encoded\decoded\ and places decoded PDFs there.
#>

[CmdletBinding()]
param (
    [Parameter(Mandatory = $true)]
    [ValidateScript({ Test-Path $_ -PathType Container })]
    [string]$InputDirectory
)

begin {
    $inputDir = Get-Item -LiteralPath $InputDirectory
    $outputDirName = "decoded"
    $outputDir = Join-Path $inputDir.FullName $outputDirName

    # Create output directory if it doesn't exist
    if (-not (Test-Path $outputDir)) {
        New-Item -ItemType Directory -Path $outputDir -ErrorAction Stop | Out-Null
        Write-Host "Created output directory: $outputDir" -ForegroundColor Green
    }
}

process {
    $base64Files = Get-ChildItem -LiteralPath $inputDir.FullName `
                                 -File `
                                 -Filter "*.pdf" `
                                 -ErrorAction Stop

    if ($base64Files.Count -eq 0) {
        Write-Warning "No .pdf files found in $InputDirectory"
        return
    }

    Write-Host "Found $($base64Files.Count) .pdf file(s) to decode" -ForegroundColor Cyan

    foreach ($file in $base64Files) {
        try {
            $base64Content = Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop

            # Remove common line breaks / whitespace that sometimes remains
            $base64Clean = $base64Content -replace '\s+', ''

            # Convert from base64 to bytes
            $bytes = [Convert]::FromBase64String($base64Clean)

            # Build output path
            $outFile = Join-Path $outputDir $file.Name

            # Write decoded bytes as binary
            [System.IO.File]::WriteAllBytes($outFile, $bytes)

            Write-Host "Successfully decoded: $($file.Name) → $outFile" -ForegroundColor Green
        }
        catch [System.FormatException] {
            Write-Error "File $($file.Name) is not valid base64 content: $($_.Exception.Message)"
        }
        catch {
            Write-Error "Failed to process $($file.Name): $($_.Exception.Message)"
        }
    }
}

end {
    Write-Host "`nProcessing complete." -ForegroundColor Cyan
    Write-Host "Decoded files are located in: $outputDir" -ForegroundColor Green
}