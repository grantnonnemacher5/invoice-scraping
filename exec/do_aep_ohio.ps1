$s3Dir = 'AEPOhio'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js
node .\scrapers\$s3Dir\$s3Dir-screenshots-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir 

node .\import\trigger-invoyage-import.js $s3Dir