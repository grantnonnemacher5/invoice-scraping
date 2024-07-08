rasdial "epcloud-vnet"

if (-not (Get-PSDrive -Name P -ErrorAction SilentlyContinue)) {
    # If it doesn't exist, map it
    New-PSDrive -Name P -PSProvider FileSystem -Root "\\10.1.1.7\public-migration"
    Write-Host "Drive P: has been mapped to \\10.1.1.7\public-migration."
} else {
    Write-Host "Drive P: already exists."
}

Copy-Item -Verbose -Path "P:\Data Operations\Utility Company Templates" -Destination "C:\src\UtilityCompanyTemplates" -Recurse -Force
scp -i 'C:\src\keys\ep-prod-app2.pem' -r 'C:\src\UtilityCompanyTemplates\Utility Company Templates' 'ubuntu@3.130.108.235:/var/www/ep-api-v1/data_team_templates'

# cd P:
# cd 'Data Operations'
# scp -i 'C:\src\keys\ep-qa-app2.pem' -r '.\Utility Company Templates' 'ubuntu@3.13.66.15:/var/www/ep-api-node/data_team_templates' #qa
# scp -i 'C:\src\keys\ep-prod-app2.pem' -r '.\Utility Company Templates' 'ubuntu@3.130.108.235:/var/www/ep-api-v1/data_team_templates'