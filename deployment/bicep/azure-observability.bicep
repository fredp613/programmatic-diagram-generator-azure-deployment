// azure-observability.bicep
// Deploys the "Observability" reference architecture on Azure:
// Log Analytics workspace + Application Insights + an action group and a sample metric alert.
//
// Deploy:
//   az group create -n rg-obs-demo -l canadacentral
//   az deployment group create -g rg-obs-demo -f azure-observability.bicep -p namePrefix=ecobs alertEmail=ops@example.com

@description('Short prefix for resource names (lowercase, 3-10 chars).')
@minLength(3)
@maxLength(10)
param namePrefix string = 'ecobs'

@description('Azure region for all resources.')
param location string = resourceGroup().location

@description('Email address that receives alert notifications.')
param alertEmail string

@description('Log Analytics retention in days.')
@minValue(30)
@maxValue(730)
param retentionDays int = 30

var laName = '${namePrefix}-logs'
var aiName = '${namePrefix}-ai'
var agName = '${namePrefix}-oncall'

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: laName
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: retentionDays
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

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: agName
  location: 'global'
  properties: {
    groupShortName: 'oncall'
    enabled: true
    emailReceivers: [
      { name: 'primary', emailAddress: alertEmail, useCommonAlertSchema: true }
    ]
  }
}

resource failureAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${namePrefix}-server-errors'
  location: 'global'
  properties: {
    severity: 2
    enabled: true
    scopes: [ appInsights.id ]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'ServerErrors'
          metricNamespace: 'microsoft.insights/components'
          metricName: 'requests/failed'
          operator: 'GreaterThan'
          threshold: 10
          timeAggregation: 'Count'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [ { actionGroupId: actionGroup.id } ]
  }
}

output workspaceId string = logs.id
output appInsightsConnectionString string = appInsights.properties.ConnectionString
