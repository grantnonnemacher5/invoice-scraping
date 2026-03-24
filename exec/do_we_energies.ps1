$s3Dir = 'WeEnergies'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf" -fresh "true"

node .\import\trigger-invoyage-import.js "$s3Dir"