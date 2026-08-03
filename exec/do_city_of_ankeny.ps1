$dayOfWeek = (Get-Date).DayOfWeek

# Check if it's Wednesday
# if ($dayOfWeek -eq 'Wednesday') {
  node .\scrapers\CityOfAnkeny\CityOfAnkeny-scrape-ongoing.js
  $s3Dir = 'CityOfAnkeny'

  .\exec\upload_files.ps1 -localFolder .\pdfs\CityOfAnkeny -scrapeDir $s3Dir -minFileSize 200

  node .\import\trigger-invoyage-import.js $s3Dir
# }
