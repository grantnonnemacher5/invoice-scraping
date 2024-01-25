node .\scrapers\WashingtonGas\WashingtonGas-scrape-ongoing.js
$s3Dir = 'WashingtonGas'

.\exec\upload_files.ps1 -localFolder .\pdfs\WashingtonGas -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir Auto