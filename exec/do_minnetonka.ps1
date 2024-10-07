$dayOfWeek = (Get-Date).DayOfWeek
$s3Dir = "CityOfMinnetonka"
# Check if it's Wednesday

node .\scrapers\InvoiceCloud\$s3Dir-PayNow.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir

