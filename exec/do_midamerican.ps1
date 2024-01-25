python .\scrapers\MidAmericanEnergy\midamericanenergy-scrape-onging.py
$s3Dir = 'MidAmericanEnergy'

.\exec\upload_files.ps1 -localFolder .\pdfs\MidAmericanEnergy -scrapeDir $s3Dir

# node .\import\trigger-invoyage-import.js $s3Dir