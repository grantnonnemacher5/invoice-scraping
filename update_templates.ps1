rasdial "epcloud-vnet"

Copy-Item -Path "P:\Data Operations\Utility Company Templates" -Destination "C:\src\UtilityCompanyTemplates" -Recurse -Force
scp -i 'C:\src\keys\ep-prod-app2.pem' -r 'C:\src\UtilityCompanyTemplates' 'ubuntu@3.130.108.235:/var/www/ep-api-v1/data_team_templates'

# cd P:
# cd 'Data Operations'
# scp -i 'C:\src\keys\ep-qa-app2.pem' -r '.\Utility Company Templates' 'ubuntu@3.13.66.15:/var/www/ep-api-node/data_team_templates' #qa
# scp -i 'C:\src\keys\ep-prod-app2.pem' -r '.\Utility Company Templates' 'ubuntu@3.130.108.235:/var/www/ep-api-v1/data_team_templates'