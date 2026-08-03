$s3Dir = 'TampaElectric'
$s3Dir2 = 'TECOPeoplesGas'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf"
.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir2 -scrapeDir $s3Dir2 -filter "$s3Dir2*.pdf"

node .\import\trigger-invoyage-import.js "$s3Dir"
node .\import\trigger-invoyage-import.js "$s3Dir2"