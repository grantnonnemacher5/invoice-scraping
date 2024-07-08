$bucketName = "energyprint-production"

$filesToDelete = @(
    "bill_cache/invoyage/ongoing/BahamasPowerAndLight/filename.pdf",
)

foreach ($file in $filesToDelete) {
    Write-Host "Deleting file: $file"
    Remove-S3Object -BucketName $bucketName -Key $file -Confirm:$false
}