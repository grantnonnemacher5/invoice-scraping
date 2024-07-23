param (
    [Parameter(Mandatory=$true)]
    [string]$directory,
    
    [Parameter(Mandatory=$true)]
    [int]$sizeThresholdKB
)

# Convert size threshold to bytes
$sizeThresholdBytes = $sizeThresholdKB * 1KB

# Get all files in the specified directory
$files = Get-ChildItem -Path $directory -File

# Loop through each file and delete it if its size is below the threshold
foreach ($file in $files) {
    if ($file.Length -lt $sizeThresholdBytes) {
        Remove-Item -Path $file.FullName -Force
        Write-Output "Deleted file: $($file.FullName) with size: $($file.Length / 1KB) KB"
    } else {
        Write-Output "File retained: $($file.FullName) with size: $($file.Length / 1KB) KB"
    }
}