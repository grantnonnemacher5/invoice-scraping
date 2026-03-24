node .\scrapers\SangreDeCristo\SangreDeCristo-split-bill.js

 $s3Dir = 'SangreDeCristo'
 
.\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

node .\import\trigger-invoyage-import.js $s3Dir