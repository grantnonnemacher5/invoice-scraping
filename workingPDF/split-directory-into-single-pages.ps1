# Split-PDFs.ps1
# Requires pdftk installed and accessible in PATH
# Install pdftk: https://www.pdflabs.com/tools/pdftk-the-pdf-toolkit/

# Define input and output directories
$inputDirectory = "C:\src\energyprint\marvinexport\Fargo\Gerdau"
$outputDirectory = "C:\src\energyprint\marvinexport\Fargo\Gerdau\Pages"

# Ensure output directory exists
if (-not (Test-Path $outputDirectory)) {
    New-Item -ItemType Directory -Path $outputDirectory | Out-Null
}

# Check if pdftk is installed
if (-not (Get-Command pdftk -ErrorAction SilentlyContinue)) {
    Write-Error "pdftk is not installed or not found in PATH. Please install pdftk."
    exit 1
}

# Get all PDF files in the input directory
$pdfFiles = Get-ChildItem -Path $inputDirectory -Filter "*.pdf"

foreach ($pdfFile in $pdfFiles) {
    # Use pdftk to burst the PDF into single pages
    $outputPattern = Join-Path $outputDirectory "$($pdfFile.BaseName)_Page%d.pdf"
    & pdftk $pdfFile.FullName burst output $outputPattern
}

Write-Host "PDF splitting completed. Pages saved to $outputDirectory"