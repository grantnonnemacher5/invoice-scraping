# usage:
# ./split-fr5300.ps1 

function Get-PdfPageCount {
    param (
        [string]$PdfPath
    )

    $pageCount = pdftk $PdfPath dump_data |
                 Select-String "NumberOfPages" |
                 % { $_ -split ": " } |
                 Select-Object -Last 1

    return [int]::Parse($pageCount)
}

$files = Get-ChildItem -Filter "WorldKinect*"

$files | % {
    $originalPdf = $_ 
    $dateString = $originalPdf -replace '.*-(\d{8})\.pdf', '$1'

    $totalPages = Get-PdfPageCount -PdfPath $originalPdf
    $trimmedPdf = "trimmed_$originalPdf"

    pdftk $originalPdf cat "4-$totalPages" output $trimmedPdf # We don't want the first 4 pages, they're summary data

    $trimmedTotalPages = Get-PdfPageCount -PdfPath $trimmedPdf

    $chunkSize = 1

    for ($startPage = 1; $startPage -le $trimmedTotalPages; $startPage += $chunkSize) {
        $endPage = $startPage + $chunkSize - 1

        if ($endPage -gt $trimmedTotalPages) {
            $endPage = $trimmedTotalPages
        }

        if (-not (Test-Path -Path $dateString)) {
            # Create the directory
            New-Item -Path $dateString -ItemType Directory
        }

        $chunkFile = "WorldKinect_summary_${dateString}_chunk_${startPage}_to_${endPage}.pdf"
        pdftk $trimmedPdf cat "$startPage-$endPage" output $chunkFile
    }

}
