# Get the current date
$currentDate = Get-Date

# Extract the day part of the date
$day = $currentDate.Day

if ($day -le 7) {
  Write-Output "It's the first week of the month."
  $s3Dir = 'MustangSpecialUtilityDistrict'

  python .\scrapers\$s3Dir\$s3Dir-scrape-ongoing.py

  .\exec\upload_files.ps1 -localFolder .\pdfs\$s3Dir -scrapeDir $s3Dir

  node .\import\trigger-invoyage-import.js $s3Dir Auto
} else {
    Write-Output "It's not the first week of the month."
}
