node .\scrapers\AtmosEnergy\AtmosEnergy-scrape-ongoing.js
$s3Dir = 'atmos'

.\exec\upload_files.ps1 -localFolder .\pdfs\AtmosEnergy -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir Auto