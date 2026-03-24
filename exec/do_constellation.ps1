node .\scrapers\ConstellationEnergy\ConstellationEnergy-scrape-ongoing.js
$s3Dir = 'ConstellationEnergy'

.\exec\upload_files.ps1 -localFolder .\pdfs\ConstellationEnergy -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir