$s3Dir = 'CityOfBloomington'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js
node .\scrapers\$s3Dir\CityOfBloomingtonPayNow-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir
.\exec\upload_files.ps1 -localFolder .\pdfs\CityOfBloomingtonPayNow -scrapeDir $s3Dir
node .\import\trigger-invoyage-import.js $s3Dir 118
 