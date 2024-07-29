$dayOfWeek = (Get-Date).DayOfWeek
$s3Dir = "LADepartmentOfWaterAndPower"
# Check if it's Wednesday
if ($dayOfWeek -eq 'Wednesday') {
  node .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.js

  .\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

  node .\import\trigger-invoyage-import.js $s3Dir
}
