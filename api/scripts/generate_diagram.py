#!/usr/bin/env python3
"""
Cloudstrucc Diagram Generator - Multi-Cloud Support with Valid Classes

Model backend: Azure AI Foundry (Azure OpenAI) via Entra ID. No API keys.
"""

import argparse
import ast
import importlib
import json
import sys
import os
import base64
import re
from pathlib import Path
from openai import AzureOpenAI
from azure.identity import DefaultAzureCredential, get_bearer_token_provider
from dotenv import load_dotenv

load_dotenv()

# ---------------------------------------------------------------------------
# Model backend: Azure AI Foundry (Azure OpenAI), authenticated with Entra ID.
#
# There is no API key anywhere. In Azure the API container's system-assigned
# managed identity holds "Cognitive Services OpenAI User" on the Foundry account;
# locally DefaultAzureCredential falls back to your `az login` session. If you
# ever see an auth error here, check the role assignment, not a key.
# ---------------------------------------------------------------------------
AZURE_ENDPOINT    = os.getenv('AZURE_OPENAI_ENDPOINT', '')
AZURE_DEPLOYMENT  = os.getenv('AZURE_OPENAI_DEPLOYMENT', 'gpt-5-nano')
AZURE_API_VERSION = os.getenv('AZURE_OPENAI_API_VERSION', '2024-12-01-preview')

# gpt-5-nano is a reasoning model: it spends completion tokens on hidden reasoning
# before emitting any code, and those tokens are billed and counted against the
# budget. "minimal" uses 0 reasoning tokens and is tempting on cost, but in testing
# it emitted code that was not valid Python at all ("logs >> backup Edge()") and
# nonsense such as "Edge() >> Edge()", which trips an isinstance check inside the
# diagrams library. A failed generation still bills its tokens and returns nothing,
# so "low" is the cheaper default in practice. The budget must leave room for
# reasoning AND the code.
REASONING_EFFORT  = os.getenv('AZURE_OPENAI_REASONING_EFFORT', 'low')
MAX_COMPLETION    = int(os.getenv('AZURE_OPENAI_MAX_COMPLETION_TOKENS', '4000'))


def _client():
    """Build an Azure OpenAI client authenticated with Entra ID (no API key)."""
    if not AZURE_ENDPOINT:
        raise RuntimeError('AZURE_OPENAI_ENDPOINT is not set')
    token_provider = get_bearer_token_provider(
        DefaultAzureCredential(),
        'https://cognitiveservices.azure.com/.default'
    )
    return AzureOpenAI(
        azure_endpoint=AZURE_ENDPOINT,
        azure_ad_token_provider=token_provider,
        api_version=AZURE_API_VERSION,
    )

# Whitelist of VALID classes for each cloud provider.
# These names are fed to the model as "use ONLY these EXACT classes", so every one
# must really exist in the installed `diagrams` package. Ten of them did not
# (VPN, LoadBalancer, DNS, DatabaseForMysql, DatabaseForPostgresql, DiskStorage,
# APIManagement, KeyVault, DynamoDB, Glacier), which made the model emit imports
# that raised ImportError, so azure-styled diagrams silently fell back to the
# plain generic style. Verify against the library before adding to this list.
import graph_export

VALID_CLASSES = {
    'azure': {
        'compute': ['VM', 'AppServices', 'ContainerInstances', 'FunctionApps', 'AKS'],
        'network': ['VirtualNetworks', 'ApplicationGateway', 'Firewall', 'VirtualNetworkGateways', 'LoadBalancers', 'DNSZones'],
        'database': ['SQLDatabases', 'CosmosDb', 'DatabaseForMysqlServers', 'DatabaseForPostgresqlServers'],
        'storage': ['StorageAccounts', 'BlobStorage', 'ArchiveStorage'],
        'web': ['AppServices', 'APIManagementServices'],
        'security': ['KeyVaults'],
    },
    'aws': {
        'compute': ['EC2', 'Lambda', 'ECS', 'EKS', 'Batch'],
        'network': ['VPC', 'ELB', 'CloudFront', 'Route53', 'APIGateway'],
        'database': ['RDS', 'Dynamodb', 'Aurora', 'Redshift'],
        'storage': ['S3', 'EBS', 'EFS', 'S3Glacier'],
        'security': ['IAM', 'SecretsManager', 'KMS'],
    },
    'gcp': {
        'compute': ['ComputeEngine', 'GKE', 'Functions', 'Run'],
        'network': ['VPC', 'LoadBalancing', 'DNS', 'CDN'],
        'database': ['SQL', 'Firestore', 'BigTable', 'Spanner'],
        'storage': ['GCS', 'PersistentDisk'],
        'analytics': ['BigQuery', 'Dataflow', 'Pubsub'],
    },
    'k8s': {
        'compute': ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet'],
        'network': ['Service', 'Ingress'],
        'storage': ['PersistentVolume', 'PersistentVolumeClaim', 'StorageClass'],
    },
    'generic': {
        'compute': ['Rack'],
        'database': ['SQL'],
        'network': ['Router', 'Switch', 'Firewall'],
        'storage': ['Storage'],
    },
    # The webapp's style dropdown has always offered these, but the renderer
    # accepted only the five above, so argparse rejected the request outright and
    # the generation failed before the model was ever called. Every class below is
    # verified to exist in the installed `diagrams` package.
    'saas': {
        'chat': ['Slack', 'Teams'],
        'logging': ['Datadog', 'Newrelic'],
        'identity': ['Auth0', 'Okta'],
        'analytics': ['Snowflake', 'Stitch'],
        'alerting': ['Pagerduty', 'Opsgenie'],
        'cdn': ['Cloudflare', 'Fastly'],
    },
    'elastic': {
        'elasticsearch': ['Elasticsearch', 'Kibana', 'Logstash', 'Beats'],
        'observability': ['APM', 'Logs', 'Metrics', 'Uptime'],
        'agent': ['Agent', 'Fleet', 'Integrations'],
        'saas': ['Cloud', 'Elastic'],
    },
    'firebase': {
        'develop': ['Authentication', 'Firestore', 'Functions', 'Hosting', 'RealtimeDatabase', 'Storage'],
        'grow': ['FCM', 'Messaging', 'DynamicLinks', 'ABTesting'],
        'quality': ['Crashlytics', 'PerformanceMonitoring', 'TestLab'],
        'base': ['Firebase'],
    },
    'ibm': {
        'compute': ['Instance', 'BareMetalServer', 'PowerInstance', 'ImageService'],
        'network': ['Gateway', 'Firewall', 'InternetServices', 'DirectLink', 'LoadBalancer'],
        'storage': ['BlockStorage', 'ObjectStorage'],
        'security': ['IdentityAccessManagement', 'DataSecurity', 'ApiSecurity'],
        'data': ['DataServices', 'Caches'],
    },
    'digitalocean': {
        'compute': ['Droplet', 'K8SCluster', 'K8SNode', 'Containers'],
        'network': ['LoadBalancer', 'Firewall', 'Domain', 'InternetGateway', 'FloatingIp'],
        'storage': ['Space', 'Volume', 'Folder'],
        'database': ['DbaasPrimary', 'DbaasStandby', 'DbaasReadOnly'],
    },
    'alibabacloud': {
        'compute': ['ECS', 'ContainerService', 'AutoScaling', 'ContainerRegistry'],
        'network': ['NatGateway', 'EIP', 'Cdn', 'ExpressConnect', 'CEN'],
        'database': ['ApsaradbMongodb', 'ApsaradbPostgresql', 'ApsaradbPolardb'],
        'storage': ['FileStorageNas', 'CloudStorageGateway'],
        'security': ['AntiDdosPro', 'BastionHost'],
    },
    # --- Oracle Cloud -------------------------------------------------------
    # The package is diagrams.oci, NOT diagrams.oracle, which is why an earlier
    # look for "oracle" found nothing. STYLE_PACKAGE maps the style name across.
    'oracle': {
        'compute': ['VM', 'BareMetal', 'Container', 'ContainerEngine', 'Functions', 'OKE', 'Autoscale'],
        'network': ['Vcn', 'LoadBalancer', 'InternetGateway', 'Firewall', 'RouteTable', 'ServiceGateway', 'Drg'],
        'database': ['Autonomous', 'DatabaseService', 'BigdataService', 'Stream', 'Science'],
        'storage': ['ObjectStorage', 'BlockStorage', 'FileStorage', 'BackupRestore', 'Buckets'],
        'security': ['Vault', 'WAF', 'CloudGuard', 'IDAccess', 'KeyManagement', 'Encryption'],
        'monitoring': ['Alarm', 'Telemetry', 'Notifications', 'HealthCheck', 'Events'],
        'connectivity': ['DNS', 'CDN', 'FastConnect', 'VPN', 'NATGateway', 'CustomerPremises'],
        'devops': ['APIGateway', 'ResourceMgmt'],
        'governance': ['Audit', 'Compartments', 'Policies', 'Logging'],
    },
    'openstack': {
        'compute': ['Nova', 'Zun', 'Qinling'],
        'networking': ['Neutron', 'Octavia', 'Designate'],
        'storage': ['Cinder', 'Swift', 'Manila'],
        'sharedservices': ['Keystone', 'Glance', 'Barbican', 'Searchlight'],
        'orchestration': ['Heat', 'Mistral', 'Senlin', 'Zaqar'],
        'frontend': ['Horizon'],
    },
    'outscale': {
        'compute': ['Compute', 'DirectConnect'],
        'network': ['Net', 'LoadBalancer', 'InternetService', 'NatService', 'ClientVpn', 'SiteToSiteVpng'],
        'security': ['Firewall', 'IdentityAndAccessManagement'],
        'storage': ['SimpleStorageService', 'Storage'],
    },
    # --- On-premise / open-source ------------------------------------------
    'onprem': {
        'compute': ['Server', 'Nomad'],
        'container': ['Docker', 'K3S', 'Containerd', 'LXC'],
        'network': ['Nginx', 'HAProxy', 'Traefik', 'Internet', 'Envoy', 'Istio', 'Kong', 'Apache', 'Consul', 'Etcd', 'Zookeeper', 'Caddy'],
        'database': ['PostgreSQL', 'MySQL', 'MongoDB', 'Cassandra', 'MariaDB', 'Neo4J', 'InfluxDB', 'ClickHouse', 'CockroachDB'],
        'inmemory': ['Redis', 'Memcached', 'Hazelcast', 'Aerospike'],
        'queue': ['Kafka', 'RabbitMQ', 'Nats', 'ActiveMQ', 'Celery'],
        'storage': ['Ceph', 'Glusterfs', 'Portworx'],
        'security': ['Vault', 'Bitwarden', 'Trivy'],
        'client': ['Client', 'User', 'Users'],
    },
    # Three focused cuts of the onprem package. They map to the same classes but
    # give the model a short, on-topic palette instead of 211 mixed names, which
    # is what actually drives icon choice.
    'devops': {
        'ci': ['Jenkins', 'GithubActions', 'GitlabCI', 'CircleCI', 'TravisCI', 'ConcourseCI', 'DroneCI', 'Teamcity'],
        'cd': ['Spinnaker', 'Tekton'],
        'gitops': ['ArgoCD', 'Flux', 'Flagger'],
        'iac': ['Terraform', 'Ansible', 'Pulumi', 'Puppet', 'Awx', 'Atlantis'],
        'vcs': ['Git', 'Github', 'Gitlab', 'Gitea'],
        'registry': ['Harbor', 'Jfrog'],
        'container': ['Docker', 'Containerd'],
        'certificates': ['CertManager', 'LetsEncrypt'],
        'security': ['Vault', 'Trivy'],
    },
    'dataplatform': {
        'analytics': ['Spark', 'Hadoop', 'Hive', 'Flink', 'Databricks', 'Dbt', 'Presto', 'Trino', 'Superset', 'Metabase', 'Tableau', 'PowerBI', 'Storm', 'Beam', 'Dremio'],
        'workflow': ['Airflow', 'NiFi', 'KubeFlow', 'Digdag'],
        'queue': ['Kafka', 'RabbitMQ', 'Nats', 'Celery'],
        'database': ['PostgreSQL', 'MySQL', 'ClickHouse', 'Cassandra', 'MongoDB', 'Druid', 'InfluxDB', 'HBase', 'Duckdb'],
        'inmemory': ['Redis', 'Memcached'],
        'etl': ['Embulk'],
        'storage': ['Ceph', 'Glusterfs'],
    },
    'observability': {
        'monitoring': ['Prometheus', 'Grafana', 'Datadog', 'Nagios', 'Zabbix', 'Thanos', 'Cortex', 'Mimir', 'Sentry', 'Splunk', 'Newrelic', 'Dynatrace'],
        'logging': ['Loki', 'Graylog', 'FluentBit', 'RSyslog', 'SyslogNg'],
        'tracing': ['Jaeger', 'Tempo'],
        'aggregator': ['Fluentd', 'Vector'],
        'client': ['Users'],
    },
    # --- Non-infrastructure -------------------------------------------------
    # Business process shapes: the right answer for "a flow to buy a house",
    # which previously had to be drawn with servers and routers.
    'flowchart': {
        'flowchart': ['StartEnd', 'Action', 'Decision', 'InputOutput', 'Document', 'Database',
                      'Delay', 'Display', 'ManualInput', 'ManualLoop', 'Merge', 'Or',
                      'PredefinedProcess', 'Preparation', 'Sort', 'StoredData',
                      'SummingJunction', 'Inspection', 'Collate', 'InternalStorage',
                      'LoopLimit', 'MultipleDocuments', 'OffPageConnectorLeft', 'OffPageConnectorRight'],
    },
    'programming': {
        'language': ['Python', 'Java', 'Go', 'Rust', 'TypeScript', 'JavaScript', 'Csharp', 'Ruby', 'PHP', 'Kotlin', 'Swift', 'Scala', 'Elixir', 'C', 'Cpp', 'Bash', 'R', 'Dart'],
        'framework': ['React', 'Angular', 'Vue', 'Svelte', 'NextJs', 'Django', 'Flask', 'FastAPI', 'Rails', 'Spring', 'DotNet', 'Laravel', 'Phoenix', 'Quarkus', 'GraphQL', 'Flutter', 'Vercel'],
    },
    # Organisation charts. The library has no org-chart icon set, so this is a
    # deliberately tiny vocabulary: a person, a group of people, and an external
    # party. Everything else about an org chart is structure, which Cluster and
    # the edges already express. A wider list just invites the model to pad the
    # chart with routers and firewalls, which is exactly what it did.
    'orgchart': {
        'client': ['User', 'Users', 'Client'],
    },
    'gis': {
        'javascript': ['Leaflet', 'Openlayers', 'Maplibre', 'Cesium', 'Turfjs', 'Keplerjs', 'Geostyler'],
        'server': ['Geoserver', 'Mapserver', 'Geonetwork', 'Geonode', 'Mapproxy', 'Pygeoapi', 'QGISServer', 'Baremaps'],
        'database': ['Postgis'],
        'data': ['Openstreetmap', 'Overturemaps', 'Here', 'IGN', 'BAN'],
        'ogc': ['OGC', 'WFS', 'WMS'],
        'desktop': ['QGIS'],
    },
    # C4 model. Its classes sit directly in diagrams.c4, with no sub-module, so
    # the empty key is the signal for "import straight from the package".
    'c4': {
        '': ['Person', 'Container', 'Database', 'System', 'SystemBoundary', 'Relationship'],
    },
}

# Style name -> the package under `diagrams` that actually holds the classes.
# Anything not listed uses its own name.
STYLE_PACKAGE = {
    'orgchart': 'onprem',
    'oracle': 'oci',
    'devops': 'onprem',
    'dataplatform': 'onprem',
    'observability': 'onprem',
    'flowchart': 'programming',
}


def package_for(style):
    return STYLE_PACKAGE.get(style, style)


# Graphviz attribute sets applied to the whole drawing, so the same diagram can
# be rendered light, dark, print-friendly or on-brand without touching the
# generated code. Keys: graph (canvas), node, edge, cluster.
THEMES = {
    'default': {},
    'light': {
        'graph': {'bgcolor': '#ffffff'},
        'node': {'fontcolor': '#222222'},
        'edge': {'color': '#777777'},
    },
    'dark': {
        'graph': {'bgcolor': '#1e1e2e', 'fontcolor': '#e6e6e6'},
        'node': {'fontcolor': '#e6e6e6'},
        'edge': {'color': '#9aa0b5'},
        'cluster': {'bgcolor': '#2a2a3c', 'pencolor': '#4a4a63', 'fontcolor': '#e6e6e6'},
    },
    'midnight': {
        'graph': {'bgcolor': '#0d1117', 'fontcolor': '#c9d1d9'},
        'node': {'fontcolor': '#c9d1d9'},
        'edge': {'color': '#58a6ff'},
        'cluster': {'bgcolor': '#161b22', 'pencolor': '#30363d', 'fontcolor': '#c9d1d9'},
    },
    'blueprint': {
        'graph': {'bgcolor': '#12395b', 'fontcolor': '#dce9f5'},
        'node': {'fontcolor': '#dce9f5'},
        'edge': {'color': '#8fc3ea', 'style': 'dashed'},
        'cluster': {'bgcolor': '#17496f', 'pencolor': '#8fc3ea', 'fontcolor': '#dce9f5'},
    },
    'mono': {
        'graph': {'bgcolor': '#ffffff', 'fontcolor': '#111111'},
        'node': {'fontcolor': '#111111'},
        'edge': {'color': '#555555'},
        'cluster': {'bgcolor': '#f2f2f2', 'pencolor': '#999999', 'fontcolor': '#111111'},
    },
    'pastel': {
        'graph': {'bgcolor': '#fff7f0'},
        'node': {'fontcolor': '#5c4a52'},
        'edge': {'color': '#c48a9a'},
        'cluster': {'bgcolor': '#ffe9dd', 'pencolor': '#e3b6a4', 'fontcolor': '#5c4a52'},
    },
    'solarized': {
        'graph': {'bgcolor': '#fdf6e3', 'fontcolor': '#586e75'},
        'node': {'fontcolor': '#586e75'},
        'edge': {'color': '#93a1a1'},
        'cluster': {'bgcolor': '#eee8d5', 'pencolor': '#93a1a1', 'fontcolor': '#586e75'},
    },
    'corporate': {
        'graph': {'bgcolor': '#ffffff', 'fontname': 'Helvetica'},
        'node': {'fontcolor': '#1f3864', 'fontname': 'Helvetica'},
        'edge': {'color': '#4472c4'},
        'cluster': {'bgcolor': '#eaf1fb', 'pencolor': '#4472c4', 'fontcolor': '#1f3864'},
    },
    'neon': {
        'graph': {'bgcolor': '#07070d', 'fontcolor': '#eaffea'},
        'node': {'fontcolor': '#eaffea'},
        'edge': {'color': '#39ff14'},
        'cluster': {'bgcolor': '#10101a', 'pencolor': '#39ff14', 'fontcolor': '#eaffea'},
    },
    'ocean': {
        'graph': {'bgcolor': '#e8f4f8'},
        'node': {'fontcolor': '#0f3c4c'},
        'edge': {'color': '#1b6ca8'},
        'cluster': {'bgcolor': '#cfe8f3', 'pencolor': '#1b6ca8', 'fontcolor': '#0f3c4c'},
    },
    'forest': {
        'graph': {'bgcolor': '#f1f7f0'},
        'node': {'fontcolor': '#1e3f24'},
        'edge': {'color': '#2f6b3a'},
        'cluster': {'bgcolor': '#dcecd9', 'pencolor': '#2f6b3a', 'fontcolor': '#1e3f24'},
    },
    'sunset': {
        'graph': {'bgcolor': '#fff4e6'},
        'node': {'fontcolor': '#6b2d2d'},
        'edge': {'color': '#d1495b'},
        'cluster': {'bgcolor': '#ffe3c9', 'pencolor': '#e07a5f', 'fontcolor': '#6b2d2d'},
    },
    'contrast': {
        'graph': {'bgcolor': '#ffffff', 'fontcolor': '#000000'},
        'node': {'fontcolor': '#000000', 'fontsize': '14'},
        'edge': {'color': '#000000', 'penwidth': '2.0'},
        'cluster': {'bgcolor': '#ffffff', 'pencolor': '#000000', 'fontcolor': '#000000'},
    },
    'minimal': {
        'graph': {'bgcolor': 'transparent'},
        'node': {'fontcolor': '#444444', 'fontsize': '11'},
        'edge': {'color': '#bbbbbb'},
        'cluster': {'bgcolor': 'transparent', 'pencolor': '#dddddd', 'fontcolor': '#888888'},
    },
}

def get_class_list_for_prompt(style):
    """Generate formatted class list for Claude prompt"""
    if style not in VALID_CLASSES:
        style = 'generic'
    
    classes = VALID_CLASSES[style]
    class_text = ""
    
    pkg = package_for(style)
    for module, class_names in classes.items():
        # An empty module key means the classes live in the package itself (c4).
        target = f"diagrams.{pkg}.{module}" if module else f"diagrams.{pkg}"
        class_text += f"\nfrom {target} import {', '.join(class_names)}"
    
    return class_text

def generate_diagram_code(prompt, style, quality):
    """Generate Python code with Claude using validated classes"""
    client = _client()
    
    complexity_map = {
        'simple': '5-8 nodes',
        'standard': '8-15 nodes', 
        'enterprise': '15-25 nodes'
    }
    
    complexity = complexity_map.get(quality, '8-15 nodes')
    
    # Get valid classes for this style
    class_imports = get_class_list_for_prompt(style)
    
    provider_names = {
        'azure': 'Azure',
        'aws': 'AWS',
        'gcp': 'Google Cloud Platform',
        'k8s': 'Kubernetes',
        'generic': 'Generic/On-Premise',
        'saas': 'SaaS (Slack, Datadog, Auth0, Snowflake)',
        'elastic': 'Elastic Stack',
        'firebase': 'Firebase',
        'ibm': 'IBM Cloud',
        'digitalocean': 'DigitalOcean',
        'alibabacloud': 'Alibaba Cloud',
        'oracle': 'Oracle Cloud Infrastructure (OCI)',
        'openstack': 'OpenStack',
        'outscale': 'Outscale',
        'onprem': 'on-premise / open-source infrastructure',
        'devops': 'DevOps CI/CD toolchain',
        'dataplatform': 'data platform',
        'observability': 'observability and monitoring',
        'flowchart': 'business process flowchart',
        'c4': 'C4 model',
        'programming': 'application (languages and frameworks)',
        'gis': 'geospatial (GIS)',
        'orgchart': 'organisation chart',
    }

    # Every style was missing from the map except the first few, so the prompt
    # opened "Generate a Generic architecture diagram" for the rest and the model
    # duly reached for generic icons. A style that needs more than a name gets a
    # note here.
    style_notes = {
        'c4': (
            "\nThis is a C4 model diagram, not an infrastructure diagram. Use ONLY the "
            "c4 classes. They take keyword arguments, and SystemBoundary is a context "
            "manager. EVERYTHING goes inside the `with Diagram(...)` block, exactly "
            "like this complete example:\n\n"
            "from diagrams import Diagram\n"
            "from diagrams.c4 import Person, Container, Database, SystemBoundary, Relationship\n\n"
            "with Diagram('Internet Banking', show=False):\n"
            "    customer = Person(name='Customer', description='A bank customer')\n"
            "    with SystemBoundary('Internet Banking System'):\n"
            "        web = Container(name='Web Application', technology='Java/Spring',\n"
            "                        description='Delivers the web UI')\n"
            "        api = Container(name='API Application', technology='Java/Spring',\n"
            "                        description='Provides banking functionality')\n"
            "        db = Database(name='Database', technology='PostgreSQL',\n"
            "                      description='Stores user accounts')\n"
            "    customer >> Relationship('Uses') >> web\n"
            "    web >> Relationship('Calls') >> api\n"
            "    api >> Relationship('Reads from and writes to') >> db\n\n"
            "Do not import or use any cloud provider icons."
        ),
        'flowchart': (
            "\nThis is a business process flowchart, not an infrastructure diagram. "
            "Begin and end with StartEnd, use Decision for branches (label both outgoing "
            "edges with Edge(label=...)), Action for steps and Document for paperwork. "
            "Do not use servers, routers or cloud icons."
        ),
        'programming': (
            "\nShow application components: languages, frameworks and how they call each "
            "other. Do not use cloud infrastructure icons."
        ),
        'gis': "\nShow a geospatial stack: data sources, servers, databases and map clients.",
        'orgchart': (
            "\nThis is an ORGANISATION CHART, not a system diagram. Every node is a "
            "person, a role or a team.\n"
            "- `Users` for a team, department or group; `User` for one named person or "
            "role; `Client` only for an external party such as a board, a vendor or a "
            "customer.\n"
            "- Label each node with the role, and the person's name where the request "
            "gives one, e.g. User('CTO') or Users('Platform Team (6)').\n"
            "- Connect strictly manager >> direct report, top down. One edge per "
            "reporting line, no cross-links unless the request describes a dotted line, "
            "which should be Edge(style='dashed', label='dotted line').\n"
            "- Use `with Cluster('Engineering'):` for a department or function.\n"
            "- Add NOTHING from infrastructure: no servers, databases, routers, "
            "firewalls, storage or clouds. If the request names only a few people, draw "
            "only those people."
        ),
    }

    provider = provider_names.get(style, 'Generic')
    style_note = style_notes.get(style, '')
    
    system_prompt = f"""Generate a {provider} architecture diagram using the 'diagrams' library.

CRITICAL - Use ONLY these EXACT classes (no others):
{class_imports}

Also available:
- from diagrams.onprem.network import Internet
- from diagrams.onprem.client import User, Users

Requirements:
- Target complexity: {complexity} nodes
- Use realistic architecture patterns
- Include proper Cluster() groupings for logical separation
- Connect components with >> operator or Edge()
- Set graph_attr={{"bgcolor": "white", "pad": "0.5", "dpi": "150"}}
- Use show=False
- DO NOT include filename parameter
- Output ONLY Python code, no explanations

The output MUST be syntactically valid Python. In particular:
- Every connection is a complete expression: `a >> b`, or `a >> Edge(label="x") >> b`.
  Never juxtapose without an operator — `a >> b Edge()` is a syntax error.
- A node constructor takes a LABEL STRING and nothing else. Never pass another node
  as a keyword argument — no `parent=`, `target=`, `source=` or similar. Anything
  unrecognised is handed to graphviz as a node attribute and the render dies.
  Containment is `with Cluster("Name"):`; relationships are `>>`.
- Edge() appears only BETWEEN two nodes; never alone, never joined to another Edge().
- Only connect names you have actually assigned to a node above.

If you need a class that's not in the list, use the closest available alternative or a generic class.{style_note}"""

    # Chat Completions puts the system prompt in the messages array, and reasoning
    # models take max_completion_tokens (not max_tokens) and reject a custom
    # temperature, so the call shape differs from the old Anthropic one.
    message = client.chat.completions.create(
        model=AZURE_DEPLOYMENT,
        max_completion_tokens=MAX_COMPLETION,
        reasoning_effort=REASONING_EFFORT,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": f"Generate a {provider} architecture diagram for: {prompt}"},
        ],
    )

    choice = message.choices[0]
    code = choice.message.content or ''
    usage = message.usage
    reasoning = getattr(getattr(usage, 'completion_tokens_details', None), 'reasoning_tokens', 0) or 0
    print(f"DEBUG: {AZURE_DEPLOYMENT} finish={choice.finish_reason} "
          f"prompt={usage.prompt_tokens} completion={usage.completion_tokens} "
          f"reasoning={reasoning}", file=sys.stderr)

    if not code.strip():
        # Almost always means reasoning consumed the whole budget before any code
        # was produced. Say so, rather than failing later on empty code.
        raise Exception(
            f"model returned no content (finish_reason={choice.finish_reason}, "
            f"reasoning_tokens={reasoning} of max_completion_tokens={MAX_COMPLETION}). "
            f"Raise AZURE_OPENAI_MAX_COMPLETION_TOKENS or lower AZURE_OPENAI_REASONING_EFFORT."
        )
    if '```python' in code:
        code = code.split('```python')[1].split('```')[0].strip()
    elif '```' in code:
        code = code.split('```')[1].split('```')[0].strip()
    
    return code

def locate_class(class_name, package):
    """Find which sub-module of `package` actually defines class_name."""
    try:
        import pkgutil
        pkg = importlib.import_module(f"diagrams.{package}")
    except Exception:
        return None
    for info in pkgutil.iter_modules(pkg.__path__):
        try:
            mod = importlib.import_module(f"diagrams.{package}.{info.name}")
        except Exception:
            continue
        if hasattr(mod, class_name):
            return f"diagrams.{package}.{info.name}"
    return None


def check_imports(tree, style):
    """Return a complaint if the code imports something that does not exist.

    The model sometimes puts a real class in the wrong module — ArgoCD imported
    from diagrams.onprem.cd when it lives in diagrams.onprem.gitops. That raises
    ImportError at exec time, the generic fallback runs, and if that also fails
    the user gets a traceback. Checking here costs one import and lets the retry
    loop regenerate with the correct location quoted back to the model.
    """
    package = package_for(style)
    problems = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.ImportFrom) or not node.module:
            continue
        if not node.module.startswith('diagrams'):
            continue
        try:
            module = importlib.import_module(node.module)
        except Exception:
            problems.append(f"`{node.module}` is not a real module")
            continue
        for alias in node.names:
            if hasattr(module, alias.name):
                continue
            where = locate_class(alias.name, package) or locate_class(alias.name, 'generic')
            if where:
                problems.append(f"{alias.name} is not in {node.module} — import it from {where}")
            else:
                problems.append(f"{alias.name} does not exist in {node.module}; use a class from the list")
    return "; ".join(problems) if problems else None


def check_diagram_structure(tree):
    """Return a complaint if the module is not shaped like a diagram script.

    The diagrams library builds nodes against a global context opened by
    `with Diagram(...)`. Code that creates a node outside that block parses
    perfectly well and then dies at run time with "Global diagrams context is
    not set up", so a syntax check alone does not catch it.
    """
    body = [n for n in tree.body if not isinstance(n, (ast.Import, ast.ImportFrom))]
    withs = [n for n in body if isinstance(n, ast.With)]
    if not withs:
        return "the code has no `with Diagram(...):` block; every node must be created inside one"
    stray = [n for n in body if not isinstance(n, (ast.With, ast.Expr, ast.Assign))
             or (isinstance(n, ast.Assign) and isinstance(n.value, ast.Call))]
    if stray:
        return (f"line {stray[0].lineno} creates something outside the `with Diagram(...):` "
                "block; move every node and connection inside it")
    return None


def check_node_kwargs(tree):
    """Reject a node built with a non-literal keyword argument.

    `diagrams` forwards any keyword it does not recognise straight into graphviz
    as a node attribute, and graphviz quotes attribute values with `re`. So
    `BlobStorage("Blob", parent=storage)` - the model trying to express a
    relationship as a keyword - dies deep inside graphviz with
    "expected string or bytes-like object, got 'StorageAccounts'", long after
    the code has passed every syntax and import check, and the whole diagram
    then falls back to generic icons.

    Literal keywords (fontsize="10") are left alone; it is passing an *object*
    that cannot work.
    """
    node_classes = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and (node.module or '').startswith('diagrams'):
            for alias in node.names:
                name = alias.asname or alias.name
                if name not in ('Diagram', 'Cluster', 'Edge', 'Node'):
                    node_classes.add(name)

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name):
            continue
        if node.func.id not in node_classes:
            continue
        for kw in node.keywords:
            if kw.arg is None:          # **kwargs
                return (f"{node.func.id}(...) is called with ** unpacking; "
                        f"pass a plain label string instead")
            if isinstance(kw.value, ast.Constant):
                continue
            passed = getattr(kw.value, 'id', None) or type(kw.value).__name__
            return (f"{node.func.id}(..., {kw.arg}={passed}) passes an object as a "
                    f"node attribute, which graphviz cannot render. Node constructors "
                    f"take a label string only - express a relationship with >> and "
                    f"grouping with `with Cluster(...)`.")
    return None


def generate_valid_diagram_code(prompt, style, quality, attempts=3):
    """Generate diagram code, regenerating while it is not valid Python.

    Small reasoning models occasionally emit code that will not even parse. Catching
    that here costs one extra round-trip; letting it reach exec() instead surfaces a
    raw SyntaxError to the user after the fallback path has also failed on it.
    """
    last_error = None
    for attempt in range(1, attempts + 1):
        hint = ''
        if last_error:
            hint = ("\n\nYour previous answer was not valid Python and was rejected with:\n"
                    f"{last_error}\nReturn corrected, complete, syntactically valid code.")
        code = generate_diagram_code(prompt + hint, style, quality)
        try:
            tree = ast.parse(code)
        except SyntaxError as e:
            last_error = f"SyntaxError: {e.msg} (line {e.lineno})"
            print(f"DEBUG: attempt {attempt} produced invalid Python -> {last_error}",
                  file=sys.stderr)
            continue
        complaint = (check_imports(tree, style) or check_diagram_structure(tree)
                     or check_node_kwargs(tree))
        if complaint:
            last_error = complaint
            print(f"DEBUG: attempt {attempt} badly structured -> {complaint}", file=sys.stderr)
            continue
        if attempt > 1:
            print(f"DEBUG: code valid on attempt {attempt}", file=sys.stderr)
        return code
    raise Exception(f"model did not return usable diagram code after {attempts} attempts "
                    f"(last: {last_error})")


def repair_diagram_code(code, error, style, quality, attempts=2):
    """Ask the model to FIX code that ran and failed, quoting the real error.

    The static checks catch code that will not parse, imports that do not
    resolve and nodes built outside the `with Diagram(...)` block. They cannot
    catch a call that is wrong only at run time, and those are what actually
    reached users:

        TypeError: SystemBoundary() takes 1 positional argument but 2 were given
        NameError: name 'diagram' is not defined
        OSError: Global diagrams context not set up

    Until now a run-time failure threw the code away and regenerated from the
    prompt in the generic style, without telling the model anything about what
    had gone wrong — so a model inclined to make that mistake made it again, and
    the generation failed outright. Handing back the exact traceback and the
    code that produced it fixes the common cases in one round-trip, and the
    regenerate-as-generic path stays as the last resort.
    """
    last = error
    for attempt in range(1, attempts + 1):
        instruction = (
            "The Python below uses the `diagrams` library and FAILED when it ran.\n\n"
            "--- the code ---\n" + code + "\n--- the error it raised ---\n" + str(last) +
            "\n\nReturn the same diagram as corrected, complete Python. Fix the cause of "
            "that error specifically. Keep every component and connection that is already "
            "there; do not simplify the diagram to make the error go away. Remember that "
            "`Diagram` and `Cluster` are capitalised, that every node must be created "
            "inside the `with Diagram(...)` block, and that a class takes only the "
            "arguments it actually declares."
        )
        try:
            fixed = generate_diagram_code(instruction, style, quality)
        except Exception as e:
            print("DEBUG: repair attempt %d could not generate -> %s" % (attempt, e),
                  file=sys.stderr)
            return None
        try:
            tree = ast.parse(fixed)
        except SyntaxError as e:
            last = "SyntaxError: %s (line %s)" % (e.msg, e.lineno)
            print("DEBUG: repair attempt %d still will not parse -> %s" % (attempt, last),
                  file=sys.stderr)
            continue
        complaint = (check_imports(tree, style) or check_diagram_structure(tree)
                     or check_node_kwargs(tree))
        if complaint:
            last = complaint
            print("DEBUG: repair attempt %d still bad -> %s" % (attempt, complaint),
                  file=sys.stderr)
            continue
        print("DEBUG: repair produced usable code on attempt %d" % attempt, file=sys.stderr)
        return fixed
    return None


def themed_primitives(theme, output_path=None):
    """Return Diagram/Cluster subclasses that carry a theme's attributes.

    Subclassing beats rewriting the generated source: the model writes an
    ordinary `with Diagram(...)` and the styling is applied underneath, so a
    theme can never introduce a syntax error.

    The theme wins over the generated code for the keys it defines. The model
    routinely emits its own graph_attr with a bgcolor, and letting that through
    left the dark themes half-applied: dark cluster boxes on a white canvas,
    with pale title text on white. The person picked the theme; the model's
    incidental styling did not. Keys the theme says nothing about (fontsize,
    ranksep, ...) are left exactly as generated.
    """
    from diagrams import Diagram as _Diagram, Cluster as _Cluster, Edge as _Edge
    attrs = THEMES.get(theme) or {}

    created = []

    class ThemedDiagram(_Diagram):
        def __init__(self, *args, **kwargs):
            created.append(self)
            # Where the drawing is written is OURS to decide, not the model's.
            # It used to be injected into the source with a regex that needed a
            # non-empty quoted title — `with Diagram("Checkout", ...)`. The
            # model also writes `with Diagram("")` and
            # `with Diagram(graph_attr=...)`, which that pattern does not
            # match, so no filename was injected, graphviz wrote the drawing
            # under its own default name, and the run died at the end with
            # "Image not created" having actually rendered the diagram.
            # Setting it here cannot be defeated by how the call is written.
            if output_path:
                kwargs['filename'] = output_path
                kwargs.setdefault('show', False)
            for key, kwarg in (('graph', 'graph_attr'), ('node', 'node_attr'), ('edge', 'edge_attr')):
                merged = dict(kwargs.get(kwarg) or {})
                merged.update(attrs.get(key, {}))
                if merged:
                    kwargs[kwarg] = merged
            super().__init__(*args, **kwargs)

    class ThemedCluster(_Cluster):
        def __init__(self, *args, **kwargs):
            merged = dict(kwargs.get('graph_attr') or {})
            merged.update(attrs.get('cluster', {}))
            if merged:
                kwargs['graph_attr'] = merged
            super().__init__(*args, **kwargs)

    return ThemedDiagram, ThemedCluster, _Edge, created


def execute_diagram_code(code, output_path, theme='default'):
    """Execute diagram code with dynamic imports"""
    exec_globals = {'__builtins__': __builtins__}
    
    try:
        Diagram, Cluster, Edge, created = themed_primitives(theme, output_path)
        exec_globals.update({'Diagram': Diagram, 'Cluster': Cluster, 'Edge': Edge})

        # Record each node's Python class as it is built, so the interactive
        # view and the legend can say "Lambda" rather than "lambda.png".
        try:
            graph_export.reset_recorder()
            graph_export.install_node_recorder()
        except Exception:
            pass
        
        # Import modules based on what's in the code
        if 'diagrams.azure' in code:
            from diagrams.azure import compute, network, database, storage, web, security
        if 'diagrams.aws' in code:
            from diagrams.aws import compute, network, database, storage, security
        if 'diagrams.gcp' in code:
            from diagrams.gcp import compute, network, database, storage, analytics
        if 'diagrams.k8s' in code:
            from diagrams.k8s import compute, network, storage
        
        # Always import generic and onprem
        from diagrams.generic import compute as gen_compute, network as gen_network, database as gen_database, storage as gen_storage
        from diagrams.onprem import network as onprem_network, client as onprem_client
        
        print(f"DEBUG: Executing code:\n{code}\n", file=sys.stderr)

        # Generated code always starts with `from diagrams import Diagram, ...`,
        # which rebinds the real classes and shadows anything we put in
        # exec_globals. So patch the package itself for the duration of the exec
        # and put it back afterwards; that way every import form picks up the
        # themed classes.
        import diagrams as _pkg
        _saved = (_pkg.Diagram, _pkg.Cluster)
        _pkg.Diagram, _pkg.Cluster = Diagram, Cluster
        # diagrams.c4 binds Cluster at its own import time, so SystemBoundary
        # would keep using the unthemed original and come out as a white box
        # with the theme's pale label text on it.
        _c4 = sys.modules.get('diagrams.c4')
        _saved_c4 = getattr(_c4, 'Cluster', None) if _c4 else None
        if _saved_c4 is not None:
            _c4.Cluster = Cluster
        try:
            exec(code, exec_globals)
        finally:
            _pkg.Diagram, _pkg.Cluster = _saved
            if _saved_c4 is not None:
                _c4.Cluster = _saved_c4
        print(f"DEBUG: Execution complete", file=sys.stderr)
        # The last Diagram opened is the drawing; graphviz has laid it out by now.
        return created[-1] if created else None
        
    except Exception as e:
        print(f"DEBUG: Execution error: {e}", file=sys.stderr)
        raise Exception(f"Execution failed: {str(e)}")

def generate_diagram(prompt, style, diagram_type, quality, request_id, theme='default'):
    """Main generation with fallback to generic on failure"""
    try:
        print(f"Generating {style} diagram...", file=sys.stderr)
        code = generate_valid_diagram_code(prompt, style, quality)
        
        script_dir = Path(__file__).parent.parent
        output_dir = script_dir / "diagrams"
        output_dir.mkdir(exist_ok=True)
        output_path = output_dir / request_id
        
        print(f"DEBUG: Original code:\n{code}\n", file=sys.stderr)
        
        # Inject filename
        code = re.sub(
            r'with\s+Diagram\s*\(\s*(["\'][^"\']+["\'])',
            rf'with Diagram(\1, filename="{output_path}"',
            code,
            count=1
        )
        
        print(f"DEBUG: After filename injection:\n{code}\n", file=sys.stderr)
        
        rendered = None
        try:
            print("Executing code...", file=sys.stderr)
            rendered = execute_diagram_code(code, str(output_path), theme)
        except Exception as exec_error:
            # The code ran and failed. Show the model its own code and the real
            # error before giving up on this style: regenerating from the prompt
            # alone taught it nothing, so a model that got SystemBoundary's
            # signature wrong got it wrong again and the diagram failed outright.
            print(f"Execution failed: {exec_error}; asking the model to repair it...",
                  file=sys.stderr)
            repaired = repair_diagram_code(code, exec_error, style, quality)
            if repaired:
                repaired = re.sub(
                    r'with\s+Diagram\s*\(\s*(["\'][^"\']+["\'])',
                    rf'with Diagram(\1, filename="{output_path}"',
                    repaired,
                    count=1
                )
                try:
                    rendered = execute_diagram_code(repaired, str(output_path), theme)
                    code = repaired
                except Exception as repair_error:
                    print(f"Repaired code failed too: {repair_error}", file=sys.stderr)

            if rendered is None:
                # Last resort: the style itself may be the problem, so redraw it
                # with the generic palette, which has the smallest class surface.
                print("Falling back to the generic style...", file=sys.stderr)
                code = generate_valid_diagram_code(prompt, 'generic', quality)
                code = re.sub(
                    r'with\s+Diagram\s*\(\s*(["\'][^"\']+["\'])',
                    rf'with Diagram(\1, filename="{output_path}"',
                    code,
                    count=1
                )
                rendered = execute_diagram_code(code, str(output_path), theme)
        
        # Read generated image
        image_file = f"{output_path}.png"
        print(f"DEBUG: Looking for: {image_file}", file=sys.stderr)
        
        if not os.path.exists(image_file):
            raise Exception(f"Image not created: {image_file}")
        
        print(f"DEBUG: Image found! Size: {os.path.getsize(image_file)} bytes", file=sys.stderr)
        
        with open(image_file, 'rb') as f:
            image_data = base64.b64encode(f.read()).decode('utf-8')

        # Structured graph for the interactive (D3) view and the report. Best
        # effort: a diagram that rendered must still come back if this fails.
        graph = None
        if rendered is not None:
            try:
                graph = graph_export.build_graph(rendered, title=prompt, theme=theme)
                if graph:
                    print(f"DEBUG: graph exported: {len(graph['nodes'])} nodes, "
                          f"{len(graph['edges'])} edges, {len(graph['clusters'])} clusters",
                          file=sys.stderr)
            except Exception as graph_error:
                print(f"DEBUG: graph export failed: {graph_error}", file=sys.stderr)

        return {
            'success': True,
            'imageData': image_data,
            'graph': graph,
            'xmlData': None,
            'metadata': {
                'prompt': prompt,
                'style': style,
                'type': diagram_type,
                'quality': quality,
                'theme': theme,
                'nodeCount': 'Generated'
            }
        }
        
    except Exception as e:
        print(f"DEBUG: Error in generate_diagram: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc(file=sys.stderr)
        return {
            'success': False,
            'error': str(e),
            'imageData': None,
            'xmlData': None,
            'metadata': None
        }

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--prompt', required=True)
    # Derived from VALID_CLASSES so the two can never drift apart again.
    parser.add_argument('--style', required=True, choices=sorted(VALID_CLASSES.keys()))
    parser.add_argument('--type', required=True, choices=['python', 'drawio'])
    parser.add_argument('--quality', required=True, choices=['simple', 'standard', 'enterprise'])
    parser.add_argument('--request-id', required=True)
    # Optional so existing callers keep working unchanged.
    parser.add_argument('--theme', required=False, default='default', choices=sorted(THEMES.keys()))
    
    args = parser.parse_args()
    
    if not AZURE_ENDPOINT:
        print(json.dumps({'success': False, 'error': 'AZURE_OPENAI_ENDPOINT not set'}))
        sys.exit(1)
    
    result = generate_diagram(args.prompt, args.style, args.type, args.quality, args.request_id, args.theme)
    print(json.dumps(result))
    
    if not result['success']:
        sys.exit(1)

if __name__ == '__main__':
    main()