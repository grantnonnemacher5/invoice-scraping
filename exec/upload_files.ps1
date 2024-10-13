# ie .\upload_files.ps1 -localFolder ./atmos -scrapeDir atmos -minFileSize 1024

param (
    [Parameter(Mandatory=$true)]
    [string]$localFolder,
    [Parameter(Mandatory=$true)]
    [string]$scrapeDir,
    [Parameter(Mandatory=$false)]
    [string]$filter = '*.pdf',  # Default filter selects all PDF files
    [Parameter(Mandatory=$false)]
    [int]$minFileSize = 20 
)

& .\exec\delete_small_files.ps1 -directory $localFolder -sizeThresholdKB 5 # delete blank files outright

$bucketName = 'energyprint-production'
# $bucketName = 'energyprint-qa'
$keyPrefix = "bill_cache/invoyage/ongoing/$scrapeDir/"

Write-Host "Finding existing objects..."
$existingObjects = Get-S3Object -BucketName $bucketName -KeyPrefix $keyPrefix
if ($null -eq $existingObjects) {
    Write-Host "Error: Unable to retrieve existing objects. Terminating process."
    exit
}
Write-Host "Found objects: $existingObjects"
if ($existingObjects.Count -gt 0) {
    Write-Host "First existing object key: $($existingObjects[0].Key)"
} else {
    Write-Host "No existing objects found."
}


$localFiles = Get-ChildItem -Path $localFolder -Recurse -Filter $filter | Where-Object { $_.Length -ge $minFileSize * 1024 }
Write-Host "Looking in $localFolder"
foreach ($localFile in $localFiles) {
    Write-Output $localFile
    $key = $keyPrefix + $localFile.Name
    $exists = $existingObjects | Where-Object { $_.Key -eq $key }

    if (-not $exists) {
        Write-Host "Uploading $localFile..."
        Write-S3Object -BucketName $bucketName -Key $key -File $localFile.FullName
    } else {
        Write-Host "$localFile already exists in S3 bucket."
    }
}

Write-Host "Done."
