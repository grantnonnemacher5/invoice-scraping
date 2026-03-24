node .\scrapers\Amicalola\Amicalola-split-bill.js

$s3Dir = 'Amicalola'

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir