$s3Dir = 'NexteraEnergy'
node .\scrapers\$s3Dir\NexteraEnergy-EbillOnline-ongoing.js

.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir -filter "$s3Dir*.pdf" 
node .\import\trigger-invoyage-import.js "$s3Dir"