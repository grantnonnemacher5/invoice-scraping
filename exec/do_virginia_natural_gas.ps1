python .\scrapers\VirginiaNaturalGas\virginianaturalgas-scrape-ongoing.py
$s3Dir = 'VirginiaNaturalGas'

.\exec\upload_files.ps1 -localFolder .\pdfs\VirginiaNaturalGas -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir Auto