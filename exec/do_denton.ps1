node .\scrapers\DentonMunicipalUtilities\DentonMunicipalUtilities-scrape-ongoing.js
$s3Dir = 'DentonMunicipalUtilities'

.\exec\upload_files.ps1 -localFolder .\pdfs\DentonMunicipalUtilities -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir Auto