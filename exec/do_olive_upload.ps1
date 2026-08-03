.\exec\upload_files.ps1 -localFolder "..\..\Olive\intake\pdfs" -scrapeDir "Olive" -minFileSize 2

node .\import\trigger-invoyage-import.js "Olive"
