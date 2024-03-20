node .\scrapers\LDCAviator\LDCAviator-scrape-ongoing.js
$s3Dirs = @('ColumbiaGasOhio','ColumbiaGasPennsylvania','ColumbiaGasVirginia','ColumbiaGasMaryland')

$s3Dirs | % {
  $s3Dir = $_
  .\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir
  node .\import\trigger-invoyage-import.js $s3Dir
}
