node .\scrapers\BanderaElectricCooperative\BanderaElectricCooperative-split-bill.js

$s3Dir = 'BanderaElectricCooperative'

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir