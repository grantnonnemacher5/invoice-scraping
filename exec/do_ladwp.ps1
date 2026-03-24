$s3Dir = "LADepartmentOfWaterAndPower"

node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing-new.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir

