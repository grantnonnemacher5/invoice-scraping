$s3Dir = 'NewKentCountyVA'
node .\scrapers\InvoiceCloud\NewKentCountyVA-PayNow.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf"

node .\import\trigger-invoyage-import.js $s3Dir
