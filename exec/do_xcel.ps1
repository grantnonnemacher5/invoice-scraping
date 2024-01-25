python .\scrapers\XcelEnergy\xcelenergy-scrape-ongoing.py
$s3Dir = 'XcelEnergy'

.\exec\upload_files.ps1 -localFolder .\pdfs\XcelEnergy -scrapeDir $s3Dir

# node .\import\trigger-invoyage-import.js $s3Dir