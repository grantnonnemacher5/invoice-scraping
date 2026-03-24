$s3Dir = 'CityOfWarroad'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -minFileSize 0 -scrapeDir $s3Dir -fresh 1

node .\import\trigger-invoyage-import.js $s3Dir