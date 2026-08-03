$s3Dir = 'ColoradoSpringsUtilities'

node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf" -replace 1

node .\import\trigger-invoyage-import.js "$s3Dir"
