$s3Dir = 'ConsumersEnergy'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -fresh True

node .\import\trigger-invoyage-import.js $s3Dir