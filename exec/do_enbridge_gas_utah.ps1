node .\scrapers\EnbridgeGasUtah\EnbridgeGasUtah-scrape-ongoing.js
$s3Dir = 'EnbridgeGasUtah'

.\exec\upload_files.ps1 -localFolder .\pdfs\EnbridgeGasUtah -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir