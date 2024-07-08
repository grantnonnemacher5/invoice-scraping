# ie .\deskew-pdf.ps1 -localFolder ./pdf-repair

param (
    [Parameter(Mandatory=$true)]
    [string]$localFolder
)

# Define the directory containing the PDF files
$sourceDirectory = $localFolder
$tempDirectory = "C:\src\invoice-scraping\pdf-repair\temp"

# Ensure the temp directory exists
if (-not (Test-Path $tempDirectory)) {
    New-Item -ItemType Directory -Path $tempDirectory
}

# Get all PDF files in the source directory
$pdfFiles = Get-ChildItem $sourceDirectory -Filter *.pdf

foreach ($pdfFile in $pdfFiles) {
    # Define paths for the temporary and output files
    $tempImagePath = Join-Path $tempDirectory ("image-" + $pdfFile.BaseName + "-%d.png")
    $deskewedImagePath = Join-Path $tempDirectory ("deskewed-" + $pdfFile.BaseName + "-%d.png")
    $deskewedPdfPath = Join-Path $pdfFile.DirectoryName ($pdfFile.BaseName + "_deskewed.pdf")

    # Step 1: Convert PDF to Images
    & gswin64c -sDEVICE=pngalpha -o $tempImagePath -r200 $pdfFile.FullName

    # Step 2: Deskew each image
    Get-ChildItem $tempDirectory -Filter "image-$($pdfFile.BaseName)-*.png" | ForEach-Object {
        $outputPath = $_.FullName -replace "image-", "deskewed-"
        # & magick convert $_.FullName -bordercolor White -border 20x20 -deskew 40% $outputPath
        & magick convert $_.FullName -deskew 5% $outputPath # add -contrast to increase contrast
    }

    # Step 3: Recombine Images back into a PDF
    & magick convert (Join-Path $tempDirectory ("deskewed-" + $pdfFile.BaseName + "-*.png")) $deskewedPdfPath

    # Cleanup temp images for the current PDF
    Remove-Item (Join-Path $tempDirectory ("image-" + $pdfFile.BaseName + "-*.png"))
    Remove-Item (Join-Path $tempDirectory ("deskewed-" + $pdfFile.BaseName + "-*.png"))
}

# Optionally, cleanup the temp directory if it's empty
if (-not (Get-ChildItem $tempDirectory)) {
    Remove-Item $tempDirectory
}