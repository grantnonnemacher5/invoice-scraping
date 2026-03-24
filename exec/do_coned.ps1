$s3Dir = 'ConEdison'
node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js
$s3Dir = 'ConEdison'
.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir