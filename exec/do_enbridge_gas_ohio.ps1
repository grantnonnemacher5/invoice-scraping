node .\scrapers\EnbridgeGasOhio\EnbridgeGasOhio-scrape-ongoing.js
$s3Dir = 'EnbridgeGasOhio'

.\exec\upload_files.ps1 -localFolder .\pdfs\EnbridgeGasOhio -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir