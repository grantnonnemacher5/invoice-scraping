# usage: .\exec\delete_files.ps1 -directory ".\pdfs\ConEdison" -fileNames @("ConEdison_79962040006_20240719.pdf", "ConEdison_15105150005_20240712.pdf", "ConEdison_74735320009_20240717.pdf")
param (
    [Parameter(Mandatory=$true)]
    [string]$directory,
    [Parameter(Mandatory=$true)]
    [string[]]$fileNames
)

$bucketName = 'energyprint-production'

$s3Dir = Split-Path -Path $directory -Leaf

$keyPrefix = "bill_cache/invoyage/ongoing/$s3Dir/"

# Loop through each file and delete it if it exists
foreach ($fileName in $fileNames) {
    $filePath = Join-Path -Path $directory -ChildPath $fileName
    if (Test-Path -Path $filePath) {
        Remove-Item -Path $filePath -Force
        Write-Output "Deleted file: $filePath"
    } else {
        Write-Output "File not found: $filePath"
    }

    $s3Key = $keyPrefix + $fileName
    Write-Output $s3Key
    # Remove-S3Object -BucketName $bucketName -Key $s3Key
}