$s3Dir = 'VirginIslandsWaterAndPower'

node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -minFileSize 450

node .\import\trigger-invoyage-import.js $s3Dir Auto
