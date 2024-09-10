$s3Dir = 'Capturis'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing_new.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -minFileSize 2

node .\import\trigger-invoyage-import.js $s3Dir Auto
