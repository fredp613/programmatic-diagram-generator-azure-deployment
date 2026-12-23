#!/usr/bin/env python3
"""
CloudStrucc Diagram Generator - Multi-Cloud Support with Valid Classes

Model backend: Azure AI Foundry (Azure OpenAI) via Entra ID. No API keys.
"""

import argparse
import ast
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
    }
}

def get_class_list_for_prompt(style):
    """Generate formatted class list for Claude prompt"""
    if style not in VALID_CLASSES:
        style = 'generic'
    
    classes = VALID_CLASSES[style]
    class_text = ""
    
    for module, class_names in classes.items():
        class_text += f"\nfrom diagrams.{style}.{module} import {', '.join(class_names)}"
    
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
        'generic': 'Generic/On-Premise'
    }
    
    provider = provider_names.get(style, 'Generic')
    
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
- Edge() appears only BETWEEN two nodes; never alone, never joined to another Edge().
- Only connect names you have actually assigned to a node above.

If you need a class that's not in the list, use the closest available alternative or a generic class."""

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
            ast.parse(code)
            if attempt > 1:
                print(f"DEBUG: code valid on attempt {attempt}", file=sys.stderr)
            return code
        except SyntaxError as e:
            last_error = f"SyntaxError: {e.msg} (line {e.lineno})"
            print(f"DEBUG: attempt {attempt} produced invalid Python -> {last_error}",
                  file=sys.stderr)
    raise Exception(f"model did not return valid Python after {attempts} attempts "
                    f"(last: {last_error})")


def execute_diagram_code(code, output_path):
    """Execute diagram code with dynamic imports"""
    exec_globals = {'__builtins__': __builtins__}
    
    try:
        from diagrams import Diagram, Cluster, Edge
        exec_globals.update({'Diagram': Diagram, 'Cluster': Cluster, 'Edge': Edge})
        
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
        exec(code, exec_globals)
        print(f"DEBUG: Execution complete", file=sys.stderr)
        return True
        
    except Exception as e:
        print(f"DEBUG: Execution error: {e}", file=sys.stderr)
        raise Exception(f"Execution failed: {str(e)}")

def generate_diagram(prompt, style, diagram_type, quality, request_id):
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
        
        try:
            print("Executing code...", file=sys.stderr)
            execute_diagram_code(code, str(output_path))
        except Exception as exec_error:
            # Fallback to generic on execution failure
            print(f"Cloud-specific failed: {exec_error}, retrying with generic...", file=sys.stderr)
            code = generate_valid_diagram_code(prompt, 'generic', quality)
            code = re.sub(
                r'with\s+Diagram\s*\(\s*(["\'][^"\']+["\'])',
                rf'with Diagram(\1, filename="{output_path}"',
                code,
                count=1
            )
            execute_diagram_code(code, str(output_path))
        
        # Read generated image
        image_file = f"{output_path}.png"
        print(f"DEBUG: Looking for: {image_file}", file=sys.stderr)
        
        if not os.path.exists(image_file):
            raise Exception(f"Image not created: {image_file}")
        
        print(f"DEBUG: Image found! Size: {os.path.getsize(image_file)} bytes", file=sys.stderr)
        
        with open(image_file, 'rb') as f:
            image_data = base64.b64encode(f.read()).decode('utf-8')
        
        return {
            'success': True,
            'imageData': image_data,
            'xmlData': None,
            'metadata': {
                'prompt': prompt,
                'style': style,
                'type': diagram_type,
                'quality': quality,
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
    parser.add_argument('--style', required=True, choices=['azure', 'aws', 'gcp', 'k8s', 'generic'])
    parser.add_argument('--type', required=True, choices=['python', 'drawio'])
    parser.add_argument('--quality', required=True, choices=['simple', 'standard', 'enterprise'])
    parser.add_argument('--request-id', required=True)
    
    args = parser.parse_args()
    
    if not AZURE_ENDPOINT:
        print(json.dumps({'success': False, 'error': 'AZURE_OPENAI_ENDPOINT not set'}))
        sys.exit(1)
    
    result = generate_diagram(args.prompt, args.style, args.type, args.quality, args.request_id)
    print(json.dumps(result))
    
    if not result['success']:
        sys.exit(1)

if __name__ == '__main__':
    main()