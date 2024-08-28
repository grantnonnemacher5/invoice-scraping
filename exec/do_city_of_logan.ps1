$s3Dir = 'CityOfLogan'
python .\scrapers\$s3Dir\$s3Dir-scape-ongoing.py

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf"

node .\import\trigger-invoyage-import.js $s3Dir Auto