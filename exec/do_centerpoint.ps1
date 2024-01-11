node .\scrapers\CenterPointEnergy\CenterPointEnergy-scrape-ongoing.js
$s3Dir = 'CenterPointEnergy'

.\exec\upload_files.ps1 -localFolder .\pdfs\CenterPointEnergy -scrapeDir $s3Dir -filter "CenterPointEnergy*.pdf"

node .\import\trigger-invoyage-import.js $s3Dir