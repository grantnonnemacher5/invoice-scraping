$s3Dir = 'MustangSpecialUtilityDistrict'
python .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.py

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir Auto