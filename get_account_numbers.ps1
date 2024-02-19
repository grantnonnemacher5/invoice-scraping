param (
    [Parameter(Mandatory=$true)]
    [string]$localFolder
)


# Get all files in the folder
$files = Get-ChildItem -Path $localFolder

# Loop through each file
$accountNumbers = @()

# Loop through each file
foreach ($file in $files) {
    # Extract the part of the file name after the first underscore
    $acctNum = $file.Name.Split('_')[1]
    
    # Add the found number to the array
    $accountNumbers += $acctNum
}

$accountNumbers