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

$files = Get-ChildItem -Filter "AtmosEnergy-fr5300*"

$files | % {
    $originalPdf = $_ 
    $dateString = $originalPdf -replace '.*-(\d{8})\.pdf', '$1'

    $totalPages = Get-PdfPageCount -PdfPath $originalPdf
    $trimmedPdf = "trimmed_$originalPdf"

    pdftk $originalPdf cat "3-$totalPages" output $trimmedPdf # We don't want the first 4 pages, they're summary data

    $trimmedTotalPages = Get-PdfPageCount -PdfPath $trimmedPdf

    $chunkSize = 3

    for ($startPage = 1; $startPage -le $trimmedTotalPages; $startPage += $chunkSize) {
        $endPage = $startPage + $chunkSize - 1

        if ($endPage -gt $trimmedTotalPages) {
            $endPage = $trimmedTotalPages
        }

        if (-not (Test-Path -Path $dateString)) {
            # Create the directory
            New-Item -Path $dateString -ItemType Directory
        }

        $chunkFile = "AtmosEnergy_fr5300_${dateString}_chunk_${startPage}_to_${endPage}.pdf"
        pdftk $trimmedPdf cat "$startPage-$endPage" output $chunkFile

        if (($endPage - $startPage) -eq 2) {
            $finalChunkFile = "$datestring/final_${chunkFile}"
            pdftk $chunkFile cat "1-2" output $finalChunkFile
            Remove-Item $chunkFile
        } else {
            Write-Output "Something seems wrong, the file lengths did not cut evenly."
        }
    }

}
