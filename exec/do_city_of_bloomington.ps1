node .\scrapers\CityOfBloomington\CityOfBloomington-scrape-ongoing.js
$s3Dir = 'CityOfBloomington'

.\exec\upload_files.ps1 -localFolder .\pdfs\CityOfBloomington -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir 118
