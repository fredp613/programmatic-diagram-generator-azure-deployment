// azure-webapp-3tier.bicep
// Deploys the "Azure three-tier web application" reference architecture:
// App Service plan + Web app + API app, Azure SQL, Blob Storage, Key Vault, Application Insights.
//
// Deploy:
//   az group create -n rg-webapp-demo -l canadacentral
//   az deployment group create -g rg-webapp-demo -f azure-webapp-3tier.bicep \
//     -p namePrefix=ecweb sqlAdminPassword='<StrongP@ssw0rd!>'

@description('Short prefix for resource names (lowercase, 3-10 chars).')
@minLength(3)
@maxLength(10)
param namePrefix string = 'ecweb'

@description('Azure region for all resources.')
param location string = resourceGroup().location

@description('SQL administrator login.')
param sqlAdminUser string = 'sqladmin'

@description('SQL administrator password.')
@secure()
param sqlAdminPassword string

var suffix = uniqueString(resourceGroup().id)
var planName = '${namePrefix}-plan'
var webName = '${namePrefix}-web-${suffix}'
var apiName = '${namePrefix}-api-${suffix}'
var sqlServerName = '${namePrefix}-sql-${suffix}'
var storageName = toLower('${namePrefix}st${take(suffix, 8)}')  // <=24 chars (namePrefix<=10 + 'st' + 8)
var kvName = '${namePrefix}-kv-${suffix}'
var laName = '${namePrefix}-logs'
var aiName = '${namePrefix}-ai'

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: laName
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: aiName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
  }
}

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: planName
  location: location
  sku: { name: 'B1', tier: 'Basic' }
  kind: 'linux'
  properties: { reserved: true }
}

resource web 'Microsoft.Web/sites@2023-12-01' = {
  name: webName
  location: location
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|20-lts'
      appSettings: [
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
      ]
    }
  }
}

resource api 'Microsoft.Web/sites@2023-12-01' = {
  name: apiName
  location: location
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'NODE|20-lts'
      appSettings: [
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
      ]
    }
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource sqlServer 'Microsoft.Sql/servers@2023-08-01-preview' = {
  name: sqlServerName
  location: location
  properties: {
    administratorLogin: sqlAdminUser
    administratorLoginPassword: sqlAdminPassword
    minimalTlsVersion: '1.2'
    publicNetworkAccess: 'Enabled'
  }
}

resource sqlDb 'Microsoft.Sql/servers/databases@2023-08-01-preview' = {
  parent: sqlServer
  name: 'appdb'
  location: location
  sku: { name: 'Basic', tier: 'Basic' }
}

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  properties: {
    sku: { family: 'A', name: 'standard' }
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
  }
}

output webUrl string = 'https://${web.properties.defaultHostName}'
output apiUrl string = 'https://${api.properties.defaultHostName}'
output keyVault string = kv.name
output appInsights string = appInsights.name
