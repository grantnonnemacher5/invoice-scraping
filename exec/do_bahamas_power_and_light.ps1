$s3Dir = 'BahamasPowerAndLight'
$currentDate = Get-Date

$day = $currentDate.Day

if ($day -le 7) {
  node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

  .\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

  node .\import\trigger-invoyage-import.js $s3Dir Auto
}